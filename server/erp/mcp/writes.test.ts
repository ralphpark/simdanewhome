import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { clientInput } from "../../../shared/erp-validation";
import { snapshot, snapshotMatches } from "../billing-domain";
import {
  erpActivity, erpOpportunities, erpTasks,erpQuotes,erpQuoteRevisions,
  erpApprovals,
  erpBillIssueAttempts,
  erpBills,
  erpChannels,
  erpClients,
  erpSites,
  erpStaff,
} from "../../../shared/erp-schema";
import { confirmationWarning, type WriteTool } from "../../../shared/erp-mcp-confirm";
import { prepareInvoiceInput } from "../../slack/invoice-draft";
import { DrizzleErpStore } from "../store";
import { BillingService } from "../billing-service";
import { fixtureDatabase } from "../test-helpers/billing-fixture";
import { reviewConfirmation, writePreview } from "./confirm";
import { type Authority, visitScope, quoteScope, crmScope, readScope, requestScope, resource } from "./oauth";
import { prepareCommand, writeContracts } from "./write-input";

const secret = "test-only-confirmation-key", session = "employee-session", email = "invoice@example.invalid";
function setup(t: TestContext) {
  const staffId = randomUUID(),
    other = randomUUID(),
    clientId = randomUUID(),
    siteId = randomUUID(),
    channelId = randomUUID();
  const authority: Authority = {
    staffId,
    connectionId: randomUUID(),
    role: "member",
    scopes: [readScope, requestScope],
    expiresAt: 2e9,
    clientId: "fixture",
  };
  const state = { connected: true, crm: true };
  const memory = fixtureDatabase((stmt, params, tables) => {
    if (/SELECT g.id FROM erp_mcp_connections/.test(stmt)) {
      const scopes=params.includes(visitScope)?[requestScope,visitScope]:params.includes(quoteScope)?[requestScope,quoteScope]:params.includes(crmScope)?[requestScope,crmScope]:[requestScope];
      assert.deepEqual(params, [authority.connectionId, staffId, resource, ...scopes,...scopes]);
      if(scopes.includes(crmScope) && !state.crm) return [];
      assert.match(stmt, /g.revoked_at IS NULL.*g.expires_at>clock_timestamp\(\)/s);
      assert.match(stmt, /t.consumed_at IS NULL AND t.expires_at>clock_timestamp\(\)/);
      return state.connected ? [{ id: authority.connectionId }] : [];
    }
    if (/FROM erp_mcp_write_receipts/.test(stmt)) {
      return (tables.receipts ?? []).filter((r) => r.staff === params[0] && r.key === params[1]);
    }
    if (/INSERT INTO erp_mcp_write_receipts/.test(stmt)) {
      const [staff, key, tool, hash, resultId] = params;
      (tables.receipts ??= []).push({ staff, key, tool, hash, resultId });
    } else if (/INSERT INTO erp_activity/.test(stmt)) {
      tables.erp_activity.push({ staffId: params[0], via: "mcp", tool: params[1], count: 1 });
    } else assert.match(stmt, /statement_timeout|pg_advisory_xact_lock|SELECT id FROM erp_staff WHERE id=/i);
    return [];
  });
  memory.rows(erpStaff).push({ id: staffId, name: "직원", role: "member", active: true }, {
    id: other,
    name: "대표",
    role: "owner",
    active: true,
  });
  memory.rows(erpClients).push({
    id: clientId,
    name: "거래처",
    status: "진행중",
    legalName: "테스트상호",
    businessNumber: "5748802211",
    representative: "담당자",
    invoiceEmail: email,
  });
  memory.rows(erpSites).push({ id: siteId, clientId, name: "현장" });
  memory.rows(erpChannels).push({ id: channelId, site: "simda.kr" });
  t.mock.method(BillingService.prototype as any, "bolta", () => ({ environment: "test" }));
  const store = new DrizzleErpStore(memory.db);
  const draft = {
    clientId,
    siteId,
    requestKey: randomUUID(),
    supplyMonth: "2026-11-01",
    taxType: "TAXABLE",
    amountBasis: "inclusive",
    items: [{ name: "식물 관리", amount: 11000 }],
  };
  const note = { entity: "client", entityId: clientId, text: "통화 예정", requestKey: randomUUID() };
  async function preview(tool: WriteTool, args: unknown) {
    const result = await writePreview(store, authority, tool, args, secret);
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    const data = result.structuredContent;
    const url = new URL(String(data.confirmUrl));
    assert.equal(url.origin, "https://simda.kr");
    assert.match(url.pathname, /^\/erp\/confirm\/[\w-]{43}$/);
    assert.equal(url.search, "");
    const id = url.pathname.split("/").pop()!, token = url.hash.slice(1);
    const run = (csrf?: string, staff = staffId, sid = session) =>
      reviewConfirmation(store, secret, id, token, staff, sid, csrf);
    async function review() {
      const response = await run();
      assert.ok(response.detail && response.csrf);
      return { detail: response.detail, csrf: response.csrf };
    }
    return { id, token, run, review, data };
  }
  return { ...memory, authority, state, store, preview, note, draft, other, siteId, channelId };
}

