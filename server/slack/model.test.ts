import assert from "node:assert/strict";
import test from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { answerQuestion } from "./assistant";
import { createModelRouter, isCreditError } from "./model";

const request = { messages: [{ role: "user" as const, content: "fixture-question" }], max_tokens: 8000 };
const billing = { status: 402, error: { type: "billing_error", message: "billing" } };
const spendLimit = { status: 429, error: { type: "rate_limit_error", details: { error_code: "enforced_spend_limit_reached" } } };
const balance = { status: 400, error: { type: "invalid_request_error", message: "Your credit balance is too low" } };

function streamedReply(blocks: Anthropic.ContentBlock[] = [{ type: "text", text: "답", citations: null }],
  stopReason: Anthropic.StopReason = "end_turn") {
  const events = [
    { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", content: [],
      usage: { input_tokens: 8, output_tokens: 0 }, stop_reason: null } },
    ...blocks.flatMap((content_block, index) => [
      { type: "content_block_start", index, content_block },
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

function fixture(first: { status: number; error: object }, proxy = true, overrides: NodeJS.ProcessEnv = {}) {
  let time = 100;
  const calls: { model: string; url: string }[] = [];
  const call = createModelRouter({ ANTHROPIC_API_KEY: "primary-fixture", ...(proxy && { PROXY_API_KEY: "proxy-fixture" }),
    ...overrides }, () => time, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.equal(body.thinking, undefined);
    assert.equal(body.budget_tokens, undefined);
    calls.push({ model: body.model, url: new URL(String(url)).origin });
    if (calls.length === 1) return Response.json({ type: "error", error: first.error },
      { status: first.status, headers: { "x-should-retry": "false" } });
    return streamedReply();
  });
  return { run: () => call(request), calls, advance(ms: number) { time += ms; } };
}

for (const [label, first] of Object.entries({ billing, spendLimit, balance })) {
  test(`${label}이면 같은 요청을 프록시로 보내고 30분 경계에서 기본 모델로 복귀`, async () => {
    const f = fixture(first);
    const result = await f.run();
    assert.equal(result.route, "fallback");
    assert.equal(result.reply?.stop_reason, "end_turn");
    f.advance(30 * 60_000 - 1);
    assert.equal((await f.run()).route, "fallback");
    f.advance(1);
    assert.equal((await f.run()).route, "primary");
    const primary = { model: "claude-opus-5-5", url: "https://api.anthropic.com" };
    const fallback = { model: "claude-sonnet-5-5", url: "http://127.0.0.1:8317" };
    assert.deepEqual(f.calls, [primary, fallback, fallback, primary]);
  });
}

test("일반 429, 과부하 529, 5xx, 다른 400은 기본 오류를 그대로 던진다", async () => {
  for (const first of [
    { status: 429, error: { type: "rate_limit_error", message: "enforced_spend_limit_reached" } },
    { status: 529, error: { type: "overloaded_error" } }, { status: 503, error: {} },
    { status: 400, error: { message: "invalid arguments", details: { note: "credit balance" } } },
    { status: 400, error: { details: { note: "credit balance" } } },
  ]) {
    const f = fixture(first);
    await assert.rejects(f.run, (error: unknown) => error instanceof Anthropic.APIError && error.status === first.status);
    await f.run();
    assert.deepEqual(f.calls.map(c => c.model), ["claude-opus-5-5", "claude-opus-5-5"]);
  }
  assert.equal(isCreditError(new Anthropic.APIConnectionError({ message: "network" })), false);
  assert.equal(isCreditError({ status: 402 }), false);
});

test("기본 모델 2라운드의 크레딧 오류 뒤 프록시에 보내는 첫 HTTP 요청에는 원래 사용자 메시지만 있다", async () => {
  const calls: { model: string; messages: Anthropic.MessageParam[] }[] = [];
  const call = createModelRouter({ ANTHROPIC_API_KEY: "primary-fixture", PROXY_API_KEY: "fallback-fixture" }, Date.now,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ model: body.model, messages: body.messages });
      if (calls.length === 1) return streamedReply([
        { type: "thinking", thinking: "기본 모델 이력", signature: "fixture-signature" },
        { type: "tool_use", id: "tool-1", name: "find_bills", input: {}, caller: { type: "direct" } },
      ], "tool_use");
      if (calls.length === 2) return Response.json({ error: billing.error }, { status: billing.status });
      return streamedReply();
    });
  let executions = 0;
  const answer = await answerQuestion(["대표: 지난 대화"], "최근 청구", call, async tool => {
    executions++;
    return { type: "tool_result", tool_use_id: tool.id, content: "[]" };
  });
  assert.equal(answer, "답");
  assert.equal(executions, 1);
  assert.deepEqual(calls.map(c => c.model), ["claude-opus-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.match(JSON.stringify(calls[1].messages), /fixture-signature/);
  assert.equal(calls[1].messages.length, 3);
  assert.deepEqual(calls[2].messages, calls[0].messages);
  assert.equal(calls[2].messages.length, 1);
});

test("프록시 키 누락 시 전환하지 않고 모델명과 프록시 주소 재정의를 지원한다", async () => {
  const noKey = fixture(billing, false, { PROXY_BASE_URL: "https://fixture.invalid" });
  await assert.rejects(noKey.run, (error: unknown) => error instanceof Anthropic.APIError && error.type === "billing_error");
  assert.equal(noKey.calls.length, 1);
  const f = fixture(billing, true, { SLACK_BOT_MODEL: "primary-model", SLACK_BOT_FALLBACK_MODEL: "fallback-model",
    PROXY_BASE_URL: "http://fixture.invalid:8888" });
  await f.run();
  assert.deepEqual(f.calls, [
    { model: "primary-model", url: "https://api.anthropic.com" },
    { model: "fallback-model", url: "http://fixture.invalid:8888" },
  ]);
});

test("도구 실행 중 비상 유지가 끝나고 기본 모델이 다시 크레딧 오류를 내면 비상 모델로 답을 완성한다", async () => {
  let now = 100;
  const requests: { model: string; messages: Anthropic.MessageParam[] }[] = [];
  const call = createModelRouter({ ANTHROPIC_API_KEY: "primary-fixture", PROXY_API_KEY: "fallback-fixture" }, () => now,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push({ model: body.model, messages: body.messages });
      if (body.model === "claude-opus-5-5") return Response.json({ error: billing.error }, { status: billing.status });
      if (requests.length === 3) return streamedReply([
        { type: "tool_use", id: "tool-1", name: "find_bills", input: {}, caller: { type: "direct" } },
      ], "tool_use");
      return streamedReply();
    });
  await call(request); // 이전 질문의 크레딧 오류로 비상 경로가 활성화된 상태.
  const answer = await answerQuestion([], "최근 청구", call, async tool => {
    now += 30 * 60_000;
    return { type: "tool_result", tool_use_id: tool.id, content: "[]" };
  });
  assert.equal(answer, "답");
  const questionRequests = requests.slice(2);
  assert.deepEqual(questionRequests.map(r => r.model), ["claude-sonnet-5-5", "claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.equal(questionRequests[0].messages.length, 1);
  assert.deepEqual(questionRequests[1].messages, questionRequests[0].messages);
  assert.deepEqual(questionRequests[2].messages, questionRequests[0].messages);
});

test("응답 도중 멈춘 스트림은 제한 시간에 중단하고 비상 전환 없이 ModelTimeout을 반환한다", { timeout: 2500 }, async () => {
  const models: string[] = [];
  let signal: AbortSignal | null | undefined;
  let finish: (() => void) | undefined;
  const call = createModelRouter({ ANTHROPIC_API_KEY: "primary-fixture", PROXY_API_KEY: "fallback-fixture" }, Date.now,
    async (_url, init) => {
      models.push(JSON.parse(String(init?.body)).model);
      if (models.length > 1) return streamedReply();
      signal = init?.signal;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'));
          // 전송 계층이 abort 후에도 종료되지 않는 상황을 재현한다.
          finish = () => controller.close();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }, 30);
  try {
    await assert.rejects(call(request), { name: "ModelTimeout" });
    assert.equal(signal?.aborted, true);
    assert.deepEqual(models, ["claude-opus-5-5"]);
    assert.equal((await call(request)).route, "primary");
  } finally {
    finish?.();
  }
});

test("스트림 성공·오류 모두 기본 120초 타이머를 해제한다", async t => {
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const f = fixture({ status: 400, error: { message: "invalid arguments" } });
  await assert.rejects(f.run, Anthropic.BadRequestError);
  await f.run();
  const deadlines = scheduled.mock.calls.filter(call => call.arguments[1] === 120_000);
  assert.equal(deadlines.length, 2);
  for (const deadline of deadlines) {
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === deadline.result));
  }
});

