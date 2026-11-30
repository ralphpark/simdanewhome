import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { depositsChannel } from "../../shared/erp-slack-bank";
import { MAX_BANK_BYTES } from "../../shared/erp-bank";
import { classifyEvent, createEventHandler, notifyBankReviewer } from "./bot";
import { answerQuestion, financialQuestion } from "./assistant";
import type { ChannelRoles } from "./roles";
import { bankFile, cleanImage, downloadBank, extractCapture } from "./bank-media";
import { createBankFiles } from "./bank-files";
import { createBotWriteApi, createToolExecutor, type TargetRecords } from "./erp-tools";

const config: ChannelRoles = new Map([[depositsChannel, { role: "deposits", autoReply: false }], ["CINVOICE", {
  role: "invoices",
  autoReply: false,
}]]);
const file = {
  id: "FABC",
  size: 8,
  mimetype: "text/csv",
  mode: "hosted",
  url_private: "https://files.slack.com/files-pri/T1-FABC/file.csv",
};
const event = {
  type: "message",
  channel: depositsChannel,
  channel_type: "group",
  user: "U12345678",
  ts: "111.2",
  files: [file],
};
test("입금 채널의 무멘션 파일은 subtype과 autoReply에 관계없이 원문에서만 받는다", () => {
  const classify = (e: typeof event & Record<string, unknown>) =>
    classifyEvent(e, "SELF", new Set(["U12345678"]), config).kind;
  for (const subtype of ["file_share", undefined, "thread_broadcast"]) {
    assert.equal(classify({ ...event, subtype }), "file");
  }
  for (
    const patch of [{ channel: "CINVOICE" }, { channel: "D1" }, { bot_id: "B" }, { subtype: "message_changed" }, {
      subtype: "message_deleted",
    }, { type: "app_mention" }]
  ) {
    assert.equal(classify({ ...event, ...patch }), "ignore");
  }
  assert.equal(classify({ ...event, user: "UOTHER" }), "denied");
});
test("공개 세금계산서 입금 요청은 직원 DM에서만 조회·응답하고 채널 이력은 모델에 보내지 않는다", async () => {
  const posts: { channel: string; text: string }[] = [], seen: string[] = [];
  const web = {
    chat: {
      async postMessage(p: any) {
        posts.push(p);
        return { ok: true, ts: "1.5" };
      },
      async update(p: any) {
        posts.push(p);
        return { ok: true };
      },
    },
    conversations: { history: () => assert.fail(), replies: () => assert.fail() },
    users: { info: async () => ({ ok: true, user: { name: "가상 직원" } }) },
  };
  let linked = true, privateChannel = true;
  const handle = createEventHandler(
    web as never,
    "SELF",
    new Set(),
    async (history, _q, role, ev) => {
      assert.deepEqual(history, []);
      assert.equal(role, "deposits");
      assert.equal(ev.target.channel, "D1");
      seen.push("조회");
      return "가상입금자 · 36,000원";
    },
    config,
    {
      team: "T1",
      dm: async () => "D1",
      linked: async () => linked,
      privateChannel: async () => privateChannel,
      file: async () => {
        seen.push("파일");
      },
    },
  );
  const send = (e: any, team_id = "T1") =>
    handle({ event: e, body: { event_id: randomUUID(), team_id }, ack: async () => {} });
  await send({
    ...event,
    files: undefined,
    channel: "CINVOICE",
    channel_type: "channel",
    text: "<@SELF> 오늘 입금 36000원 계산서 발행",
  });
  assert.deepEqual(seen, ["조회"]);
  assert.equal(posts.filter((p) => p.channel === "CINVOICE").length, 1);
  assert.doesNotMatch(JSON.stringify(posts.filter((p) => p.channel === "CINVOICE")), /36000|36,000|가상입금자/);
  assert.ok(posts.some((p) => p.channel === "D1" && p.text.includes("가상입금자")));
  linked = false;
  await send({ ...event, ts: "2" });
  linked = true;
  privateChannel = false;
  await send({ ...event, ts: "3" });
  privateChannel = true;
  await send({ ...event, ts: "4" }, "TOTHER");
  assert.deepEqual(seen, ["조회"]);
  await send({ ...event, ts: "5" });
  assert.deepEqual(seen, ["조회", "파일"]);
});
test("슬랙 원본 호스트·메타·실제 바이트 한도를 확인하고 리다이렉트를 따르지 않는다", async () => {
  for (
    const patch of [
      { url_private: "https://outside.invalid/files-pri/T1-FABC/file.csv" },
      { url_private: "https://files.slack.com/files-tmb/T1-FABC/file.png" },
      { thumb_100: file.url_private },
      { is_external: true },
      { mimetype: "text/html" },
      { size: MAX_BANK_BYTES + 1 },
      { mode: "external" },
      { url_private: "https://files.slack.com/files-pri/T1-FOTHER/a" },
    ]
  ) {
    assert.throws(() => bankFile({ ...file, ...patch }));
  }
  await assert.rejects(downloadBank(bankFile(file), "fixture", async (url, opts) => {
    assert.equal(url, file.url_private);
    assert.equal(opts?.redirect, "error");
    assert.equal(new Headers(opts?.headers).get("Authorization"), "Bearer fixture");
    return new Response("123456789");
  }));
  assert.equal((await downloadBank(bankFile(file), "fixture", async () => new Response("12345678"))).length, 8);
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN9sAAAAASUVORK5CYII=",
  "base64",
);
test("캡처는 실제 형식·픽셀을 검사하고 메타데이터를 제거한 뒤 별도 기본 모델 요청만 보낸다", async () => {
  const meta = Buffer.alloc(18);
  meta.writeUInt32BE(6);
  meta.write("tEXt", 4);
  meta.write("secret", 8);
  const withMeta = Buffer.concat([png.subarray(0, 33), meta, png.subarray(33)]);
  assert.deepEqual(cleanImage(withMeta, "image/png"), png);
  assert.throws(() => cleanImage(png, "image/jpeg"));
  const big = Buffer.from(png);
  big.writeUInt32BE(10000, 16);
  assert.throws(() => cleanImage(big, "image/png"));
  await assert.rejects(
    extractCapture(withMeta, "image/png", async (req, history, primaryOnly) => {
      assert.equal(history, undefined);
      assert.equal(primaryOnly, true);
      assert.equal(req.tools, undefined);
      assert.equal(req.messages.length, 1);
      const image = (req.messages[0].content as any[])[0];
      assert.deepEqual(Buffer.from(image.source.data, "base64"), png);
      return {
        route: "primary",
        reply: { stop_reason: "end_turn", content: [{ type: "text", text: "잘못된 표" } as never] },
      };
    }),
    /캡처에서/,
  );
});
test("은행 원본은 연결된 직원만 다운로드하며 확인은 원 워크스페이스·DM·메시지·요청자에게 1회만 적용한다", async () => {
  const messages: any[] = [], saved: any[] = [], rejected: any[] = [], requests: any[] = [];
  let linked = false, downloads = 0;
  const chat = {
    postMessage: async (p: any) => {
      messages.push(p);
      return { ok: true, channel: p.channel, ts: "123.4" };
    },
    update: async (p: any) => {
      saved.push(p);
      return { ok: true };
    },
    postEphemeral: async (p: any) => {
      rejected.push(p);
      return { ok: true };
    },
  };
  const bank = createBankFiles({
    team: "T1",
    chat,
    token: "fixture",
    linked: async () => linked,
    vision: false,
    call: () => assert.fail(),
    fetch: async () => {
      downloads++;
      return new Response("12345678");
    },
    api: async (path, _m, body) => {
      requests.push({ path, body });
      return Response.json(
        path.endsWith("preview")
          ? {
            period: ["2099-01-01", "2099-01-01"],
            count: 1,
            counts: { new: 1, duplicate: 0, conflict: 0 },
            incoming: 75,
            issues: [],
            sheetExcluded: 0,
            review: false,
            capture: false,
            rows: [{ day: "2099-01-01", time: null, direction: "in", party: "가상", amount: 75, status: "new" }],
            ticket: "불투명확인표",
          }
          : { success: true },
      );
    },
  });
  await assert.rejects(bank.receive("U1", "D1", file));
  assert.equal(downloads, 0);
  linked = true;
  await bank.receive("U1", "D1", file);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.source.fileId, "FABC");
  const action = messages[0].blocks[1].elements[0];
  assert.equal(action.text.text, "확인하고 가져오기");
  const click = (user = "U1", team = "T1", channel = "D1", ts = "123.4", action_id = action.action_id) =>
    bank.interact({
      ack: async () => {},
      body: {
        type: "block_actions",
        team: { id: team },
        user: { id: user },
        channel: { id: channel },
        message: { ts },
        actions: [{ ...action, action_id }],
      },
    });
  await click("U2");
  await click("U1", "TOTHER");
  await click("U1", "T1", "DOTHER");
  await click("U1", "T1", "D1", "123.5");
  assert.equal(requests.length, 1);
  assert.ok(rejected.length);
  await Promise.all([click(), click()]);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.ticket, "불투명확인표");
  assert.match(saved[0].text, /가져왔습니다/);
});
test("복수 동액 후보를 임의로 골라 청구를 제안할 수 없다", async () => {
  const targets: TargetRecords = new Map();
  const ids = [randomUUID(), randomUUID()];
  const read = createToolExecutor(
    "U1",
    async () =>
      Response.json({
        count: 2,
        total: 72000,
        hasMore: false,
        hasStatement: true,
        lastTradedOn: "2099-01-01",
        items: ids.map((id, i) => ({
          id,
          partyLabel: "가상" + i,
          tradedOn: "2099-01-01",
          tradedTime: null,
          amount: 36000,
          remaining: 36000,
          bankVersion: 1,
          state: "확인 필요",
        })),
      }),
    { baseUrl: "https://erp.invalid", token: "fixture" },
    targets,
  );
  assert.ok(!(await read({ id: "read", name: "find_deposits", input: { today: true, amount: 36000 } })).is_error);
  const write = createBotWriteApi(() => assert.fail("선택 전 API 호출"), {
    baseUrl: "https://erp.invalid",
    token: "fixture",
  });
  await assert.rejects(
    write.billProposal(
      "U1",
      "create_bill_from_deposit",
      { bankId: ids[0], items: [], taxType: "TAXABLE" },
      targets,
    ),
    /선택/,
  );
});
test("캡처는 가림 확인 전에 다운로드·모델 호출이 없고, 추출 이후에도 다시 가져오기 확인을 거친다", async () => {
  const events: string[] = [], messages: any[] = [];
  const chat = {
    postMessage: async (p: any) => {
      messages.push(p);
      return { ok: true, ts: String(messages.length) + ".1" };
    },
    update: async () => ({ ok: true }),
    postEphemeral: async () => ({ ok: true }),
  };
  const source = {
    ...file,
    mimetype: "image/png",
    size: png.length,
    url_private: file.url_private.replace("file.csv", "file.png"),
  };
  const extract = {
    openingBalance: 0,
    uncertain: false,
    rows: [{
      date: "2099-01-01",
      time: null,
      direction: "in",
      amount: 73,
      balance: 73,
      party: "가상",
      memo: null,
    }],
  };
  const options: Parameters<typeof createBankFiles>[0] = {
    chat,
    team: "T1",
    token: "fixture",
    linked: async () => true,
    vision: true,
    fetch: async () => {
      events.push("원본");
      return new Response(new Uint8Array(png));
    },
    call: async (_req, _route, primaryOnly) => {
      assert.equal(primaryOnly, true);
      events.push("비전");
      return {
        route: "primary",
        reply: { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(extract) } as never] },
      };
    },
    api: async (path, _m, payload) => {
      events.push(path);
      if (path.endsWith("preview")) {
        const body = payload as any;
        assert.deepEqual(body.capture, extract);
        assert.deepEqual(body.expectedPeriod, { from: "2099-01-01", to: "2099-01-01" });
        assert.equal(body.content, undefined);
        assert.equal(body.source.kind, "image");
        return Response.json({
          period: ["2099-01-01", "2099-01-01"],
          count: 1,
          counts: { new: 1, conflict: 0, duplicate: 0 },
          incoming: 73,
          issues: [],
          sheetExcluded: 0,
          review: true,
          capture: true,
          rows: [],
          ticket: "불투명확인표",
        });
      }
      return Response.json({ success: true, status: "pending" });
    },
  };
  await assert.rejects(createBankFiles({ ...options, vision: false }).receive("U1", "D1", source));
  const intake = createBankFiles(options);
  const click = (n: number, index = 0) =>
    intake.interact({
      ack: async () => {},
      body: {
        type: "block_actions",
        team: { id: "T1" },
        channel: { id: "D1" },
        message: { ts: n + ".1" },
        user: { id: "U1" },
        state: { values: { bank_file_dates: { bank_file_from: { selected_date: "2099-01-01" },
          bank_file_to: { selected_date: "2099-01-01" } } } },
        actions: [messages[n - 1].blocks[1].elements[index]],
      },
    });
  await intake.receive("U1", "D1", source);
  await click(1, 1);
  assert.deepEqual(events, []);
  await intake.receive("U1", "D1", source);
  assert.equal(messages[1].blocks[1].elements[0].text.text, "가림 확인·추출");
  await click(2);
  assert.deepEqual(events, ["원본", "비전", "bank/imports/preview"]);
  assert.equal(messages[2].blocks[1].elements[0].text.text, "대표 검수 요청");
  await click(3);
  assert.equal(events.at(-1), "bank/imports/confirm");
});