test("세 미리보기는 쓰지 않고 직원이 확정한 초안과 승인 대기만 저장한다", async (t) => {
  const s = setup(t);
  const note = await s.preview("add_note", s.note);
  const draft = await s.preview("create_bill_draft", s.draft);
  assert.equal((draft.data.preview as any).warning, confirmationWarning);
  assert.equal((draft.data.preview as any).totalAmount, 11000);
  assert.ok(!JSON.stringify(draft.data).includes(email));
  const checked = await draft.review();
  assert.equal(checked.detail.summary?.recipient, "테스트상호 · " + email);
  assert.equal(checked.detail.site, "현장");
  assert.equal((await note.review()).detail.note, s.note.text);
  assert.deepEqual([s.rows(erpBills), s.rows(erpApprovals), s.rows(erpActivity)], [[], [], []]);
  await draft.run(checked.csrf);
  const [bill] = s.rows(erpBills);
  assert.equal(bill.status, "draft");
  assert.equal(bill.siteId, s.siteId);
  assert.deepEqual([bill.supplyAmount, bill.taxAmount, bill.totalAmount], [10000, 1000, 11000]);
  assert.equal(s.rows(erpApprovals).length, 0);
  const approval = await s.preview("request_bill_approval", {
    billId: bill.id,
    expectedVersion: 1,
    requestKey: randomUUID(),
  });
  const pending = await approval.review();
  assert.equal(pending.detail.approver, "대표");
  assert.equal(pending.detail.billNo, bill.billNo);
  assert.equal(pending.detail.summary?.totalAmount, 11000);
  assert.equal(s.rows(erpApprovals).length, 0);
  await approval.run(pending.csrf);
  assert.equal(s.rows(erpApprovals).length, 1);
  assert.equal(s.rows(erpApprovals)[0].assignedTo, s.other);
  assert.equal(s.rows(erpApprovals)[0].state, "pending");
  assert.deepEqual(s.rows(erpBillIssueAttempts), []);
  const audits = s.rows(erpActivity).filter((a) => a.via === "mcp");
  assert.deepEqual(audits.map((a) => a.tool), ["create_bill_draft", "request_bill_approval"]);
  assert.ok(audits.every((a) => a.count === 1 && !a.note && !a.ip));
});

