import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebAPIPlatformError } from "@slack/web-api";
import { allowedUsers, classifyEvent, createEventHandler, splitReply, startBot, missingBotSettings } from "./bot";
import { loadChannelRoles, type ChannelRoles } from "./roles";

const mention = { type: "app_mention", channel: "C1", user: "U1", text: "<@SELF> 요청", ts: "9" };
const dm = { ...mention, type: "message", channel_type: "im", channel: "D1" };
const allow = allowedUsers(" U1 , , U2, U1 ");
const channelRoles: ChannelRoles = new Map([
  ["C1", { role: "payments", autoReply: true }],
  ["G2", { role: "payments", autoReply: false }],
]);

test("역할 파일은 유효한 채널만 읽고 잘못된 키·값·JSON 본문은 로그에 남기지 않는다", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".slack-roles-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "channel-roles.json");
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal((await loadChannelRoles(path)).size, 0);
  assert.equal(warnings.mock.callCount(), 0);
  await writeFile(path, JSON.stringify({
    C1: { role: "payments", autoReply: true },
    C2: { role: "fixture-private-value", autoReply: true },
    C3: { role: "constructor", autoReply: false },
    C4: { role: "payments", autoReply: "false" },
    C5: null,
    C6: { role: "ceo" },
    "fixture-private-key": { role: "payments", autoReply: true },
    G7: { role: "ceo", autoReply: false },
    C8: { role: "clients", autoReply: false },
  }));
  assert.deepEqual(Array.from(await loadChannelRoles(path)), [
    ["C1", { role: "payments", autoReply: true }], ["G7", { role: "ceo", autoReply: false }],
    ["C8", { role: "clients", autoReply: false }],
  ]);
  for (const source of ["[]", "null", '{"fixture-private-json"']) {
    await writeFile(path, source);
    assert.equal((await loadChannelRoles(path)).size, 0);
  }
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[1]), [
    { channel: "C2", reason: "unknown_role" }, { channel: "C3", reason: "unknown_role" },
    { channel: "C4", reason: "invalid_entry" }, { channel: "C5", reason: "invalid_entry" },
    { channel: "C6", reason: "invalid_entry" }, { reason: "invalid_channel_id" },
    { reason: "expected_object" }, { reason: "expected_object" }, { reason: "invalid_json" },
  ]);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /fixture-private/);
});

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
function fixture(answer: Parameters<typeof createEventHandler>[3], config?: ChannelRoles) {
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
  const handle = createEventHandler(web, "SELF", allow, answer, config);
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
  f.web.conversations.history = async () => ({ ok: true, messages: [] });
  for (let i = 0; i <= 500; i++) await f.send({ ...mention, ts: String(i) }, String(i));
  await f.send({ ...mention, ts: "1" }, "1");
  assert.equal(f.posts.length, 501);
  await f.send({ ...mention, ts: "0" }, "0");
  assert.equal(f.posts.length, 502);
});

test("자동 응답은 공개·비공개 채널의 허용된 사람의 최상위 새 글에만 적용한다", () => {
  const message = { ...mention, type: "message", channel_type: "channel", text: "환불 방법" };
  const classify = (event: Event) => classifyEvent(event, "SELF", allow, channelRoles);
  for (const event of [message, { ...message, channel_type: "group" }, { ...message, thread_ts: message.ts }]) {
    const result = classify(event);
    assert.equal(result.kind, "answer");
    assert.equal(result.role, "payments");
    assert.deepEqual(result.target, { channel: "C1" });
  }
  for (const event of [{ ...message, channel: "G2" }, { ...message, channel: "C3" }, { ...message, thread_ts: "1" },
    { ...message, bot_id: "B" }, { ...message, user: "SELF" }, { ...message, subtype: "file_share" },
    { ...message, channel_type: "mpim" }]) assert.equal(classify(event).kind, "ignore");
  assert.equal(classify({ ...message, user: "U3" }).kind, "denied");
  for (const [event, role] of [[{ ...mention, channel: "G2", thread_ts: "1" }, "payments"],
    [{ ...mention, channel: "C3" }, "ceo"], [dm, "ceo"]] as const) {
    const result = classify(event);
    assert.equal(result.kind, "answer");
    assert.equal(result.role, role);
  }
});

