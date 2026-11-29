import assert from "node:assert/strict";
import test from "node:test";
import type { ToolUseBlock } from "@anthropic-ai/sdk/resources/messages/messages";
import { answerQuestion } from "./assistant";
import { createToolExecutor } from "./erp-tools";
import type { ModelCall, ModelRequest } from "./model";

type Reply = NonNullable<Awaited<ReturnType<ModelCall>>["reply"]>;
const tool: ToolUseBlock = { type: "tool_use", id: "call-1", name: "find_customers", input: {}, caller: { type: "direct" } };
const text = (value: string) => ({ type: "text" as const, text: value, citations: null });
const neverExecute = () => assert.fail("도구가 실행됨");

test("맥락·요청을 조립하고 여러 도구 결과를 원래 ID와 순서로 이어 보낸다", async () => {
  const requests: ModelRequest[] = [];
  const replies: Reply[] = [
    { stop_reason: "tool_use", content: [tool, { ...tool, id: "call-2", input: { name: "심다" } }] },
    { stop_reason: "pause_turn", content: [text("계속")] },
    { stop_reason: "end_turn", content: [text("최종 답")] },
  ];
  let hits = 0;
  const execute = createToolExecutor("fixture", async () => {
    hits++;
    return Response.json({ items: [], hasMore: false });
  }, { baseUrl: "https://erp.example", token: "erp-fixture" });
  const result = await answerQuestion(["대표: 지난 요청", "심다비서: 이전 답"], "박근수: 이번 요청", async request => {
    requests.push(structuredClone(request));
    return { route: "primary", reply: replies.shift()! };
  }, execute);
  assert.equal(result, "최종 답");
  assert.equal(hits, 1);
  for (const request of requests) {
    assert.equal(request.max_tokens, 8000);
    assert.deepEqual(Object.keys(request).sort(), ["max_tokens", "messages", "system", "tools"]);
    assert.equal(typeof request.system, "string");
    assert.deepEqual(request.tools?.map(t => "name" in t && t.name), ["find_bills", "find_customers", "find_channels"]);
  }
  assert.match(String(requests[0].messages[0].content), /대표: 지난 요청\n심다비서: 이전 답[\s\S]*박근수: 이번 요청/);
  const results = requests[1].messages[2];
  assert.equal(results.role, "user");
  assert.ok(Array.isArray(results.content));
  assert.deepEqual(results.content.map(b => b.type === "tool_result" && [b.tool_use_id, b.is_error ?? false]),
    [["call-1", true], ["call-2", false]]);
  assert.deepEqual(requests[2].messages.at(-1), { role: "assistant", content: [text("계속")] });
});

test("refusal 및 max_tokens에서 잘린 도구 호출은 실행하지 않는다", async () => {
  const run = (reply: Reply) => answerQuestion([], "요청", async () => ({ route: "primary", reply }), neverExecute);
  assert.match(await run({ stop_reason: "refusal", content: [tool] }), /답변드리기 어렵/);
  await assert.rejects(run({ stop_reason: "max_tokens", content: [text("처리 중"), tool] }), /IncompleteToolInput/);
  assert.equal(await run({ stop_reason: "max_tokens", content: [text("확인한 내용")] }), "확인한 내용");
});

test("최대 여섯 번 왕복한 뒤에는 결과를 보낼 수 없는 도구를 실행하지 않는다", async () => {
  let calls = 0, executions = 0;
  await assert.rejects(answerQuestion([], "요청", async () => {
    calls++;
    return { route: "primary", reply: { stop_reason: "tool_use", content: [tool] } };
  }, async block => {
    executions++;
    return { type: "tool_result", tool_use_id: block.id, content: "[]" };
  }), /ModelRoundLimit/);
  assert.equal(calls, 6);
  assert.equal(executions, 5);
});

test("2라운드에 경로가 바뀌면 최초 사용자 메시지로 재시작하고 새 경로에 여섯 라운드를 허용한다", async () => {
  const requests: ModelRequest[] = [];
  const answer = await answerQuestion(["대표: 지난 요청"], "최근 청구", async (request, historyRoute) => {
    requests.push(structuredClone(request));
    const step = requests.length;
    if (step === 1) {
      assert.equal(historyRoute, undefined);
      return { route: "primary", reply: { stop_reason: "pause_turn", content: [text("기본 모델 이력")] } };
    }
    if (step === 2) {
      assert.equal(historyRoute, "primary");
      assert.equal(request.messages.length, 2);
      return { route: "fallback", reply: { stop_reason: "tool_use", content: [tool] } };
    }
    assert.equal(historyRoute, "fallback");
    assert.equal(request.messages.length, step - 2);
    return { route: "fallback", reply: { stop_reason: step === 8 ? "end_turn" : "pause_turn", content: [text("비상 답")] } };
  }, neverExecute);
  assert.equal(answer, "비상 답");
  assert.equal(requests.length, 8);
  assert.deepEqual(requests[2].messages, requests[0].messages);
  assert.equal(requests[2].messages.length, 1);
});

test("두 번째 전환도 최초 메시지로 재시작하고 세 번째 전환에서 종료한다", async () => {
  const replies: Awaited<ReturnType<ModelCall>>[] = [
    { route: "primary", reply: { stop_reason: "pause_turn", content: [text("기본")] } },
    { route: "fallback", reply: null },
    { route: "fallback", reply: { stop_reason: "pause_turn", content: [text("비상")] } },
    { route: "primary", reply: null },
    { route: "primary", reply: { stop_reason: "pause_turn", content: [text("다시 기본")] } },
    { route: "fallback", reply: null },
  ];
  const lengths: number[] = [];
  await assert.rejects(answerQuestion([], "질문", async request => {
    lengths.push(request.messages.length);
    return replies.shift()!;
  }, neverExecute), { name: "ModelRouteChangedTooOften" });
  assert.deepEqual(lengths, [1, 2, 1, 2, 1, 2]);
});