test("거래처·현장·채널·청구 메모는 ERP 확정 뒤에만 기존 활동에 저장된다", async (t) => {
  const s = setup(t);
  const billId = randomUUID();
  s.rows(erpBills).push({ id: billId, title: "청구" });
  for (
    const [entity, entityId] of [["client", s.note.entityId], ["site", s.siteId], ["channel", s.channelId], [
      "bill",
      billId,
    ]]
  ) {
    const p = await s.preview("add_note", { ...s.note, entity, entityId, requestKey: randomUUID() });
    const { csrf } = await p.review();
    const isTarget = (r: any) => r.entity === entity && r.entityId === entityId && r.action === "note";
    assert.equal(s.rows(erpActivity).filter(isTarget).length, 0);
    await p.run(csrf);
    assert.equal(s.rows(erpActivity).filter(isTarget)[0].note, s.note.text);
  }
  assert.equal(s.rows(erpActivity).filter((a) => a.via === "mcp").length, 4);
});

test("동시 확정·재사용·같은 키의 다른 입력은 한 번만 저장하고 커밋 실패는 재시도할 수 있다", async (t) => {
  const s = setup(t);
  const p = await s.preview("add_note", s.note);
  const { csrf } = await p.review();
  s.failCommitWhen((rows) => !!rows.receipts?.length);
  await assert.rejects(p.run(csrf), /모의 커밋 실패/);
  assert.deepEqual(s.rows(erpActivity), []);
  const race = await Promise.all([p.run(csrf), p.run(csrf)]);
  assert.deepEqual(race, [{ saved: true }, { saved: true, already: true }]);
  assert.deepEqual(await p.run(csrf), { saved: true, already: true });
  assert.deepEqual(await p.run(), { saved: true, already: true });
  const changed = await s.preview("add_note", { ...s.note, text: "다른 내용" });
  await assert.rejects(changed.review(), /같은 요청 키/);
  assert.equal(s.rows(erpActivity).filter((a) => a.action === "note").length, 1);
});

test("확인표는 직원과 웹 세션에 묶이고 만료·변조·역할 변경·연결 해제를 거절한다", async (t) => {
  const s = setup(t);
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const p = await s.preview("add_note", s.note);
  assert.equal(p.data.expiresAt, new Date(now + 300000).toISOString());
  const { csrf } = await p.review();
  await assert.rejects(p.run(undefined, s.other), { status: 403 });
  await assert.rejects(p.run(csrf, s.authority.staffId, "다른 세션"), { status: 403 });
  await assert.rejects(
    reviewConfirmation(s.store, secret, p.id, p.token + "A", s.authority.staffId, session),
    { status: 409 },
  );
  await assert.rejects(reviewConfirmation(s.store, "invalid", p.id, p.token, s.authority.staffId, session), {
    status: 409,
  });
  s.state.connected = false;
  await assert.rejects(p.run(csrf), { status: 403 });
  s.state.connected = true;
  s.rows(erpStaff)[0].role = "owner";
  await assert.rejects(p.run(csrf), { status: 403 });
  s.rows(erpStaff)[0].role = "member";
  clock += 300000;
  await assert.rejects(p.run(), { status: 410 });
  await assert.rejects(p.run(csrf), { status: 410 });
  assert.deepEqual(s.rows(erpActivity), []);
});

test("미리보기 뒤 대상·수신처·청구 버전이 바뀌면 세 요청 모두 재검토해야 한다", async (t) => {
  const s = setup(t);
  const note = await s.preview("add_note", s.note), draft = await s.preview("create_bill_draft", s.draft);
  const n = await note.review(), d = await draft.review();
  s.rows(erpClients)[0].updatedAt = "변경됨";
  s.rows(erpClients)[0].invoiceEmail = "new@example.invalid";
  await assert.rejects(note.run(n.csrf), { status: 409 });
  await assert.rejects(draft.run(d.csrf), { status: 409 });
  assert.equal(s.rows(erpBills).length, 0);
  const fresh = await s.preview("create_bill_draft", s.draft);
  await fresh.run((await fresh.review()).csrf);
  const bill = s.rows(erpBills)[0];
  const p = await s.preview("request_bill_approval", {
    requestKey: randomUUID(),
    billId: bill.id,
    expectedVersion: 1,
  });
  const old = await p.review();
  s.rows(erpBills)[0].contentVersion++;
  await assert.rejects(p.run(old.csrf), { status: 409 });
  assert.deepEqual(s.rows(erpApprovals), []);
});

