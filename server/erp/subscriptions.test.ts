import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { SubscriptionService } from "./subscriptions";
import { BillingService } from "./billing-service";
import { QuoteService } from "./quotes";
import { SigningService } from "./sign-service";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { seoulDay } from "./billing-domain";
import { type BillFact, financeReport } from "./payment-rules";
import { type QuoteFields, quoteInput } from "../../shared/erp-quotes";
import { consentVersion, privacyVersion } from "../../shared/erp-sign";
import { renewedEnd, subscriptionState, termEnd } from "../../shared/erp-subscriptions";
import {
  contractBills,
  contractEvents,
  erpApprovals,
  erpBillIssueAttempts,
  erpBills,
  erpClients,
  erpOpportunities,
  erpQuoteFiles,
  erpSites,
  erpStaff,
  erpTasks,
  signContracts,
  signRequests,
  subscriptionTerms,
} from "../../shared/erp-schema";
import { readTool } from "./tool-reads";
import { DrizzleErpStore } from "./store";
import { type Authority, quoteScope, readScope, subscriptionScope } from "./mcp/oauth";

function setup(day = "2027-01-01") {
  let now = new Date(day + "T00:00:00+09:00"), lock = true;
  const f = fixtureDatabase((sql) => /pg_try_advisory_xact_lock/.test(sql) ? [{ locked: lock }] : []);
  const clock = () => now,
    service = new SubscriptionService(f.db, clock),
    quotes = new QuoteService(f.db, clock),
    signing = new SigningService(
      f.db,
      clock,
      () => ({ enabled: false, company: null, from: undefined }),
      async () => {
        throw Error("외부 메일 금지");
      },
    );
  const owner = randomUUID(), member = randomUUID(), client = randomUUID(), site = randomUUID();
  f.rows(erpStaff).push({ id: owner, active: true, role: "owner", name: "대표", slackUserId: "U12345678" }, {
    id: member,
    active: true,
    role: "member",
    name: "담당자",
    slackUserId: "U23456789",
  });
  f.rows(erpClients).push({ id: client, name: "기관" });
  f.rows(erpSites).push({ id: site, clientId: client, name: "본관" });
  async function signed(
    kind: "monthly" | "once" = "monthly",
    terms: Partial<QuoteFields["serviceTerms"]> = {},
    tax: "TAXABLE" | "TAX_FREE" = "TAXABLE",
  ) {
    const op = randomUUID();
    f.rows(erpOpportunities).push({
      id: op,
      clientId: client,
      siteId: site,
      title: "문의",
      stage: "consult",
      version: 1,
      assignedTo: member,
    });
    const input = quoteInput.parse({
      opportunityId: op,
      clientId: client,
      siteId: site,
      title: "정원 계약",
      industry: "정기 식물관리",
      taxType: tax,
      serviceKind: kind,
      serviceTerms: {
        description: "정원 관리·납품",
        startOn: "2027-01-01",
        endOn: "2027-12-31",
        visitCycle: "월 2회",
        ...terms,
      },
      writtenOn: seoulDay(now),
      recipient: "garden@example.invalid",
      lines: [{ name: "화분", unit: "개", quantity: 2, unitSupply: 504, discount: 3 }, {
        name: "관리비",
        unit: "회",
        quantity: 1,
        unitSupply: 305,
      }],
    });
    const { id } = await quotes.create(member, input, randomUUID()),
      expected = { revision: 1, expectedVersion: 1 },
      pdf = await quotes.document(id, 1, 1, member);
    await quotes.freeze(id, member, expected, pdf.hash);
    const approval = await signing.request(id, member, { ...expected, mode: "manual", requestKey: randomUUID() });
    await signing.decision(approval.id, owner, "approve", { expectedVersion: 1 });
    const inv = f.rows(signRequests).find((r) => r.approvalId === approval.id)!;
    const { link } = await signing.issue(inv.id, owner, "manual");
    const connection = { ip: null, device: "시험" };
    const view = await signing.view(link!.split("#")[1], connection);
    await signing.submit(inv.id, view.viewId, {
      name: "김정원",
      capacity: "담당",
      consent: true,
      consentVersion,
      privacyVersion,
      hash: pdf.hash,
      signature: { method: "typed", text: "김정원" },
    }, connection);
    return f.rows(signContracts).find((r) => r.requestId === inv.id)!.id as string;
  }
  return {
    ...f,
    owner,
    member,
    service,
    client,
    site,
    signed,
    clock,
    day: (day: string) => now = new Date(day + "T00:00:00+09:00"),
    lock: (v: boolean) => lock = v,
  };
}
test("서울 자정·달력 말일·윤년과 월 단위 갱신 기준일", () => {
  assert.equal(seoulDay(new Date("2027-01-31T15:00:00Z")), "2027-02-01");
  for (
    const [start, end] of [["2027-01-15", "2027-02-14"], ["2027-01-31", "2027-02-28"], [
      "2028-01-31",
      "2028-02-29",
    ]]
  ) assert.equal(termEnd(start, 1), end);
  assert.equal(renewedEnd("2028-01-31", "2028-02-29", 1), "2028-03-30");
  assert.equal(renewedEnd("2027-01-01", "2027-12-31", 1), "2028-01-31");
  assert.equal(subscriptionState("2027-01-01", "2027-02-28", "2027-02-10", "2027-02-10"), "해지");
});
test("③ 서명 원본에서 구독 활성화·월말 작성·같은 줄 세액, 수동 버튼/크론 두 번과 취소 뒤에도 청구 한 건", async () => {
  const s = setup(), id = await s.signed();
  s.lock(false);
  assert.equal((await s.service.sync()).locked, false);
  assert.equal(s.rows(erpBills).length, 0);
  s.lock(true);
  assert.deepEqual(await s.service.activate(id, s.member), { active: true });
  const r = await Promise.all([
    s.service.sync(),
    s.service.makeDraft(id, s.member, { supplyDate: "2027-01-01" }),
    s.service.sync(),
  ]);
  assert.ok(r);
  const [b] = s.rows(erpBills);
  assert.equal(s.rows(contractBills).length, 1);
  assert.equal(s.rows(erpBills).length, 1);
  assert.deepEqual([b.status, b.supplyMonth, b.writtenOn, b.taxAmount, b.totalAmount], [
    "draft",
    "2027-01-01",
    "2027-01-31",
    132,
    1442,
  ]);
  const pdf = s.rows(erpQuoteFiles).find((v) => v.kind === "original")!.pdf;
  assert.match(
    execFileSync("pdftotext", ["-layout", "-", "-"], { input: Buffer.from(pdf), encoding: "utf8" }),
    /부가세 132원/,
  );
  assert.equal(s.rows(erpApprovals).filter((v) => v.kind === "tax_invoice_issue").length, 0);
  assert.equal(s.rows(erpBillIssueAttempts).length, 0);
  const fact = { ...b, total: b.totalAmount } as BillFact;
  assert.deepEqual([
    financeReport([fact], [], [], null, null, "2027-01").included,
    financeReport([fact], [], [], null, null, "2027-01").unissued,
  ], [0, 1]);
  await assert.rejects(
    new BillingService(s.db).patch(b.id, s.member, {
      expectedVersion: b.contentVersion,
      expectedStatus: "draft",
      supplyMonth: "2027-02-01",
    }),
    { status: 409 },
  );
  s.rows(erpBills)[0].status = "cancelled";
  const retry = await s.service.makeDraft(id, s.member, { supplyDate: "2027-01-01" });
  assert.equal(retry.billId, b.id);
  assert.equal(s.rows(erpBills).length, 1);
  assert.equal((await s.service.billSource(b.id))?.contractId, id);
});
test("단건의 실제 공급일과 면세 NULL, 공급일 변경 재클릭·커밋 실패에도 한 청구", async () => {
  const s = setup(), id = await s.signed("once", {}, "TAX_FREE");
  s.day("2027-02-10");
  s.failCommitWhen((rows) => rows.erp_contract_bills.length > 0);
  await assert.rejects(s.service.makeDraft(id, s.member, { supplyDate: "2027-02-08" }), /모의 커밋 실패/);
  assert.equal(s.rows(erpBills).length, 0);
  assert.equal(s.rows(contractBills).length, 0);
  await s.service.makeDraft(id, s.member, { supplyDate: "2027-02-08" });
  await s.service.makeDraft(id, s.member, { supplyDate: "2027-02-10" });
  const [b] = s.rows(erpBills);
  assert.deepEqual([b.supplyMonth, b.writtenOn, b.taxAmount, b.totalAmount], [
    "2027-02-01",
    "2027-02-08",
    null,
    1310,
  ]);
  const pdf = s.rows(erpQuoteFiles).find((v) => v.kind === "original")!.pdf;
  assert.match(
    execFileSync("pdftotext", ["-layout", "-", "-"], { input: Buffer.from(pdf), encoding: "utf8" }),
    /면세/,
  );
  assert.equal(s.rows(erpBills).length, 1);
  assert.equal(s.rows(erpBillIssueAttempts).length, 0);
});
test("월중 시작·종료는 합의 품목과 사유가 필요하고 서명 전 서비스와 지난 공급월은 대표 대조", async () => {
  const s = setup(), id = await s.signed("monthly", { startOn: "2027-01-15", endOn: "2027-02-04" });
  await s.service.sync();
  assert.equal(s.rows(erpBills).length, 0);
  s.day("2027-01-15");
  await s.service.sync();
  await s.service.sync();
  assert.equal(s.rows(erpTasks).filter((v) => v.body.includes("일부 월")).length, 1);
  await s.service.makeDraft(id, s.member, {
    supplyDate: "2027-01-01",
    reason: "고객과 2회 합의",
    lines: [{ name: "시설 관리", supplyAmount: 505 }],
  });
  assert.equal(s.rows(erpBills)[0].totalAmount, 556);
  s.day("2027-02-04");
  await s.service.sync();
  assert.equal(s.rows(erpBills).length, 1);
  const old = setup("2027-07-01"), prior = await old.signed("monthly", { startOn: "2027-01-01" });
  await old.service.sync();
  await old.service.sync();
  assert.equal(old.rows(erpBills).length, 0);
  assert.equal(old.rows(erpTasks).filter((v) => v.body.includes("대조")).length, 7);
  const res = await old.service.makeDraft(prior, old.member, { supplyDate: "2027-02-01", reason: "합의" });
  assert.ok(res.review);
  assert.ok(
    (await old.service.makeDraft(prior, old.owner, { supplyDate: "2027-02-01", reason: "기존 원장 확인" })).billId,
  );
});
test("동일 거래처 수기 청구는 자동 초안을 막고 대표가 정확한 후보를 연결하거나 별도 거래로 확인한다", async () => {
  const s = setup(), id = await s.signed(), manual = randomUUID();
  s.rows(erpBills).push({
    id: manual,
    billNo: "수기 1",
    clientId: s.client,
    siteId: s.site,
    supplyMonth: "2027-01-01",
    status: "issued",
    totalAmount: 1442,
  });
  await s.service.sync();
  assert.equal(s.rows(erpBills).length, 1);
  assert.equal(s.rows(contractBills).length, 0);
  const cmd = {
    supplyDate: "2027-01-01",
    linkBillId: manual,
    reason: "기존 청구를 대조함",
    candidateIds: [manual],
  };
  assert.ok((await s.service.makeDraft(id, s.member, cmd)).review);
  await assert.rejects(s.service.makeDraft(id, s.owner, { ...cmd, candidateIds: [] }), { status: 409 });
  await s.service.makeDraft(id, s.owner, cmd);
  assert.equal(s.rows(contractBills)[0].origin, "linked");
  assert.equal(s.rows(erpBills)[0].status, "issued");
});
test("30·7일 할 일·DM은 한 번, 비활성 담당은 대표, 다음 기간 원장·해지와 교체 공급월 검토", async () => {
  const s = setup(), id = await s.signed("monthly", { endOn: "2027-01-31", autoRenew: true });
  s.rows(erpStaff).find((v) => v.id === s.member)!.active = false;
  await s.service.sync();
  await s.service.sync();
  assert.equal(s.rows(subscriptionTerms).length, 1);
  assert.equal(s.rows(erpTasks).find((v) => v.body.includes("30일 전"))!.assignedTo, s.owner);
  let n = await s.service.claimNotice();
  assert.equal(n?.staffId, s.owner);
  assert.equal(await s.service.claimNotice(), null);
  await s.service.finishNotice(n!.id, "sent");
  s.day("2027-01-24");
  await s.service.sync();
  s.rows(erpStaff).find((v) => v.id === s.owner)!.slackUserId = null;
  assert.equal(await s.service.claimNotice(), null);
  assert.equal(s.rows(contractEvents).find((e) => e.event === "notice7")!.dmState, "off");
  s.day("2027-02-01");
  await s.service.sync();
  assert.equal(s.rows(subscriptionTerms)[0].currentEndOn, "2027-02-28");
  s.rows(erpStaff).find((v) => v.id === s.member)!.active = true;
  const next = await s.signed("monthly", { startOn: "2027-02-15", endOn: "2027-05-31" });
  await assert.rejects(
    s.service.stop(id, s.member, { stopOn: "2027-02-15", replacementId: next, reason: "새 조건" }),
    { status: 403 },
  );
  await s.service.stop(id, s.owner, { stopOn: "2027-02-15", replacementId: next, reason: "새 조건" });
  assert.equal(s.rows(subscriptionTerms).find((v) => v.contractId === next)!.previousId, id);
  assert.ok(s.rows(erpTasks).some((v) => v.body.includes("공급 중단에 따른 청구 검토")));
  s.day("2027-02-15");
  await s.service.sync();
  assert.equal(s.rows(contractBills).filter((v) => v.contractId === next).length, 0);
  assert.equal((await s.service.detail(id, s.owner)).status, "해지");
});
test("서명이 훼손된 계약을 제외하고 다른 계약을 처리하며 조회 도구는 가린 구독 필드만 반환한다", async () => {
  const s = setup(), bad = await s.signed(), ok = await s.signed();
  const rev = s.rows(signContracts).find((v) => v.id === bad)!.revisionId;
  s.rows(erpQuoteFiles).find((v) => v.revisionId === rev && v.kind === "signed")!.sha256Sum = Buffer.alloc(32);
  const out = await s.service.sync();
  assert.equal(out.failed, 1);
  assert.equal(out.processed, 1);
  assert.ok(s.rows(contractBills).some((v) => v.contractId === ok));
  const auth = { staffId: s.member, role: "member", scopes: [readScope] } as Authority;
  const store = new DrizzleErpStore(s.db);
  await assert.rejects(readTool(store, auth, "find_subscriptions", {}, "secret"), { reason: "denied" });
  auth.scopes.push(quoteScope);
  await assert.rejects(readTool(store, auth, "find_subscriptions", {}, "secret"), { reason: "denied" });
  auth.scopes.push(subscriptionScope);
  const page = await readTool(store, auth, "find_subscriptions", {}, "secret");
  assert.ok(JSON.stringify(page).includes("월 2회"));
  assert.doesNotMatch(JSON.stringify(page), /garden@|서명자|[a-f\d]{64}/);
});
test("운영 SQL은 기존 행·소유자·RLS·권한, 공급월·단건·청구 번호의 중복과 출처 변경을 검사한다", () => {
  const sql = readFileSync("docs/erp/PHASE2A-04.sql", "utf8");
  for (const name of ["erp_contract_bills", "erp_contract_events", "erp_subscription_terms"]) {
    assert.ok(sql.includes("ALTER TABLE public." + name + " ENABLE ROW LEVEL SECURITY"));
  }
  for (
    const text of [
      "current_user <> 'simda_app'",
      "PRIMARY KEY(contract_id,supply_month)",
      "WHERE service_kind='once'",
      "bill_id uuid NOT NULL UNIQUE",
      "has_any_column_privilege",
      "BEFORE UPDATE OR DELETE",
      "subscription_before",
      "pg_get_userbyid(relowner)",
    ]
  ) assert.ok(sql.includes(text));
});
test("구독 크론은 독립된 09:45 경로에서 CRON_SECRET GET만 실행하고 일부 실패를 알린다", async () => {
  const { default: express } = await import("express");
  const { registerTaxInvoiceRoutes } = await import("./routes");
  const { once } = await import("node:events");
  const app = express(), path = "/api/erp/subscriptions/sync";
  let calls = 0;
  registerTaxInvoiceRoutes(
    app,
    undefined,
    { CRON_SECRET: "test-cron", ERP_SYNC_SECRET: "other" },
    undefined,
    undefined,
    undefined,
    async () => ({ locked: true, processed: 1, drafts: 1, failed: calls++ }),
  );
  const srv = app.listen(0, "127.0.0.1");
  await once(srv, "listening");
  try {
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");
    const url = "http://127.0.0.1:" + addr.port + path;
    for (
      const headers of [
        new Headers(),
        new Headers({ "x-erp-secret": "other" }),
        new Headers({ Authorization: "Bearer wrong" }),
      ]
    ) assert.equal((await fetch(url, { headers })).status, 401);
    const headers = { Authorization: "Bearer test-cron" };
    assert.equal((await fetch(url, { method: "HEAD", headers })).status, 405);
    assert.equal(calls, 0);
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.equal((await fetch(url, { headers })).status, 503);
    const jobs = JSON.parse(readFileSync("vercel.json", "utf8")).crons;
    assert.equal(jobs.find((j: { path: string }) => j.path === path).schedule, "45 0 * * *");
    assert.equal(new Set(jobs.map((j: { schedule: string }) => j.schedule)).size, jobs.length);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
test("구독 조회는 가린 이름과 기간만 20건씩 반환하고 오래된 DM 접수는 확인 대상으로 보존한다", async () => {
  const s = setup(), id = await s.signed("monthly", { endOn: "2027-01-31" });
  await s.service.sync();
  assert.equal((await s.service.claimNotice())?.contractId, id);
  s.day("2027-01-02");
  await s.service.sync();
  assert.equal(s.rows(contractEvents).find((v) => v.event === "notice30")!.dmState, "review");
  assert.equal(await s.service.claimNotice(), null);
  const contract = s.rows(signContracts)[0], period = s.rows(subscriptionTerms)[0];
  for (let i = 0; i < 20; i++) {
    const id = randomUUID();
    s.rows(signContracts).push({ ...contract, id });
    s.rows(subscriptionTerms).push({ ...period, contractId: id });
  }
  const first = await s.service.toolRows("정원", 0, 20), second = await s.service.toolRows("정원", 20, 20);
  assert.equal(first.items.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 1);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.items, ...second.items].map((r) => r.id)).size, 21);
  assert.equal((await s.service.toolRows("검색 결과 없음", 0, 20)).items.length, 0);
});
test("자동 갱신 계약은 서명 때 보존 기한이 비어 있고 1월 1일 해지 효력 연말을 기준으로 10년 보존한다",async()=>{
 const s=setup(),id=await s.signed("monthly",{autoRenew:true,endOn:"2027-12-31"});
 assert.equal(s.rows(signContracts)[0].retainThrough,null);
 await s.service.activate(id,s.member);s.day("2027-12-31");
 await s.service.stop(id,s.owner,{stopOn:"2028-01-01",reason:"다음 해 공급 중단"});
 assert.equal(s.rows(signContracts)[0].retainThrough,null);
 s.day("2028-01-01");await s.service.sync();
 assert.equal(s.rows(signContracts)[0].retainThrough,"2038-12-31");
});
