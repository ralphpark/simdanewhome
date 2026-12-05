import assert from "node:assert/strict";
import test from "node:test";
import type { DeliveryNotice } from "../erp/slack-billing";
import { type ApprovalEvent, createApprovalBot } from "./approvals";
import { ErpApiError } from "./erp-api";

const id = "00000000-0000-4000-8000-000000000001", user = "U12345678", team = "T100", channel = "D100";
const summary = {
  clientName: "정원",
  recipient: "fixture@example.invalid",
  itemName: "화분 관리",
  supplyMonth: "2026-11-01",
  writtenOn: "2026-11-30",
  taxType: "TAXABLE" as const,
  supplyAmount: 10005,
  taxAmount: 1001,
  totalAmount: 11006,
};
function fixture(self = false) {
  const n: DeliveryNotice = {
    id,
    version: 1,
    pending: true,
    state: "승인 대기",
    billNo: "ERP-1",
    self,
    summary,
    requester: self ? "대표" : "직원",
    owner: "대표",
    user,
    receiptUser: user,
    location: null,
    key: "pending/requested/1",
    rendered: null,
    receiptNeeded: false,
    decidedAt: null,
    via: "슬랙",
    issueStatus: "승인 요청",
  };
  const events: string[] = [],
    views: any[] = [],
    edits: any[] = [],
    posts: any[] = [],
    replies: string[] = [],
    acks: any[] = [];
  let failure = false, updateFailure = false, decisions = 0;
  const api: Parameters<typeof createApprovalBot>[2] = {
    async queue() {
      return { ids: [id], after: null };
    },
    async notice() {
      return structuredClone(n);
    },
    async record(_id, mark) {
      events.push(mark.action);
      if (mark.action === "bind") {
        n.location = { channel: mark.channel, team: mark.team, ts: mark.ts, user: mark.user };
      }
      if (mark.action === "render") n.rendered = mark.key;
      if (mark.action === "receipt") n.receiptNeeded = false;
    },
    async inspect(_id, c) {
      events.push("inspect");
      if (c.slackUserId !== user || c.team !== team || c.channel !== channel || c.ts !== n.location?.ts) {
        throw new ErpApiError(403, "지정된 대표만 처리할 수 있습니다.");
      }
      if (!n.pending || c.expectedVersion !== n.version) {
        throw new ErpApiError(409, "결재 상태나 내용이 변경되었습니다.");
      }
      return n.quote ? {self:n.self,quote:n.quote} : n.withdrawal ? {self:n.self, withdrawal:n.withdrawal} : { self: n.self, summary };
    },
    async decide(a, decision, c, reason) {
      await this.inspect(a, c);
      if ((self || decision === "reject") && !reason?.trim()) throw new ErpApiError(400, "사유를 입력해 주세요.");
      decisions++;
      n.pending = false;
      n.state = decision === "approve" ? "승인" : "반려";
      n.key = decision;
      n.receiptNeeded = decision === "approve";
      n.issueStatus = decision === "approve" ? "발행 대기" : "초안";
      n.decidedAt = "2026-11-30T01:00:00Z";
    },
  };
  const web: Parameters<typeof createApprovalBot>[0] = {
    conversations: {
      async open({ users }) {
        assert.equal(users, user);
        return { ok: true, channel: { id: channel } };
      },
    },
    chat: {
      async postMessage(p) {
        events.push("post");
        posts.push(p);
        if (failure && p.text === "청구 승인 확인") {
          failure = false;
          throw Error("모의 송달 실패");
        }
        return { ok: true, ts: posts.length + ".001" };
      },
      async update(p) {
        events.push("update");
        if (updateFailure) {
          updateFailure = false;
          throw Error("모의 원 DM 수정 실패");
        }
        edits.push(p);
        return { ok: true };
      },
      async postEphemeral(p) {
        replies.push(p.text!);
        return { ok: true };
      },
    },
    views: {
      async open(p) {
        events.push("open");
        views.push(p.view);
        return { ok: true, view: { id: "V1" } } as never;
      },
      async update(p) {
        events.push("viewUpdate");
        views.push(p.view);
        return { ok: true };
      },
    },
  };
  const start = () => createApprovalBot(web, team, api);
  let bot = start();
  const ack = async (p?: object) => {
    events.push("ack");
    acks.push(p);
  };
  const click = (decision = "approve", patch: Partial<ApprovalEvent["body"]> = {}) =>
    bot.interact({
      ack,
      body: {
        type: "block_actions",
        team: { id: team },
        user: { id: user },
        message: { ts: "1.001" },
        channel: { id: channel },
        actions: [{ action_id: "erp_bill_" + decision, value: JSON.stringify({ id, version: 1, self }) }],
        trigger_id: "터미널-트리거",
        ...patch,
      },
    });
  const submit = (reason: string, who = user, workspace = team) =>
    bot.interact({
      ack,
      body: {
        type: "view_submission",
        team: { id: workspace },
        user: { id: who },
        view: {
          id: "V1",
          team_id: workspace,
          callback_id: "erp_bill_reason",
          private_metadata: views.find((v) => v.private_metadata)!.private_metadata,
          state: { values: { reason: { text: { value: reason } } } },
        },
      },
    });
  return {
    poll: () => bot.poll(),
    restart() {
      bot = start();
    },
    n,
    click,
    submit,
    events,
    views,
    edits,
    posts,
    replies,
    acks,
    decisions: () => decisions,
    failUpdate() {
      updateFailure = true;
    },
    failReceipt() {
      failure = true;
    },
  };
}
test("최초 DM은 버튼 없이 보내고 원 DM을 기록한 뒤 승인·반려 버튼과 ERP 링크를 붙인다", async () => {
  const f = fixture();
  await f.poll();
  assert.deepEqual(f.events, ["post", "bind", "update", "render"]);
  assert.deepEqual(f.posts[0].blocks, []);
  assert.deepEqual(f.edits[0].blocks.at(-1).elements.map((e: any) => e.text.text), ["승인", "반려"]);
  assert.match(JSON.stringify(f.edits[0].blocks), /승인하면 즉시 발행을 시도합니다/);
  f.restart();
  await f.poll();
  assert.equal(f.posts.length, 1);
  assert.equal(f.edits.length, 1);
});
test("내용 변경 뒤 클릭은 409를 반영하고 원 DM을 내용 변경됨으로 갱신해 결정 버튼을 제거한다", async () => {
  const f = fixture();
  await f.poll();
  Object.assign(f.n, { state: "내용 변경됨", key: "closed/draft/2", pending: false, issueStatus: "초안" });
  await f.click();
  assert.match(f.replies[0], /변경/);
  assert.match(f.edits.at(-1).text, /내용 변경됨/);
  assert.equal(f.edits.at(-1).blocks.some((b: any) => b.type === "actions"), false);
  assert.equal(f.decisions(), 0);
});
for (const [self, decision] of [[true, "approve"], [false, "reject"]] as const) {
  test(
    (self ? "자기승인" : "반려") + "은 확인 중 모달을 먼저 열고 제출에서 사유·발신자·팀·결재를 다시 검사한다",
    async () => {
      const f = fixture(self);
      await f.poll();
      f.events.length = 0;
      await f.click(decision);
      assert.deepEqual(f.events, ["ack", "open", "inspect", "viewUpdate"]);
      assert.equal(f.views[0].submit, undefined);
      assert.equal(f.views[1].submit.text, self ? "내용 확인 후 자기승인" : "반려");
      assert.match(f.views[1].blocks[0].text.text, /11,006원/);
      await f.submit("   ");
      assert.deepEqual(f.acks.at(-1), { response_action: "errors", errors: { reason: "사유를 입력해 주세요." } });
      await f.submit("확인", "U88888888");
      await f.submit("확인", user, "T200");
      assert.equal(f.decisions(), 0);
      await f.submit("수신처와 금액 확인");
      await f.submit("수신처와 금액 확인");
      assert.equal(f.decisions(), 1);
      assert.equal(f.posts.filter((p) => p.text === "청구 승인 확인").length, self ? 1 : 0);
    },
  );
}
test("모달이 열린 뒤 내용이 바뀌면 제출에서 결정하지 않고 원 DM과 모달을 갱신한다", async () => {
  const f = fixture(true);
  await f.poll();
  await f.click();
  Object.assign(f.n, { state: "내용 변경됨", key: "closed/draft/2", pending: false });
  await f.submit("원래 내용 확인");
  assert.equal(f.decisions(), 0);
  assert.match(f.edits.at(-1).text, /내용 변경됨/);
  assert.equal(f.views.at(-1).submit, undefined);
});
test("다른 DM·사용자·워크스페이스 클릭은 결정하지 않으며 클릭 위치에 원장 정보를 쓰지 않는다", async () => {
  const f = fixture();
  await f.poll();
  await f.click("approve", { channel: { id: "D999" } });
  await f.click("approve", { user: { id: "U88888888" } });
  await f.click("approve", { team: { id: "T200" } });
  assert.equal(f.decisions(), 0);
  assert.equal(f.edits.length, 1);
  assert.equal(f.replies.length, 3);
});
test("확인 DM 송달 실패는 결정을 보존하고 재시작 뒤 재송달하며 세 금액·실제 상태·승인자를 표시한다", async () => {
  const f = fixture();
  await f.poll();
  f.failReceipt();
  Object.assign(f.n, {
    pending: false,
    state: "승인",
    key: "approved/approved/1",
    receiptNeeded: true,
    via: "웹",
    issueStatus: "발행 대기",
    decidedAt: "2026-11-30T01:00:00Z",
  });
  await f.poll();
  assert.equal(f.n.receiptNeeded, true);
  f.restart();
  await f.poll();
  await f.poll();
  assert.equal(f.n.receiptNeeded, false);
  const receipt = f.posts.at(-1).blocks[0].text.text;
  for (const s of ["대표", "한국시간", "웹", "10,005원", "1,001원", "11,006원", "발행 대기"]) {
    assert.ok(receipt.includes(s));
  }
  assert.equal(f.decisions(), 0);
});