test("과세·면세·부가세 포함의 원 단위 계산과 불명확한 금액 질문은 슬랙과 같다", async (t) => {
  const s = setup(t);
  for (const taxType of ["TAXABLE", "TAX_FREE"]) {
    for (const amountBasis of ["supply", "inclusive"]) {
      const { siteId, requestKey, ...intent } = { ...s.draft, taxType, amountBasis };
      const fromSlack = prepareInvoiceInput(intent, "2026-11-30");
      const mcp = prepareCommand("create_bill_draft", { ...intent, siteId, requestKey });
      assert.ok("tool" in mcp && mcp.tool === "create_bill_draft");
      assert.deepEqual(mcp.input, { ...fromSlack.draft, requestKey, siteId });
      const result = await s.preview("create_bill_draft", { ...intent, requestKey });
      const invoice = (await result.review()).detail.summary!;
      assert.equal(invoice.totalAmount, taxType === "TAXABLE" && amountBasis === "supply" ? 12100 : 11000);
    }
  }
  const { siteId, requestKey, ...intent } = { ...s.draft, amountBasis: "compare" };
  const reply = await writePreview(
    s.store,
    s.authority,
    "create_bill_draft",
    { ...intent, requestKey },
    secret,
  );
  assert.equal(reply.structuredContent.confirmUrl, undefined);
  assert.throws(() => prepareInvoiceInput(intent, "2026-11-30"), {
    message: (reply.structuredContent.preview as any).clarification,
  });
  assert.throws(() => prepareCommand("create_bill_draft", { ...s.draft, requestApproval: true }));
  assert.throws(() => prepareCommand("create_bill_draft", { ...s.draft, items: [] }));
  assert.throws(() =>
    prepareCommand("create_bill_draft", { ...s.draft, items: Array(17).fill(s.draft.items[0]) })
  );
  assert.deepEqual(Object.keys(writeContracts), ["create_visit","create_quote_draft","add_note", "create_bill_draft", "request_bill_approval","create_opportunity","schedule_activity"]);
});

test("최대 16개 품목도 확인표가 전송 한도 안에 들고 ERP에서 원문을 확인할 수 있다", async (t) => {
  const s = setup(t);
  const items = Array.from({ length: 16 }, (_, i) => ({
    name: String.fromCharCode(0xac00 + i).repeat(200),
    amount: 11000,
  }));
  const p = await s.preview("create_bill_draft", { ...s.draft, items });
  assert.ok(Buffer.byteLength(JSON.stringify(p.data)) * 2 < 65536);
  assert.ok(p.token.length < 32000);
  const { detail } = await p.review();
  assert.deepEqual(detail.summary?.items?.map((i) => i.name), items.map((i) => i.name));
  assert.equal(detail.summary?.totalAmount, 176000);
  assert.equal(s.rows(erpBills).length, 0);
});