test("미수 조회는 확인할 자료가 없을 때 미상을 유지하고 입금 조회는 자료 없음과 0건을 구분한다", async () => {
  let hasStatement = false;
  const exec = createToolExecutor(
    "U1",
    async (url) =>
      Response.json(
        String(url).includes("receivables")
          ? {
            month: "2099-01",
            total: null,
            startOn: null,
            lastTradedOn: null,
            clients: [],
            hasMore: false,
            unknown: 0,
          }
          : { count: 0, total: 0, hasMore: false, hasStatement, lastTradedOn: null, items: [] },
      ),
    { baseUrl: "https://erp.invalid", token: "fixture" },
  );
  const read = (name: string) => exec({ id: "1", name, input: {} });
  assert.equal(JSON.parse(String((await read("find_receivables")).content)).total, null);
  assert.match(String((await read("find_deposits")).content), /자료가 없습니다/);
  hasStatement = true;
  assert.match(String((await read("find_deposits")).content), /일치하는 입금 0건/);
});

test("입금 채널 밖 파일 멘션은 첨부를 수집하지 않고 기존 역할의 텍스트 요청으로 처리한다", () => {
  const mentioned = { ...event, channel: "CINVOICE", channel_type: "channel", subtype: "file_share",
    text: "<@SELF> 받은 견적서로 청구해줘" };
  for (const type of ["message", "app_mention"]) {
    const result = classifyEvent({ ...mentioned, type }, "SELF", new Set(), config);
    assert.equal(result.kind, "answer");
    if (result.kind === "answer") {
      assert.equal(result.role, "invoices");
      assert.equal(result.text, mentioned.text);
      assert.ok(!("files" in result));
    }
  }
  assert.equal(classifyEvent({ ...mentioned, text: "견적서입니다" }, "SELF", new Set(), config).kind, "ignore");
  assert.equal(classifyEvent({ ...mentioned, subtype: "message_changed" }, "SELF", new Set(), config).kind, "ignore");
});