test("원 DM 수정이 실패해도 확인 DM은 송달하고 다음 조회에서 원 DM만 복구한다", async () => {
  const f = fixture();
  await f.poll();
  f.failUpdate();
  Object.assign(f.n, {
    pending: false,
    state: "승인",
    key: "approved/approved/1",
    receiptNeeded: true,
    decidedAt: "2026-11-30T01:00:00Z",
    issueStatus: "발행 대기",
  });
  await f.poll();
  assert.equal(f.n.receiptNeeded, false);
  assert.notEqual(f.n.rendered, f.n.key);
  f.restart();
  await f.poll();
  assert.equal(f.n.rendered, f.n.key);
  assert.equal(f.posts.filter((p) => p.text === "청구 승인 확인").length, 1);
});

test("꺼내기 결재 DM과 자기승인 모달은 같은 6자·금액·별칭과 수동 실행 안내를 표시한다",async()=>{
  const f=fixture(true);
  Object.assign(f.n,{summary:null,withdrawal:{version:1,amount:13000,merchant:"simda.me",environment:"live",
    assignedTo:id,accountAlias:"주거래",printContent:"심다AB12",reason:"법인 통장 이동"}});
  await f.poll();
  const dm=JSON.stringify(f.edits.at(-1).blocks);
  for(const value of ["심다AB12","13,000원","국민은행 주거래","페이플 관리자","/erp/payple/","erp_bill_approve","erp_bill_reject"])
    assert.ok(dm.includes(value),value);
  assert.doesNotMatch(dm,/발행|계산서 수신처/);
  await f.click();
  const modal=JSON.stringify(f.views.at(-1));assert.match(modal,/심다AB12/);assert.match(modal,/자기승인/);
  assert.doesNotMatch(modal,/계산서 수신처/);
});

test("견적 발송은 지정 DM의 기존 결재 버튼·자기승인 사유를 사용하고 고객 링크는 게시하지 않는다",async()=>{
  const f=fixture(true);f.n.summary=null;f.n.quote="Q-2026-000019 · 2판 · 월 합계 330000원 · 수동 전달";
  await f.poll();const blocks=JSON.stringify(f.edits.at(-1));
  assert.match(blocks,/quote-approvals/);assert.match(blocks,/월 합계 330000원/);assert.match(blocks,/erp_bill_approve/);
  assert.doesNotMatch(blocks,/sign#|즉시 발행/);
  await f.click();assert.match(JSON.stringify(f.views.at(-1)),/수동 전달/);
  await f.submit("거래처와 월 금액을 확인함");assert.equal(f.decisions(),1);
});

test("방문 보고서 DM은 ERP 결재 상세 링크만 제공한다", async () => {
  const f = fixture(true);
  f.n.report = true;
  f.n.summary = null;
  await f.poll();
  const message = JSON.stringify(f.edits.at(-1));
  assert.match(message, /report-approvals\//);
  assert.doesNotMatch(message, /action_id|erp_bill_|example\.invalid|11006/);
  assert.equal(f.views.length, 0);
});