test("새 품목·메모는 정리 후 검사하고 기존 거래처·현장도 정리한 값만 직원에게 보여 준다", async (t) => {
  const s = setup(t);
  const raw = "식물관리\u202e원000,001 액가급공", clean = "식물관리원000,001 액가급공";
  const controls = /[\p{Cc}\p{Cf}]/u;
  const legacyName = "거\u2068래\u2069처";
  assert.equal(clientInput.parse({ name: legacyName }).name, "거래처");
  assert.equal(clientInput.safeParse({ name: "\u2069" }).success, false);
  s.rows(erpClients)[0].name = legacyName;
  s.rows(erpClients)[0].legalName = "테\ufeff스트상호";
  s.rows(erpSites)[0].name = "현\u200d장";
  const draft = await s.preview("create_bill_draft", { ...s.draft, items: [{ name: raw, amount: 11000 }] });
  const { detail, csrf } = await draft.review();
  assert.doesNotMatch(JSON.stringify(detail), controls);
  assert.deepEqual([detail.target, detail.site, detail.summary?.recipient], [
    "거래처",
    "현장",
    "테스트상호 · " + email,
  ]);
  assert.equal(detail.summary?.items?.[0].name, clean);
  await draft.run(csrf);
  assert.equal(s.rows(erpBills)[0].lineItems[0].name, clean);
  assert.equal(s.rows(erpBills)[0].title, clean);

  for (const text of ["계좌 110\u200b-123\u200b-456789", "\u2066\u202e\ufeff", "\r\n\t"]) {
    await assert.rejects(s.preview("add_note", { ...s.note, text }));
  }
  for (const name of ["\u200b", "계좌 １１０\u200c-123\u2067-456789"]) {
    await assert.rejects(s.preview("create_bill_draft", { ...s.draft, items: [{ name, amount: 11 }] }));
  }
  const memo = await s.preview("add_note", { ...s.note, text: "１층\r\n\u202a식물\u0000관\u202c리" });
  const checked = await memo.review();
  assert.equal(checked.detail.note, "1층\n식물관리");
  await memo.run(checked.csrf);
  assert.deepEqual(s.rows(erpActivity).filter((a) => a.action === "note").map((a) => a.note), [
    "1층\n식물관리",
  ]);
});

test("승인 대표·청구 상태와 버전·금액 오류가 서로 다른 고정 사유를 낸다", async (t) => {
  const s = setup(t);
  const draft = await s.preview("create_bill_draft", s.draft);
  await draft.run((await draft.review()).csrf);
  const bill = s.rows(erpBills)[0], input = { billId: bill.id, expectedVersion: 1, requestKey: randomUUID() };
  await assert.rejects(s.preview("request_bill_approval", { ...input, expectedVersion: 2 }), {
    reason: "version_changed",
  });
  s.rows(erpBills)[0].status = "requested";
  await assert.rejects(s.preview("request_bill_approval", input), { reason: "not_draft" });
  s.rows(erpStaff)[1].active = false;
  await assert.rejects(s.preview("request_bill_approval", input), { reason: "owner_missing" });
  await assert.rejects(
    s.preview("create_bill_draft", {
      ...s.draft,
      amountBasis: "supply",
      items: [{ name: "식물", amount: Number.MAX_SAFE_INTEGER }],
    }),
    { reason: "amount_out_of_range" },
  );
  assert.equal(s.rows(erpApprovals).length, 0);
});

test("ERP 확정 화면은 자유문자와 금액을 분리하고 버튼 바로 위에 경고를 표시한다", async (t) => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ConfirmationPanel } = await import("../../../client/src/erp/ClaudeConfirm");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true });
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, "React", previous)
      : Reflect.deleteProperty(globalThis, "React")
  );
  const render = (result: Parameters<typeof ConfirmationPanel>[0]["result"]) =>
    renderToStaticMarkup(
      React.createElement(ConfirmationPanel, { result, busy: false, error: "", commit: () => {} }),
    );
  const s = setup(t);
  const draft = await (await s.preview("create_bill_draft", s.draft)).review();
  for (
    const [tool, action] of [["add_note", "메모 저장"], ["create_bill_draft", "초안 저장"], [
      "request_bill_approval",
      "승인 요청 보내기",
    ]] as const
  ) {
    const detail = {
      ...draft.detail,
      tool,
      note: "메모",
      approver: "대표",
      title: "제목",
      duplicates: ["청구번호"],
      summary: { ...draft.detail.summary!, taxType: null },
    };
    const html = render({ detail, csrf: draft.csrf, expiresAt: "2026-11-30T03:00:00Z" });
    assert.match(html, /<dt>과세 구분<\/dt><dd>미정<\/dd>/);
    assert.match(html, /<li><bdi>식물 관리<\/bdi> · <span>공급가액 10,000원<\/span><\/li>/);
    for (
      const name of [
        detail.target,
        detail.site,
        detail.note,
        detail.title,
        detail.approver,
        detail.duplicates[0],
        detail.summary.recipient,
      ]
    ) {
      assert.ok(html.includes("<bdi>" + name + "</bdi>"));
    }
    assert.ok(
      html.includes(
        '<p class="bill-warning"><strong>이 요청은 Claude 대화에서 만들어졌습니다. 직접 요청하지 않았다면 확정하지 마세요.</strong></p><button type="button">' +
          action + "</button>",
      ),
    );
  }
  const already = render({ saved: true, already: true });
  assert.match(already, /<p role="status">이미 저장된 요청입니다\(최초 결과\)<\/p>/);
  assert.doesNotMatch(already, /<button/);
});

