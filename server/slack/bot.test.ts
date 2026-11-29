import assert from "node:assert/strict";
import test from "node:test";
import { WebAPIPlatformError } from "@slack/web-api";
import { allowedUsers, classifyEvent, createEventHandler, splitReply } from "./bot";

const mention = { type: "app_mention", channel: "C1", user: "U1", text: "<@SELF> 요청", ts: "9" };
const dm = { ...mention, type: "message", channel_type: "im", channel: "D1" };
const allow = allowedUsers(" U1 , , U2, U1 ");

test("채널 멘션과 일대일 DM만 처리하고 봇·자기 글·subtype·허용 목록 밖 사용자를 거른다", () => {
  assert.deepEqual(Array.from(allow), ["U1", "U2"]);
  for (const event of [{ ...mention, bot_id: "B1" }, { ...mention, user: "SELF" },
    { ...dm, subtype: "message_changed" }, { ...dm, subtype: "message_deleted" }, { ...mention, subtype: "channel_join" },
    { ...dm, channel_type: "channel" }, { ...dm, channel_type: "mpim" }, { ...dm, type: "reaction_added" }]) {
    assert.equal(classifyEvent(event, "SELF", allow).kind, "ignore");
  }
  assert.equal(classifyEvent({ ...dm, user: "U3" }, "SELF", allow).kind, "denied");
  assert.equal(classifyEvent({ ...dm, user: "U3" }, "SELF", allowedUsers(" , ")).kind, "answer");
  for (const [event, target] of [
    [mention, { channel: "C1" }], [{ ...mention, thread_ts: "1" }, { channel: "C1", thread_ts: "1" }],
    [{ ...mention, thread_ts: mention.ts }, { channel: "C1" }], [dm, { channel: "D1" }],
    [{ ...dm, thread_ts: "1" }, { channel: "D1", thread_ts: "1" }],
  ] as const) {
    const decision = classifyEvent(event, "SELF", allow);
    assert.equal(decision.kind, "answer");
    assert.deepEqual(decision.target, target);
  }
});

test("3,900자 경계의 이모지와 개행을 온전히 보존한다", () => {
  for (const value of ["가".repeat(3900), "한".repeat(3899) + "🌱\n" + "끝".repeat(3900)]) {
    const chunks = splitReply(value);
    assert.equal(chunks.join(""), value);
    assert.ok(chunks.every(chunk => chunk.length <= 3900 && chunk.isWellFormed()));
    assert.equal(chunks.length, Math.ceil(value.length / 3900));
  }
});

type Slack = Parameters<typeof createEventHandler>[0];
type Event = Parameters<typeof classifyEvent>[0];
function fixture(answer: Parameters<typeof createEventHandler>[3]) {
  const calls: string[] = [];
  const posts: { channel: string; text?: string; thread_ts?: string }[] = [];
  const edits: { channel: string; ts: string; text?: string }[] = [];
  const web: Slack = {
    chat: {
      async postMessage(args) { calls.push("post"); posts.push(args); return { ok: true, ts: "placeholder" }; },
      async update(args) { calls.push("update"); edits.push(args); return { ok: true }; },
    },
    conversations: {
      async history(args) {
        calls.push("history");
        assert.deepEqual(args, { channel: "C1", latest: "9", inclusive: false, limit: 15 });
        return { ok: true, messages: [
          { user: "SELF", text: "_확인 중…_", ts: "8" },
          { user: "SELF", text: "이전 답", ts: "7", subtype: "bot_message" },
          { user: "U1", text: "이전 질문", ts: "6" },
        ] };
      },
      async replies() { throw new Error("unexpected-replies"); },
    },
    users: { async info({ user }) {
      calls.push("user-" + user);
      return { ok: true, user: { profile: { display_name: "대표" } } };
    } },
  };
  const handle = createEventHandler(web, "SELF", allow, answer);
  const send = (event: Event = mention, id = "E1") => handle({ event, body: { event_id: id }, async ack() { calls.push("ack"); } });
  return { web, calls, posts, edits, send };
}

test("ack 후 최상위 자리표시를 갱신하며 중복 이벤트·미허용 사용자는 글을 남기지 않는다", async () => {
  const f = fixture(async (context, question) => {
    assert.deepEqual(context, ["대표: 이전 질문", "심다비서: 이전 답"]);
    assert.equal(question, "대표: 요청");
    return "가".repeat(3900) + "계속";
  });
  await Promise.all([f.send(), f.send()]);
  await f.send({ ...mention, user: "U3" }, "denied");
  await f.send({ ...mention, bot_id: "B" }, "bot");
  assert.deepEqual(f.calls, ["ack", "ack", "post", "history", "user-U1", "update", "post", "ack", "ack"]);
  assert.deepEqual(f.posts, [{ channel: "C1", text: "_확인 중…_" }, { channel: "C1", text: "계속" }]);
  assert.deepEqual(f.edits, [{ channel: "C1", ts: "placeholder", text: "가".repeat(3900) }]);
});