test("자동 응답과 멘션이 같은 글이면 도착 순서와 관계없이 한 번만 답하고 다른 채널의 같은 ts는 처리한다", async () => {
  const message = { ...mention, type: "message", channel_type: "channel" };
  for (const events of [[message, mention], [mention, message]]) {
    const seen: string[] = [];
    const f = fixture(async (_context, question, role) => { seen.push(role); return question; }, channelRoles);
    f.web.conversations.history = async () => ({ ok: true, messages: [] });
    await Promise.all(events.map(event => f.send(event, event.type)));
    await f.send({ ...mention, channel: "C2" }, "other-channel");
    assert.deepEqual(seen, ["payments", "ceo"]);
    assert.deepEqual(f.edits.map(e => [e.channel, e.text]), [["C1", "대표: 요청"], ["C2", "대표: 요청"]]);
  }
});

test("채널 ID 멘션은 모델·맥락 조회 없이 원래 위치에 ID와 역할을 한 번 답한다", async () => {
  const f = fixture(async () => assert.fail("모델 호출"), channelRoles);
  const text = "  <@SELF>  채널 ID  ";
  await f.send({ ...mention, text, type: "message", channel_type: "channel" }, "message");
  await f.send({ ...mention, text }, "mention");
  await f.send({ ...mention, channel: "C3", thread_ts: "1", text }, "thread");
  await f.send({ ...mention, text, user: "U3", ts: "10" }, "denied");
  assert.deepEqual(f.posts, [
    { channel: "C1", text: "이 채널 ID: C1\n현재 역할: 채널·결제 담당 (payments)" },
    { channel: "C3", thread_ts: "1", text: "이 채널 ID: C3\n현재 역할: CEO 비서 (ceo)" },
  ]);
  assert.deepEqual(f.calls, ["ack", "post", "ack", "ack", "post", "ack"]);
});

test("멘션 없는 채널 ID나 추가 문구는 일반 질문으로 처리한다", async () => {
  const f = fixture(async (_context, question) => question, channelRoles);
  f.web.conversations.replies = async () => ({ ok: true, messages: [] });
  const message = { ...mention, type: "message", channel_type: "channel", text: "채널 ID" };
  await f.send(message);
  await f.send({ ...mention, type:"message", channel_type:"channel", ts: "10", text: "<@SELF> 채널 ID 알려주세요", thread_ts: "1" }, "longer");
  assert.deepEqual(f.edits.map(edit => edit.text), ["대표: 채널 ID", "대표: 채널 ID 알려주세요"]);
});

test("노션 토큰 없이 시작해 소켓 이벤트를 등록하고 ERP 미송달 목록을 읽는다",async()=>{
  const env = {SLACK_APP_TOKEN:"가상",SLACK_BOT_TOKEN:"가상",ANTHROPIC_API_KEY:"가상",ERP_BOT_TOKEN:"가상",
    ERP_BASE_URL:"https://erp.invalid",SLACK_CHANNEL_ROLES_FILE:"/nonexistent-test-directory/roles.json"};
  assert.deepEqual(missingBotSettings(env),[]);
  const events:string[]=[];
  let started = false, polls = 0;
  const stop = await startBot(env,{web:{auth:{async test(){return {user_id:"U12345678",team_id:"T123"};}},chat:{}} as never,
    socket:{on(name:string){events.push(name);},async start(){started=true;}} as never,
    fetch:async url=>{assert.equal(String(url),"https://erp.invalid/api/erp/bot/approval-notices");polls++;return Response.json({ids:[],after:null});}});
  stop?.();
  assert.equal(started,true);
  assert.deepEqual(events,["interactive","app_mention","message","error"]);
  assert.equal(polls,1);
});
test("청구 도구는 DM과 지정된 비공개 채널에서 열리고 공개 결제 채널과 미지정 채널에서는 숨긴다",()=>{
  for (const [event,expected] of [[dm,true],[{...mention,type:"message",channel_type:"group"},true],
    [{...mention,type:"message",channel_type:"channel"},false],[{...mention,channel:"G9",channel_type:"group"},false]] as const) {
    const result = classifyEvent(event,"SELF",allow,channelRoles);
    assert.equal(result.kind,"answer");assert.equal(result.billingChannel,expected);
  }
});

test("공개 채널의 멘션 메시지는 세금계산서 역할일 때만 청구를 허용하고 중복 app_mention은 무시한다", () => {
  const channel = "C0CMV1KV4RY";
  const message = { ...mention, channel, type: "message", channel_type: "channel" };
  for (const role of ["invoices", "payments", "ceo", "clients"] as const) {
    const config: ChannelRoles = new Map([[channel, { role, autoReply: false }]]);
    const result = classifyEvent(message, "SELF", allow, config);
    assert.equal(result.kind, "answer");
    assert.equal(result.role, role);
    assert.equal(result.billingChannel, role === "invoices");
    assert.equal(classifyEvent({ ...mention, channel }, "SELF", allow, config).kind, "ignore");
  }
});