test("새 MCP 승인 스냅숏은 기존 품목·거래처의 제어문자를 제거하고 과거 승인 지문은 원문 기준으로 비교한다", async (t) => {
  const s = setup(t);
  const draft = await s.preview("create_bill_draft", s.draft);
  await draft.run((await draft.review()).csrf);
  const bill = s.rows(erpBills)[0], client = s.rows(erpClients)[0], site = s.rows(erpSites)[0];
  client.name = "거\u200d래처";
  bill.itemName = "수\u2067목";
  bill.lineItems[0].name = bill.itemName;
  const context = { bill, client, site } as Parameters<typeof snapshot>[0];
  const input = { billId: bill.id, expectedVersion: 1, requestKey: randomUUID() };
  const legacy = { ...snapshot(context, "test"), request: { ...input, duplicateIds: [] } };
  assert.equal(legacy.schemaVersion, 1);
  assert.equal(legacy.clientName, client.name);
  assert.ok(snapshotMatches(legacy, context, "test"));
  const p = await s.preview("request_bill_approval", input);
  const checked = await p.review();
  assert.equal(checked.detail.target, "거래처");
  assert.equal(checked.detail.summary?.items?.[0].name, "수목");
  await p.run(checked.csrf);
  const saved = s.rows(erpApprovals)[0].snapshot;
  assert.equal(saved.schemaVersion, 2);
  assert.doesNotMatch(JSON.stringify(saved), /[\p{Cc}\p{Cf}]/u);
  assert.ok(snapshotMatches(saved, context, "test"));
  assert.ok(!snapshotMatches(saved, { ...context, client: { ...context.client!, name: "변경" } }, "test"));
  assert.ok(!snapshotMatches({ ...saved, schemaVersion: 9 }, context, "test"));
  const invalidRecipient = { ...context.client!, invoiceEmail: "wrong\u200b@example.invalid" };
  assert.throws(() => snapshot({ ...context, client: invalidRecipient }, "test", 2));
});

test("묶음 B 운영 SQL과 설계서의 표 수·업무 메모 저장 위치가 일치한다", () => {
  const read = (file: string) => readFileSync(new URL("../../../docs/erp/" + file, import.meta.url), "utf8");
  const sql = read("PHASE1BP-B.sql"), design = read("PHASE1BP-MCP-DESIGN.md");
  assert.deepEqual([...sql.matchAll(/CREATE TABLE public\.(\w+)/g)].map((m) => m[1]), [
    "erp_mcp_write_receipts",
  ]);
  const check = sql.split("FOREACH t IN ARRAY ARRAY[")[1].split("] LOOP")[0];
  const tables = [...check.matchAll(/'public\.(\w+)'::regclass/g)].map((m) => m[1]);
  assert.deepEqual(tables.sort(), ["erp_mcp_connections", "erp_mcp_tokens", "erp_mcp_write_receipts"]);
  assert.match(design, new RegExp("A 5 / B " + tables.length + "\\b"));
  assert.ok(design.includes("업무 메모는 기존 ERP 활동 메모에 저장한다."));
});