test("입금 채널 조회 실패는 요청자 DM에서 권한 누락과 채널 확인 실패를 구분해 안내한다", async () => {
  const posts: { channel: string; text: string }[] = [];
  let failure: unknown = { data: { error: "missing_scope" } };
  const web = { chat: { async postMessage(p: typeof posts[number]) { posts.push(p); return { ok: true }; } } };
  const handle = createEventHandler(web as never, "SELF", new Set(), () => assert.fail(), config, {
    team: "T1", dm: async () => "D1", linked: async () => true,
    privateChannel: async () => { throw failure; }, file: () => assert.fail("채널 확인 전 파일 수신"),
  });
  const send = (ts: string) => handle({ event: { ...event, ts }, body: { team_id: "T1", event_id: ts }, ack: async () => {} });
  await send("1");
  failure = Error("private fixture");
  await send("2");
  assert.deepEqual(posts.map(p => p.channel), ["D1", "D1"]);
  assert.match(posts[0].text, /groups:read.*재설치/);
  assert.match(posts[1].text, /비공개 여부.*초대/);
  assert.doesNotMatch(posts[1].text, /private fixture/);
  assert.throws(() => bankFile({ id: file.id, file_access: "check_file_info" }), /검사 중/);
});

test("공개 링크·다른 공유 채널이 있는 원본과 가림 확인 대기 중 공개된 캡처는 다운로드하지 않는다", async () => {
  for (const patch of [{ is_public: true }, { public_url_shared: true }, { shares: { public: { CPUBLIC: [] } } },
    { shares: { private: { GOTHER: [] } } }, { channels: ["CPUBLIC"] }, { groups: ["GOTHER"] }, { ims: ["DOTHER"] }]) {
    assert.throws(() => bankFile({ ...file, ...patch }), /공개 링크.*삭제/);
  }
  assert.equal(bankFile({ ...file, groups: [depositsChannel] }).kind, "csv");
  const source = { ...file, size: png.length, mimetype: "image/png", url_private: file.url_private.replace("csv", "png") };
  const posted: any[] = [], updated: any[] = [];
  let shared = false;
  const intake = createBankFiles({
    chat: { postMessage: async p => { posted.push(p); return { ok: true, ts: "1.1" }; },
      update: async p => { updated.push(p); return { ok: true }; }, postEphemeral: () => assert.fail() },
    team: "T1", token: "fixture", linked: async () => true, vision: true,
    fileInfo: async () => ({ ...source, is_public: shared }), fetch: () => assert.fail("공개 파일 다운로드"),
    call: () => assert.fail("공개 파일 비전 호출"), api: () => assert.fail(),
  });
  await intake.receive("U1", "D1", source);
  shared = true;
  await intake.interact({ ack: async () => {}, body: { type: "block_actions", team: { id: "T1" },
    user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.1" }, actions: [posted[0].blocks[1].elements[0]] } });
  assert.match(updated[0].text, /공개 링크/);
  await assert.rejects(intake.receive("U1", "D1", source), /공개 링크/);
});

test("검수 요청은 ERP 검수 번호로 대표에게 DM을 보내고 송달 실패 후 같은 요청으로 재시도한다", async () => {
  const notices: string[][] = [], tickets: unknown[] = [], posted: any[] = [], updated: any[] = [];
  const reviewId = randomUUID();
  const intake = createBankFiles({
    chat: { postMessage: async p => { posted.push(p); return { ok: true, ts: "1.1" }; },
      update: async p => { updated.push(p); return { ok: true }; }, postEphemeral: () => assert.fail() },
    team: "T1", token: "fixture", linked: async () => true, vision: false, call: () => assert.fail(),
    fetch: async () => new Response("12345678"),
    api: async (path, _method, body) => {
      if (path.endsWith("preview")) return Response.json({ period: [], count: 1, counts: { new: 1, duplicate: 0, conflict: 0 },
        incoming: 17, issues: [], sheetExcluded: 0, review: true, capture: false, rows: [], ticket: "검수확인표" });
      tickets.push(body);
      return Response.json({ success: true, status: "pending", reviewOwner: "UOWNER", id: reviewId });
    },
    notifyOwner: async (owner, id) => {
      notices.push([owner, id]);
      if (notices.length === 1) throw Error("가상 송달 실패");
    },
  });
  await intake.receive("U1", "D1", file);
  const click = (action: any) => intake.interact({ ack: async () => {}, body: {
    type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.1" }, actions: [action],
  } });
  await click(posted[0].blocks[1].elements[0]);
  assert.match(updated[0].blocks[0].text.text, /등록됐습니다.*DM/);
  const retry = updated[0].blocks[1].elements[0];
  await Promise.all([click(retry), click(retry)]);
  assert.deepEqual(notices, [["UOWNER", reviewId], ["UOWNER", reviewId]]);
  assert.deepEqual(tickets, Array(2).fill({ slackUserId: "U1", ticket: "검수확인표" }));
  assert.match(updated.at(-1).text, /대표에게 DM을 보냈습니다/);
});

test("입금 DM 만료·재시작 뒤 일반 프롬프트와 프록시에는 입금 답변·후속 선택·스레드가 들어가지 않는다", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  type Message = { ts: string; text: string; user: string; thread_ts?: string; blocks?: { block_id?: string }[] };
  const history: Message[] = [{ ts: "1.0", text: "일반 프로젝트 일정", user: "U1" }];
  let seq = 1, financeCalls = 0;
  const fallbackInputs: string[] = [];
  const nextTs = () => String(++seq) + ".0";
  const web = {
    users: { info: async () => ({ user: { name: "직원" } }) },
    conversations: { history: async () => ({ messages: history.slice().reverse() }),
      replies: async ({ ts }: { ts: string }) => ({ messages: history.filter(m => m.ts === ts || m.thread_ts === ts) }) },
    chat: { postMessage: async (p: Message) => {
      const ts = nextTs(); history.push({ ...p, user: "SELF", ts }); return { ok: true, ts };
    }, update: async (p: Message) => { Object.assign(history.find(m => m.ts === p.ts)!, p); return { ok: true }; } },
  };
  const makeHandler = () => createEventHandler(web as never, "SELF", new Set(), async (context, q, role) => {
    if (role === "deposits") {
      financeCalls++;
      return "가상후보별칭 36,789원";
    }
    assert.equal(role, "ceo");
    return answerQuestion(context, q, async request => {
      fallbackInputs.push(JSON.stringify(request.messages));
      return { route: "fallback", reply: { stop_reason: "end_turn", content: [{ type: "text", text: "일반 업무 답", citations: null }] } };
    }, async tool => ({ type: "tool_result", tool_use_id: tool.id, content: "[]" }), role);
  }, config, { team: "T1", dm: async () => "D1", linked: async () => true, privateChannel: async () => true, file: () => assert.fail() });
  let handle = makeHandler();
  async function send(text: string, thread_ts?: string) {
    const ts = nextTs();
    history.push({ ts, thread_ts, text, user: "U1" });
    await handle({ event: { ts, thread_ts, text, type: "message", channel: "D1", channel_type: "im", user: "U1" },
      ack: async () => {}, body: { event_id: ts, team_id: "T1" } });
    return ts;
  }
  await send("오늘 입금 누구?");
  const marked = history.at(-1)!;
  assert.match(marked.blocks?.[0].block_id ?? "", /^finance_reply:/);
  await send("둘째 가상업체로 해줘");
  assert.equal(financeCalls, 2);
  now += 600001;
  await send("내일 일정");
  handle = makeHandler();
  await send("이 업체 가상담당자에게 해줘", marked.ts);
  assert.equal(financeCalls, 3);
  now += 600001;
  await send("다음 주 일정");
  assert.equal(fallbackInputs.length, 2);
  for (const request of fallbackInputs) {
    assert.match(request, /일반 프로젝트 일정/);
    assert.doesNotMatch(request, /입금 누구|가상후보별칭|36,789|가상업체|가상담당자/);
  }
});

test("공개 세금계산서 채널의 들어온 돈·입금된 금액·받은 돈·입급 표현은 모두 DM에서 처리한다", async () => {
  const posts: { channel: string; text: string }[] = [];
  const web = { chat: { postMessage: async (p: typeof posts[number]) => { posts.push(p); return { ts: "1.2" }; },
    update: async (p: typeof posts[number]) => { posts.push(p); return { ok: true }; } },
    users: { info: async () => ({ user: { name: "가상 직원" } }) } };
  const handle = createEventHandler(web as never, "SELF", new Set(), async (_h, _q, role) => {
    assert.equal(role, "deposits"); return "가상후보 36,000원";
  }, config, { team: "T1", dm: async () => "D1", linked: async () => true, privateChannel: async () => true, file: () => assert.fail() });
  for (const [i, text] of ["들어온 36000원", "오늘 입금된 금액", "받은 돈", "어제 받은 36,000원", "오늘 입급 확인"].entries()) {
    await handle({ event: { type: "message", channel_type: "channel", channel: "CINVOICE", ts: i + ".1",
      user: "U1", text: "<@SELF> " + text }, ack: async () => {}, body: { event_id: String(i), team_id: "T1" } });
  }
  assert.equal(posts.filter(p => p.channel === "D1" && p.text.startsWith("가상후보")).length, 5);
  const publicPosts = posts.filter(p => p.channel === "CINVOICE");
  assert.equal(publicPosts.length, 5);
  assert.ok(publicPosts.every(p => p.text === "입금 확인을 요청자 DM으로 보냈습니다."));
  assert.equal(financialQuestion("받은 견적서로 청구해줘"), false);
  assert.equal(financialQuestion("들어온 견적서를 찾아줘"), false);
  assert.equal(financialQuestion("오늘 받은 3만 6천 원으로 계산서 발행"), true);
});

test("대표 검수 DM은 현재 연결된 허용 대표의 개인 채널에만 검수 목록을 안내한다", async () => {
  const id = randomUUID(), opened: string[] = [], notices: any[] = [];
  let role: string | null = "member", channel = "COTHER";
  const web = { conversations: { open: async ({ users }: { users: string }) => {
    opened.push(users); return { channel: { id: channel } };
  } }, chat: { postMessage: async (notice: unknown) => { notices.push(notice); return { ok: true }; } } };
  const notify = (user: string) => notifyBankReviewer(web as never, new Set(["UOWNER"]),
    async () => role ? { role } : null, user, id);
  await assert.rejects(notify("UOTHER"), /대표 연결/);
  await assert.rejects(notify("UOWNER"), /대표 연결/);
  role = null;
  await assert.rejects(notify("UOWNER"), /대표 연결/);
  assert.deepEqual(opened, []);
  role = "owner";
  await assert.rejects(notify("UOWNER"), /DM/);
  assert.equal(notices.length, 0);
  channel = "DOWNER";
  await notify("UOWNER");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].channel, "DOWNER");
  assert.equal(notices[0].client_msg_id, id);
  assert.match(notices[0].text, /검수 대기 목록/);
  assert.match(notices[0].blocks[0].block_id, /^finance_reply:/);
});