test("긴 스레드는 마지막 30개를 쓰고 자리표시와 이어지는 글 모두 같은 스레드에 올린다", async () => {
  const f = fixture(async context => {
    assert.equal(context.length, 30);
    assert.equal(context[0], "대표: 6");
    assert.equal(context.at(-1), "대표: 35");
    return "글".repeat(3901);
  });
  f.web.conversations.replies = async args => {
    assert.equal(args.ts, "1");
    assert.equal(args.latest, "99");
    assert.equal(args.limit, 30);
    const texts = args.cursor ? [31, 32, 33, 34, 35] : Array.from({ length: 30 }, (_, i) => 1 + i);
    return { ok: true, messages: texts.map(i => ({ text: String(i), user: "U1", ts: String(i) })),
      response_metadata: { next_cursor: args.cursor ? "" : "c2" } };
  };
  await f.send({ ...mention, ts: "99", thread_ts: "1" });
  assert.equal(f.edits[0].text?.length, 3900);
  assert.ok(f.posts.every(p => p.thread_ts === "1" && p.channel === "C1"));
  assert.equal(f.calls.filter(c => c === "user-U1").length, 1);
});

test("DM의 맥락과 답은 같은 DM에서 처리하고 본문과 원격 오류 메시지는 로그에 남기지 않는다", async t => {
  const logs: unknown[][] = [];
  t.mock.method(console, "info", (...fields: unknown[]) => { logs.push(fields); });
  t.mock.method(console, "error", (...fields: unknown[]) => { logs.push(fields); });
  let contextSeen: string[] = [];
  const f = fixture(async context => {
    contextSeen = context;
    throw new Error("fixture-sensitive-error");
  });
  f.web.conversations.history = async args => {
    assert.equal(args.channel, "D1");
    assert.equal(args.limit, 15);
    return { ok: true, messages: [{ user: "U1", text: "fixture-sensitive-history" }] };
  };
  await f.send({ ...dm, text: "fixture-sensitive-question" });
  assert.deepEqual(contextSeen, ["대표: fixture-sensitive-history"]);
  assert.deepEqual(f.posts, [{ channel: "D1", text: "_확인 중…_" }]);
  assert.equal(f.edits[0].channel, "D1");
  assert.doesNotMatch(JSON.stringify(logs), /fixture-sensitive/);
});

test("스레드 읽기 권한 부족을 모델에 알리고 답 생성 실패 시 지정 문구로 교체한다", async () => {
  let contextSeen: string[] = [];
  const f = fixture(async context => { contextSeen = context; throw new Error("fixture-private-detail"); });
  f.web.conversations.replies = async () => { throw new WebAPIPlatformError({ ok: false, error: "missing_scope" }); };
  await f.send({ ...mention, thread_ts: "1" });
  assert.match(contextSeen.join(""), /이전 대화를 조회할 권한/);
  assert.deepEqual(f.edits, [{ channel: "C1", ts: "placeholder", text: "지금 답을 만들지 못했습니다. 잠시 뒤 다시 불러 주세요." }]);
});

test("긴 답 전송이 중간에 실패하면 게시한 조각을 보존하고 같은 위치에 안내를 한 번 시도한다", async t => {
  const logs = t.mock.method(console, "error", () => {});
  const first = "가".repeat(3900), second = "나".repeat(3900), third = "다".repeat(3900);
  const notice = "_(답의 나머지를 보내지 못했습니다)_";
  for (const noticeFails of [false, true]) {
    const f = fixture(async () => first + second + third + "마지막");
    f.web.conversations.replies = async () => ({ ok: true, messages: [] });
    const post = f.web.chat.postMessage;
    const noticeError = new Error("전송 실패");
    f.web.chat.postMessage = async args => {
      const response = await post(args);
      assert.ok("text" in args);
      if (args.text === third) throw new Error("조각 전송 실패");
      if (args.text === notice && noticeFails) throw noticeError;
      return response;
    };
    const target = { channel: "C1", thread_ts: "1" };
    const sent = f.send({ ...mention, ...target });
    if (noticeFails) await assert.rejects(sent, noticeError);
    else await sent;
    assert.deepEqual(f.edits, [{ channel: "C1", ts: "placeholder", text: first }]);
    assert.deepEqual(f.posts, ["_확인 중…_", second, third, notice].map(text => ({ ...target, text })));
  }
  assert.deepEqual(logs.mock.calls.map(call => call.arguments), [
    ["slack_reply_continuation", { kind: "Error" }], ["slack_reply_continuation", { kind: "Error" }],
  ]);
});

test("첫 조각의 chat.update가 실패하면 전송 오류를 전달하고 자리표시를 다시 덮지 않는다", async () => {
  const f = fixture(async () => "답".repeat(3901));
  const update = f.web.chat.update;
  const failed = new Error("chat.update 실패");
  f.web.chat.update = async args => {
    await update(args);
    throw failed;
  };
  await assert.rejects(f.send(), failed);
  assert.deepEqual(f.edits, [{ channel: "C1", ts: "placeholder", text: "답".repeat(3900) }]);
  assert.deepEqual(f.posts, [{ channel: "C1", text: "_확인 중…_" }]);
});

test("중복 제거는 최근 이벤트 500개만 기억한다", async t => {
  t.mock.method(console, "info", () => {});
  const f = fixture(async () => "답");
  for (let i = 0; i <= 500; i++) await f.send(mention, String(i));
  await f.send(mention, "1");
  assert.equal(f.posts.length, 501);
  await f.send(mention, "0");
  assert.equal(f.posts.length, 502);
});