test("영업 쓰기는 별도 동의와 요청자 ERP 확정이 필요하고 조회한 버전과 연결 권한을 다시 확인한다",async t=>{
  const s=setup(t),input={title:"정원 방문",requestKey:randomUUID()};
  await assert.rejects(s.preview("create_opportunity",input),{status:403});
  s.authority.scopes.push(crmScope);
  const p=await s.preview("create_opportunity",input), {csrf}=await p.review();
  assert.deepEqual(s.rows(erpOpportunities),[]);
  await assert.rejects(p.run(csrf,s.other),{status:403});
  s.state.crm=false;
  await assert.rejects(p.run(csrf),{status:403});s.state.crm=true;
  await Promise.all([p.run(csrf),p.run(csrf)]);assert.equal(s.rows(erpOpportunities).length,1);
  const {id}=s.rows(erpOpportunities)[0],task={entity:"opportunity",entityId:id,body:"지원 일정",dueOn:"2026-12-08",requestKey:randomUUID()};
  const stale=await s.preview("schedule_activity",task),checked=await stale.review();
  await s.store.crm.update(id,s.other,{expectedVersion:1,title:"기한 협의"});
  await assert.rejects(stale.run(checked.csrf),{status:409});
  const fresh=await s.preview("schedule_activity",task);
  assert.deepEqual(s.rows(erpTasks),[]);await fresh.run((await fresh.review()).csrf);
  assert.deepEqual(s.rows(erpTasks).map(r=>[r.entityId,r.assignedTo,r.body]),[[id,s.authority.staffId,task.body]]);
});

test("견적 초안은 별도 동의·동일 직원 ERP 확정 후에만 저장되고 거래처 변경은 재검토한다",async t=>{
 const s=setup(t),opId=randomUUID();
 s.rows(erpOpportunities).push({id:opId,clientId:s.note.entityId,title:"영업 기회",version:1});
 const input={opportunityId:opId,title:"식물 관리",taxType:"TAXABLE",industry:"정기 식물관리",serviceKind:"monthly",lines:[{name:"방문",quantity:1,unit:"월",unitSupply:10005}],requestKey:randomUUID()};
 await assert.rejects(s.preview("create_quote_draft",input),{status:403});s.authority.scopes.push(quoteScope);
 const p=await s.preview("create_quote_draft",input),check=await p.review();
 assert.equal(check.detail.quote?.total,11006);assert.equal(s.rows(erpQuotes).length,0);
 await assert.rejects(p.run(check.csrf,s.other),{status:403});
 s.rows(erpOpportunities)[0].version=2;await assert.rejects(p.run(check.csrf),{status:409});
 const next=await s.preview("create_quote_draft",input);const {csrf}=await next.review();await Promise.all([next.run(csrf),next.run(csrf)]);
 assert.equal(s.rows(erpQuotes).length,1);assert.equal(s.rows(erpQuoteRevisions)[0].frozenAt,null);
 assert.ok(!JSON.stringify(next.data).includes(email));
});

test("내 방문은 전용 동의와 동일 직원 ERP 확정 후 한 번 저장된다",async t=>{
  const s=setup(t),cmd={siteId:s.draft.siteId,dueOn:"2027-01-14",requestKey:randomUUID()};
  await assert.rejects(s.preview("create_visit",cmd),{status:403});s.authority.scopes.push(visitScope);
  const p=await s.preview("create_visit",cmd),{csrf}=await p.review();
  await assert.rejects(p.run(csrf,s.other),{status:403});
  assert.equal((await p.run(csrf)).saved,true);assert.ok((await p.run(csrf)).already);
  await assert.rejects(s.preview("create_visit",{...cmd,assignedTo:s.other}),/unrecognized|Unrecognized/);
  const expiry = await s.preview("create_visit",{...cmd,requestKey:randomUUID(),dueOn:"2027-01-15"});
  const checked=await expiry.review();
  t.mock.method(Date,"now",()=>Date.parse(String(expiry.data.expiresAt)));
  await assert.rejects(expiry.run(checked.csrf),{status:410});
});
