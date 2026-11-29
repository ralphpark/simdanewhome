import assert from "node:assert/strict";
import test from "node:test";
import { createConfirmations } from "./confirmations";
import { createBotWriteApi, prepareWrite } from "./erp-tools";

const user = "U12345678", id = "00000000-0000-4000-8000-000000000001";
const target = { channel: "C1", thread_ts: "1.01" };
const targets = new Map([["site/" + id, "정원 / 본관"]]);
const tool = { name: "note_site", input: { id, note: "후문으로 방문" } };
function fixture(linked = true, fail = false) {
  let time = 0, button = "", acks = 0;
  const messages: string[] = [], edits: string[] = [], privateReplies: string[] = [];
  const requests: { method: string | undefined; path: string; body: unknown }[] = [];
  const api = createBotWriteApi(async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    requests.push({ method: init?.method, path, body: init?.body && JSON.parse(String(init.body)) });
    if (init?.method === "GET") return linked ? Response.json({ name: "김담당", role: "member" }) : new Response(null, { status: 404 });
    return fail ? Response.json({ message: "입력 오류", fields: { note: "계좌번호는 적지 않습니다." } }, { status: 400 }) : Response.json({ success: true });
  }, { baseUrl: "https://erp.example", token: "fixture" });
  const chat: Parameters<typeof createConfirmations>[0] = {
    async postMessage(args) {
      assert.equal(args.thread_ts, target.thread_ts);
      const blocks = args.blocks as any[];
      messages.push(blocks[0].text.text);
      button = blocks.at(-1).elements[0].value;
      assert.deepEqual(blocks.at(-1).elements.map((b: any) => b.text.text), ["등록", "취소"]);
      return { ok: true, ts: "2.03" };
    },
    async update(args) {
      assert.deepEqual([args.channel, args.ts, args.blocks], [target.channel, "2.03", []]);
      edits.push(String(args.text)); return { ok: true };
    },
    async postEphemeral(args) { privateReplies.push(args.user); return { ok: true }; },
  };
  const app = () => createConfirmations(chat, api, () => time);
  let running = app();
  const propose = (input = tool) => running.propose(user, target, input, targets);
  const click = (action = "erp_register", who = user) => running.interact({
    ack: async () => { acks++; }, body: { type: "block_actions", user: { id: who }, channel: { id: target.channel },
      message: { ts: "2.03" }, actions: [{ action_id: action, value: button }] },
  });
  return { propose, click, requests, messages, edits, privateReplies, acks: () => acks,
    expire() { time += 600000; }, restart() { running = app(); } };
}

test("제안은 GET만 호출하고 다른 사람은 거부하며 두 등록 클릭은 ERP에 한 번만 쓴다", async () => {
  const f = fixture();
  await f.propose();
  assert.deepEqual(f.requests.map(r => r.path), ["/api/erp/bot/staff/by-slack/" + user]);
  assert.match(f.messages[0], /김담당[\s\S]*현장 메모[\s\S]*정원 \/ 본관[\s\S]*후문으로 방문/);
  await f.click("erp_cancel", "U99999999");
  assert.deepEqual(f.privateReplies, ["U99999999"]);
  assert.equal(f.edits.length, 0);
  await Promise.all([f.click(), f.click()]);
  assert.equal(f.acks(), 3);
  assert.deepEqual(f.requests.slice(1), [{ method: "POST", path: "/api/erp/bot/activity/note", body: { id, entity: "site", note: "후문으로 방문", slackUserId: user } }]);
  assert.deepEqual(f.edits, ["저장됨", "저장됨"]);
});

test("취소·10분 만료·재시작 후 등록은 쓰지 않고 원래 메시지의 버튼을 없앤다", async () => {
  for (const state of ["cancel", "expire", "restart"]) {
    const f = fixture();
    await f.propose();
    if (state === "expire") f.expire();
    if (state === "restart") f.restart();
    await f.click(state === "cancel" ? "erp_cancel" : "erp_register");
    await f.click();
    assert.ok(f.edits.every(text => state === "cancel" ? text === "취소됨" : text.includes("만료")));
    assert.equal(f.requests.length, 1);
  }
});

test("미연결·계좌번호는 확인 버튼을 올리지 않고 저장 오류는 원문 요약으로 표시한다", async () => {
  const unlinked = fixture(false);
  assert.match(await unlinked.propose(), /ERP 직원 연결.*설정 › 직원/);
  assert.equal(unlinked.messages.length, 0);
  const failed = fixture(true, true);
  assert.match(await failed.propose({ ...tool, input: { id, note: "계좌 123456789012" } }), /계좌번호/);
  assert.equal(failed.messages.length, 0);
  await failed.propose();
  await failed.click();
  assert.match(failed.edits[0], /HTTP 400.*계좌번호/);
});

test("등록 제안에는 조회한 대상과 웹 검사를 거친 필드만 포함한다", () => {
  assert.throws(() => prepareWrite("archive_client", { id }, targets), /거래처를 먼저 조회/);
  assert.throws(() => prepareWrite("update_site", { id, data: { clientId: id } }, targets));
  assert.throws(() => prepareWrite("archive_site", { id, slackUserId: user }, targets));
  const names = new Map([["client/" + id, "정원"]]);
  const site = prepareWrite("create_site", { data: { clientId: id, name: " 본관 " } }, names);
  assert.equal(site.path, "sites");
  assert.equal(site.body.name, "본관");
  assert.match(site.summary, /정원/);
  assert.equal(prepareWrite("archive_client", { id }, names).path, "clients/" + id + "/archive");
  assert.equal(prepareWrite("update_client", { id, data: { monthlyFee: 0 } }, names).method, "PATCH");
});