test("입금 역할 후속 대화와 일반 역할의 금융 질의는 크레딧 오류가 나도 프록시로 보내지 않는다", async () => {
  for (const role of ["deposits", "ceo"] as const) {
    const calls: { origin: string; messages: unknown }[] = [];
    const call = createModelRouter({ ANTHROPIC_API_KEY: "primary-fixture", PROXY_API_KEY: "fallback-fixture" }, Date.now,
      async (url, init) => {
        calls.push({ origin: new URL(String(url)).origin, messages: JSON.parse(String(init?.body)).messages });
        if (role === "deposits" && calls.length === 1) return streamedReply([
          { type: "tool_use", id: "fixture", name: "find_deposits", input: {}, caller: { type: "direct" } },
        ], "tool_use");
        return Response.json({ type: "error", error: billing.error },
          { status: billing.status, headers: { "x-should-retry": "false" } });
      });
    const answer = await answerQuestion([], role === "deposits" ? "두 번째 업체" : "오늘 받은 돈", call,
      async tool => ({ type: "tool_result", tool_use_id: tool.id, content: "가상입금자 36,789원" }), role);
    assert.match(answer, /잠시 뒤 다시/);
    assert.deepEqual(calls.map(c => c.origin), Array(role === "deposits" ? 2 : 1).fill("https://api.anthropic.com"));
    if (role === "deposits") assert.match(JSON.stringify(calls[1].messages), /가상입금자/);
  }
});