test("공개 세금계산서 채널에서도 연결되지 않은 ERP 직원에게는 청구 도구를 열지 않는다", { timeout: 5000 }, async t => {
  const channel = "C0CMV1KV4RY", user = "U12345678";
  const dir = await mkdtemp(join(tmpdir(), "simda-invoices-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "channel-roles.json");
  await writeFile(file, JSON.stringify({ [channel]: { role: "invoices", autoReply: false } }));
  t.mock.method(globalThis, "fetch", () => assert.fail("예상하지 않은 외부 요청"));
  type Envelope = Parameters<ReturnType<typeof createEventHandler>>[0];
  let message: ((envelope: Envelope) => void) | undefined;
  let receive!: (text: string | undefined) => void;
  const reply = new Promise<string | undefined>(resolve => { receive = resolve; });
  const web = {
    auth: { async test() { return { user_id: "SELF", team_id: "T123" }; } },
    conversations: { async history() { return { ok: true, messages: [] }; } },
    users: { async info() { return { ok: true }; } },
    chat: {
      async postMessage() { return { ok: true, ts: "10" }; },
      async update({ text }: { text?: string }) { receive(text); return { ok: true }; },
    },
  };
  const paths: string[] = [];
  const stop = await startBot({
    SLACK_APP_TOKEN: "가상", SLACK_BOT_TOKEN: "가상", ANTHROPIC_API_KEY: "가상", ERP_BOT_TOKEN: "가상",
    ERP_BASE_URL: "https://erp.invalid", SLACK_CHANNEL_ROLES_FILE: file,
  }, {
    web: web as never,
    socket: {
      on(name: string, listener: (event: Envelope) => void) { if (name === "message") message = listener; },
      async start() {},
    } as never,
    fetch: async url => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/erp/bot/approval-notices") return Response.json({ ids: [], after: null });
      paths.push(path);
      return new Response(null, { status: 404 });
    },
  });
  t.after(() => stop?.());
  assert.ok(message);
  message({ ack: async () => {}, body: { event_id: "E1" },
    event: { ...mention, type: "message", channel_type: "channel", channel, user, text: "<@SELF> 청구 보여 주세요." } });
  assert.equal(await reply, "청구 기능은 ERP 직원과 연결된 슬랙 계정으로, DM·비공개 업무 채널·세금계산서 채널에서 쓸 수 있습니다.");
  assert.deepEqual(paths, ["/api/erp/bot/staff/by-slack/" + user]);
});

test("채널의 업무 정리와 일반 기회 질문은 기존 역할과 대화 이력을 유지한다", async () => {
  const f = fixture(async (history, question, role) => {
    assert.equal(role, "payments");
    assert.ok(history.includes("대표: 오늘 할 일 정리해줘"));
    assert.ok(history.includes("대표: 영업 기회 조회 회의에서 정리하자"));
    return question;
  },channelRoles);
  const messages=[{user:"U1",ts:"6",text:"오늘 할 일 정리해줘"},{user:"U1",ts:"5",text:"영업 기회 조회 회의에서 정리하자"}];
  f.web.conversations.history=async()=>({ok:true,messages});
  for (const text of ["오늘 할 일 정리해줘","기회가 되면 화분을 옮겨줘","영업 기회 조회해줘"]) {
    const i=f.edits.length;
    await f.send({...mention,type:"message",channel_type:"channel",text:"<@SELF> "+text,ts:String(9+i)},String(i));
  }
  assert.deepEqual(f.edits.map(e=>e.text),["대표: 오늘 할 일 정리해줘","대표: 기회가 되면 화분을 옮겨줘","대표: 영업 기회 조회해줘"]);
  assert.ok(f.posts.every(p=>!p.text?.includes("직원의 DM")));
});

test("DM에서만 명시적인 CRM 요청을 직원 연결 확인으로 보낸다", async () => {
  const {crmQuestion}=await import("./roles");
  for(const text of ["영업 기회","CRM 목록","기회 등록","할 일 예약","할 일 목록","견적 초안 작성"]) assert.ok(crmQuestion(text),text);
  for(const text of ["오늘 할 일 정리해줘","새로운 기회가 생겼어","다음 할 일은 뭐지"]) assert.ok(!crmQuestion(text),text);
  const f=fixture(async()=>assert.fail("연결 확인 전 도구 접근"));
  await f.send({...dm,text:"기회 조회해줘"});
  assert.ok(f.posts.some(p=>p.text?.includes("연결된 직원의 DM")));
});
