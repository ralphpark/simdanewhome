import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { getTableConfig } from "drizzle-orm/pg-core";
import { SubscriptionService } from "./subscriptions";
import { BillingService } from "./billing-service";
import { QuoteService } from "./quotes";
import { SigningService } from "./sign-service";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { seoulDay } from "./billing-domain";
import { type BillFact, financeReport } from "./payment-rules";
import { type QuoteFields, quoteInput } from "../../shared/erp-quotes";
import type { ErpStaff } from "../../shared/erp-schema";
import { consentVersion, privacyVersion } from "../../shared/erp-sign";
import { alignedTerm, nextMonth, renewedEnd, subscriptionState, termEnd } from "../../shared/erp-subscriptions";
import {
  contractBills,
  contractEvents,
  erpActivity,
  erpApprovals,
  erpBillIssueAttempts,
  erpBills,
  erpClients,
  erpJobLeases,
  erpOpportunities,
  erpQuoteFiles,
  erpQuoteRevisions,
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

function setup(day = "2027-01-01", f = fixtureDatabase()) {
  let now = new Date(day + "T00:00:00+09:00"), lock = true;
  let running = false;
  const clock = () => now,
    service = new SubscriptionService(f.db, clock, async (db, run) => {
      if (!lock || running) return { locked: false, processed: 0, drafts: 0, failed: 0 };
      running = true;
      try {
        return await run(db);
      } finally {
        running = false;
      }
    }),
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
    const approval = await signing.request(id, member, {
      ...expected,
      mode: "manual",
      requestKey: randomUUID(),
    });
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
  assert.equal((await s.service.billSource(b.id, { id: s.member, role: "member" }))?.contractId, id);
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
  assert.deepEqual(old.rows(erpBills).map((b) => b.supplyMonth), ["2027-07-01"]);
  assert.deepEqual(old.rows(erpTasks).map((v) => [v.assignedTo, v.body.split(" · ").slice(1).join(" · ")]), [[
    old.owner,
    "미연결 공급월 대조 · 2027-01 ~ 2027-06 중 6개월",
  ]]);
  const res = await old.service.makeDraft(prior, old.member, { supplyDate: "2027-02-01", reason: "합의" });
  assert.ok(res.review);
  assert.ok(
    (await old.service.makeDraft(prior, old.owner, { supplyDate: "2027-02-01", reason: "기존 원장 확인" }))
      .billId,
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
  assert.ok(!s.rows(erpTasks).some((v) => v.body.includes("30일 전")));
  s.day("2027-01-24");
  await s.service.sync();
  const n = await s.service.claimNotice();
  assert.equal(n?.staffId, s.owner);
  assert.equal(await s.service.claimNotice(), null);
  await s.service.finishNotice(n!.id, n!.attempt, "sent");
  assert.equal(s.rows(contractEvents).find((e) => e.event === "notice7")!.dmState, "sent");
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
  for (const name of ["erp_contract_bills", "erp_contract_events", "erp_subscription_terms", "erp_job_leases"]) {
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
    const partial = await fetch(url, { headers });
    assert.equal(partial.status, 200);
    assert.equal((await partial.json()).failed, 1);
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
  const first = await s.service.toolRows({ id: s.member, role: "member" }, "정원", 0, 20),
    second = await s.service.toolRows({ id: s.member, role: "member" }, "정원", 20, 20);
  assert.equal(first.items.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(second.items.length, 1);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.items, ...second.items].map((r) => r.id)).size, 21);
  assert.equal(
    (await s.service.toolRows({ id: s.member, role: "member" }, "검색 결과 없음", 0, 20)).items.length,
    0,
  );
});
test("자동 갱신 계약은 서명 때 보존 기한이 비어 있고 1월 1일 해지 효력 연말을 기준으로 10년 보존한다", async () => {
  const s = setup(), id = await s.signed("monthly", { autoRenew: true, endOn: "2027-12-31" });
  assert.equal(s.rows(signContracts)[0].retainThrough, null);
  await s.service.activate(id, s.member);
  s.day("2027-12-31");
  await s.service.stop(id, s.owner, { stopOn: "2028-01-01", reason: "다음 해 공급 중단" });
  assert.equal(s.rows(signContracts)[0].retainThrough, null);
  s.day("2028-01-01");
  await s.service.sync();
  assert.equal(s.rows(signContracts)[0].retainThrough, "2038-12-31");
});

for (const startOn of ["2027-01-15", "2027-01-31"]) {
  test(startOn + " 시작 자동 갱신은 12개월 각각 초안 한 건이고 짧은 갱신 경계로 대조하지 않는다", async () => {
    const s = setup();
    await s.signed("monthly", {
      startOn,
      endOn: termEnd(startOn, 1),
      autoRenew: true,
      partialMonthRule: "full",
    });
    for (let i = 0; i < 12; i++) {
      s.day(i ? nextMonth(startOn, i) : startOn);
      assert.equal((await s.service.sync()).drafts, 1);
      assert.equal((await s.service.sync()).drafts, 0);
    }
    assert.deepEqual(
      s.rows(erpBills).map((b) => b.supplyMonth),
      Array.from({ length: 12 }, (_, i) => nextMonth(startOn, i)),
    );
    assert.ok(s.rows(erpBills).every((b) => b.totalAmount === 1442));
    assert.equal(s.rows(erpTasks).length, 0);
    assert.ok(s.rows(erpActivity).some((a) => a.entity === "bill" && /정기 자동\(Q-\d{4}-\d+\)/.test(a.note)));
  });
}
test("일부 월 별도 확인 계약도 첫 달 합의 뒤 12개월 동안 갱신 경계 때문에 확인 할 일이 생기지 않는다", async () => {
  for (const startOn of ["2027-01-15", "2027-01-31"]) {
    const s = setup(), id = await s.signed("monthly", {startOn, endOn: termEnd(startOn, 1), autoRenew: true});
    // 도입 전에 일부 월 규칙이 기록되지 않은 원본도 별도 확인으로 처리한다.
    delete s.rows(erpQuoteRevisions)[0].terms.serviceTerms.partialMonthRule;
    s.day(startOn);
    assert.equal((await s.service.sync()).drafts, 0);
    assert.equal(s.rows(subscriptionTerms)[0].partialMonthRule, "confirm");
    assert.equal(s.rows(erpTasks).length, 1);
    await s.service.makeDraft(id, s.member, {supplyDate: "2027-01-01", reason: "첫 달 합의", lines:[{name:"관리", supplyAmount:100}]});
    for (let i = 1; i <= 12; i++) {
      s.day(nextMonth(startOn, i));
      assert.equal((await s.service.sync()).drafts, 1);
      assert.equal((await s.service.sync()).drafts, 0);
    }
    assert.equal(s.rows(erpTasks).filter(t => !t.completedAt).length, 0);
    assert.equal(s.rows(erpTasks).length, 1);
    assert.equal(s.rows(erpBills).length, 13);
  }
});
test("윤년 2월의 일할 약정은 실제 일수와 줄별 반올림 세액을 적용하고 수동 금액 변경을 막는다", async () => {
  const s = setup("2028-02-01");
  const id = await s.signed("monthly", {
    startOn: "2028-02-15",
    endOn: "2028-03-10",
    partialMonthRule: "prorate",
  });
  s.day("2028-02-15");
  await s.service.activate(id, s.member);
  await assert.rejects(
    s.service.makeDraft(id, s.member, {
      supplyDate: "2028-02-01",
      reason: "확인",
      lines: [{ name: "관리", supplyAmount: 2000 }],
    }),
    { status: 409 },
  );
  assert.equal((await s.service.sync()).drafts, 1);
  const first = s.rows(erpBills)[0];
  assert.deepEqual(first.lineItems.map((l: { supplyAmount: number }) => l.supplyAmount), [520, 158]);
  assert.deepEqual([first.taxAmount, first.totalAmount], [68, 746]);
  s.day("2028-03-01");
  assert.equal((await s.service.sync()).drafts, 1);
  assert.deepEqual(s.rows(erpBills)[1].lineItems.map((l: { supplyAmount: number }) => l.supplyAmount), [
    324,
    98,
  ]);
  const ui = readFileSync("client/src/erp/Contracts.tsx", "utf8");
  assert.match(ui, /amount: ""/);
  assert.match(ui, /setAgreed\(blankLines\(\)\)/);
});
test("자동 갱신 시작 기준에 맞는 서명 종료일만 받으며 종전 판의 어긋난 기간은 대조한다", async () => {
  const s = setup();
  assert.equal(alignedTerm("2028-01-31", "2028-02-29"), true);
  assert.equal(alignedTerm("2027-01-15", "2027-01-31"), false);
  await assert.rejects(
    s.signed("monthly", { startOn: "2027-01-15", endOn: "2027-01-31", autoRenew: true }),
    /갱신 종료일/,
  );
  await s.signed("monthly", { startOn: "2027-01-15", endOn: "2027-01-31" });
  s.rows(erpQuoteRevisions)[0].terms.serviceTerms.autoRenew = true;
  await s.service.sync();
  assert.equal(s.rows(subscriptionTerms).length, 0);
  assert.equal(s.rows(contractEvents).filter((e) => e.event === "conditions").length, 1);
});
test("수년 누락 후에도 갱신 원장은 최대 세 건, 갱신 대조와 미청구 월 대조는 각 한 건", async () => {
  const s = setup("2027-07-01");
  await s.signed("monthly", { startOn: "2024-01-01", endOn: "2024-01-31", autoRenew: true });
  assert.equal((await s.service.sync()).drafts, 1);
  assert.equal((await s.service.sync()).drafts, 0);
  assert.deepEqual(s.rows(erpBills).map((b) => b.supplyMonth), ["2027-07-01"]);
  assert.equal(s.rows(subscriptionTerms)[0].currentEndOn, "2027-07-31");
  assert.equal(s.rows(contractEvents).filter((e) => e.event === "renew").length, 3);
  assert.equal(s.rows(contractEvents).filter((e) => e.event === "renew_backlog").length, 1);
  assert.equal(s.rows(erpTasks).filter((e) => e.body.includes("42개월")).length, 1);
  assert.equal(s.rows(erpTasks).length, 2);
});
test("미교체 계약도 같은 현장·공급월 타 계약 청구를 대조하고 다른 현장·취소는 제외한다", async () => {
  const s = setup(), a = await s.signed(), b = await s.signed();
  await s.service.activate(a, s.member);
  await s.service.activate(b, s.member);
  const bill = (await s.service.makeDraft(a, s.member, { supplyDate: "2027-01-01" })).billId;
  for (const [siteId, status] of [[s.site, "cancelled"], [randomUUID(), "issued"], [null, "issued"]] as const) {
    s.rows(erpBills).push({
      id: randomUUID(),
      clientId: s.client,
      siteId,
      status,
      supplyMonth: "2027-01-01",
      billNo: "수기",
    });
  }
  assert.equal((await s.service.sync()).drafts, 0);
  const review = await s.service.makeDraft(b, s.member, { supplyDate: "2027-01-01" });
  assert.equal(review.candidates?.length, 2);
  assert.ok(review.candidates?.some((v) => v.id === bill && v.contractId === a));
  const unassigned = review.candidates!.find((v) => !v.siteId)!;
  await assert.rejects(
    s.service.makeDraft(b, s.owner, {
      supplyDate: "2027-01-01",
      linkBillId: bill,
      reason: "대조",
      candidateIds: [bill, unassigned.id],
    }),
    { status: 409 },
  );
  const link = await s.service.makeDraft(b, s.owner, {
    supplyDate: "2027-01-01",
    linkBillId: unassigned.id,
    reason: "현장 확인",
    candidateIds: [bill, unassigned.id],
  });
  assert.equal(link.billId, unassigned.id);
});
test("단건 소급은 대표와 근거를 함께 확인한다", async () => {
  const s = setup(), id = await s.signed("once"), cmd = { supplyDate: "2026-12-31", reason: "납품 확인" };
  await assert.rejects(s.service.makeDraft(id, s.member, cmd), { status: 403 });
  await assert.rejects(s.service.makeDraft(id, s.owner, { supplyDate: cmd.supplyDate }), { status: 409 });
  assert.equal(s.rows(erpBills).length, 0);
  assert.ok((await s.service.makeDraft(id, s.owner, cmd)).created);
});
test("일시 잠금은 이번 청구·알림만 대표에게 맡기고 상세 조회는 계약을 잠그지 않는다", async () => {
  const s = setup(), id = await s.signed("monthly", { endOn: "2027-01-31" });
  s.rows(erpStaff).find((v) => v.id === s.member)!.lockedUntil = "2099-01-01T00:00:00Z";
  await s.service.sync();
  assert.equal(s.rows(erpBills)[0].createdBy, s.owner);
  assert.equal(s.rows(signContracts)[0].assignedTo, s.member);
  assert.equal(s.rows(contractEvents).filter((e) => e.event === "reassign").length, 0);
  assert.equal((await s.service.claimNotice())!.staffId, s.owner);
  s.rows(erpStaff).find((v) => v.id === s.member)!.lockedUntil = null;
  s.locks.length = 0;
  assert.equal((await s.service.detail(id, s.member)).assignedTo, s.member);
  assert.ok(!s.locks.includes("lock erp_contracts"));
});
test("발송 전 실패한 슬랙 알림은 뒤 알림을 막지 않고 1·2·4분 뒤 재시도한 후 확인 대상으로 둔다", async () => {
  const s = setup();
  s.rows(erpClients)[0].name = "연구소 담당 a@example.invalid";
  await s.signed("monthly", { endOn: "2027-01-31" });
  await s.signed("monthly", { endOn: "2027-01-31" });
  await s.service.sync();
  const first = (await s.service.claimNotice())!;
  assert.match(first.text, /Q-\d{4}-\d+ · 연구소 담당 \[이메일 가림\]/);
  assert.ok(!first.text.includes("example.invalid"));
  await s.service.finishNotice(first.id, 1, "pending");
  assert.equal(
    s.rows(contractEvents).find((v) => v.id === first.id)!.dmNextAttemptAt,
    new Date(+s.clock() + 60000).toISOString(),
  );
  const second = (await s.service.claimNotice())!;
  assert.notEqual(second.id, first.id);
  await s.service.finishNotice(second.id, second.attempt, "sent");
  assert.equal(await s.service.claimNotice(), null);
  for (let attempt = 2; attempt <= 4; attempt++) {
    s.day("2027-01-0" + attempt);
    const retry = (await s.service.claimNotice())!;
    assert.deepEqual([retry.id, retry.attempt], [first.id, attempt]);
    await s.service.finishNotice(retry.id, attempt - 1, "sent");
    assert.equal(s.rows(contractEvents).find((v) => v.id === first.id)!.dmState, "claimed");
    await s.service.finishNotice(retry.id, attempt, "pending");
    if (attempt < 4) {
      assert.equal(
        s.rows(contractEvents).find((v) => v.id === first.id)!.dmNextAttemptAt,
        new Date(+s.clock() + 60000 * 2 ** (attempt - 1)).toISOString(),
      );
    }
  }
  assert.equal(s.rows(contractEvents).find((v) => v.id === first.id)!.dmState, "review");
  assert.equal(await s.service.claimNotice(), null);
});
test("계약별 커밋 실패는 앞선 초안을 보존하고 반복 실패는 보관 거래처라도 대표 오늘에 한 번 표시한다", async (t) => {
  const s = setup(), a = await s.signed(), b = await s.signed();
  const other = randomUUID(), nextSite = randomUUID();
  s.rows(erpClients).push({ id: other, name: "별도 고객" });
  s.rows(erpSites).push({ id: nextSite, clientId: other, name: "별도 현장" });
  const contract = s.rows(signContracts).find((v) => v.id === b)!;
  Object.assign(contract, { clientId: other, siteId: nextSite });
  Object.assign(s.rows(erpQuoteRevisions).find((v) => v.id === contract.revisionId)!, {
    clientId: other,
    siteId: nextSite,
  });
  const logs = t.mock.method(console, "error", () => {});
  s.failCommitWhen((rows) => rows.erp_contract_bills.some((v) => v.contractId === b));
  assert.deepEqual(await s.service.sync(), { locked: true, processed: 1, drafts: 1, failed: 1 });
  assert.deepEqual(s.rows(contractBills).map((v) => v.contractId), [a]);
  s.rows(erpClients).find((v) => v.id === other)!.archivedAt = s.clock().toISOString();
  await s.service.sync();
  await s.service.sync();
  const tasks = await new DrizzleErpStore(s.db).crm.tasks({ status: "open", assignedTo: s.owner }, {
    today: "2027-01-01",
  });
  assert.equal(tasks.filter((v) => v.contractId === b && v.body.includes("반복 실패")).length, 1);
  assert.equal(s.rows(signContracts).find((v) => v.id === b)!.syncFailures, 3);
  assert.ok(
    logs.mock.calls.every((call) =>
      call.arguments.length === 3 && call.arguments[1] === b &&
      ["Error", "ErpStoreError"].includes(call.arguments[2])
    ),
  );
  s.rows(erpClients).find((v) => v.id === other)!.archivedAt = null;
  assert.equal((await s.service.sync()).drafts, 1);
  assert.equal(s.rows(signContracts).find((v) => v.id === b)!.syncFailures, 0);
  assert.ok(s.rows(erpTasks).find((v) => v.body.includes("반복 실패")).completedAt);
});

test("담당·대표 범위는 ERP 목록·CSV·청구 출처와 Slack·MCP 조회에 공통 적용한다", async () => {
  const s = setup(), mine = await s.signed(), other = await s.signed();
  s.rows(signContracts).find((v) => v.id === other)!.assignedTo = s.owner;
  const rev = s.rows(erpQuoteRevisions).find((v) =>
    v.id === s.rows(signContracts).find((v) => v.id === mine)!.revisionId
  )!;
  rev.terms.title = "=기관 관리";
  rev.terms.clientName = "담당 contact@example.invalid";
  await s.service.activate(mine, s.member);
  await s.service.activate(other, s.owner);
  const owner = { id: s.owner, role: "owner" } as const, member = { id: s.member, role: "member" } as const;
  assert.deepEqual((await s.service.list(member)).map((v) => v.id), [mine]);
  assert.equal((await s.service.list(owner)).length, 2);
  const charge = await s.service.makeDraft(other, s.owner, { supplyDate: "2027-01-01" });
  assert.equal(await s.service.billSource(charge.billId!, member), null);
  await assert.rejects(s.service.detail(other, s.member), { status: 403 });
  const store = new DrizzleErpStore(s.db);
  const auth = { staffId: s.member, role: "member", scopes: [readScope, subscriptionScope] } as Authority;
  const mcp = JSON.stringify(await readTool(store, auth, "find_subscriptions", {}, "secret"));
  assert.ok(mcp.includes(mine));
  assert.ok(!mcp.includes(other));
  const { default: express } = await import("express"), { once } = await import("node:events");
  const { subscriptionRoutes, subscriptionBotRoutes } = await import("./subscription-routes");
  const app = express();
  app.use((req, res, next) => {
    res.locals.erpStaff = req.get("x-owner") === "1" ? owner : member;
    next();
  });
  app.use(subscriptionRoutes(store));
  app.use(
    subscriptionBotRoutes(store, async () => s.rows(erpStaff).find((v) => v.id === s.member) as ErpStaff),
  );
  const srv = app.listen(0, "127.0.0.1");
  try {
    await once(srv, "listening");
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");
    const base = "http://127.0.0.1:" + addr.port;
    const csv = await fetch(base + "/contracts/export.csv?kind=monthly");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-disposition")!, /attachment/);
    const body = await csv.text();
    assert.match(body, /"'=기관 관리"/);
    assert.doesNotMatch(body, /contact@|정원 계약/);
    const all = await (await fetch(base + "/contracts/export.csv", { headers: { "x-owner": "1" } })).text();
    assert.match(all, /정원 계약/);
    assert.equal(
      (await (await fetch(base + "/contracts/export.csv?kind=once")).text()).trim().split("\n").length,
      1,
    );
    const bot = await (await fetch(base + "/find_subscriptions")).json();
    assert.deepEqual(bot.items.map((v: { id: string }) => v.id), [mine]);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
test("구독 동기화는 04 미적용이면 건너뛰고 04만 적용돼도 실행한다", async () => {
  let phase04 = false;
  const operations: string[] = [];
  const f = fixtureDatabase((query, [key, holder], tables) => {
    if (!query.includes("erp_job_leases")) return [];
    assert.equal(key, "erp-subscriptions/sync");
    operations.push(query.split(" ")[0]);
    if (!phase04) throw Object.assign(Error("SQL"), { cause: { code: "42P01" } });
    assert.match(query, /public\.erp_job_leases/);
    for (const name of Object.keys(tables)) {
      if (name.startsWith("erp_drive_")) delete tables[name];
    }
    return query.startsWith("INSERT") ? [{ holder }] : [];
  });
  const s = setup("2027-01-01", f);
  const contract = await s.signed();
  const service = new SubscriptionService(f.db, s.clock);
  const empty = { processed: 0, drafts: 0, failed: 0 };
  assert.deepEqual(await service.sync(), { locked: false, ...empty });
  phase04 = true;
  assert.deepEqual(await service.sync(), { locked: true, processed: 1, drafts: 1, failed: 0 });
  assert.equal(f.rows(contractBills)[0].contractId, contract);
  assert.deepEqual(operations, ["INSERT", "INSERT", "DELETE"]);
});
test("01→02→03→03-R1→04→05 SQL에서 교체하는 CHECK는 이전 항목을 보존하고 기존 제약만 해제한다", () => {
  const read = (name: string) => readFileSync("docs/erp/PHASE" + name + ".sql", "utf8");
  const sqls = ["2A-01", "2A-02", "2A-03", "2A-03-R1", "2A-04", "2A-05"].map(read);
  const before = [read("1BP-A"), read("1BP-B"), read("1C-04")].join("\n");
  const defs = new Map<string, string>([[
    "erp_mcp_write_receipts_tool_name_check",
    before.match(/tool_name text NOT NULL CHECK \(tool_name IN \([^)]*\)\)/)![0],
  ]]);
  const add = /ADD CONSTRAINT (\w+)\s+(CHECK\s*\([\s\S]+?)(?: NOT VALID)?;/gi;
  for (const m of before.matchAll(add)) defs.set(m[1], m[2]);
  const quoted = (str: string) => new Set([...str.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const file of sqls) {
    for (const m of file.matchAll(add)) defs.set(m[1], m[2]);
    for (const drop of file.matchAll(/ALTER TABLE public\.(\w+) DROP CONSTRAINT (\w+);/g)) {
      const [_, table, old] = drop;
      assert.ok(defs.has(old), old);
      const validated = [
        ...file.slice(0, drop.index).matchAll(/ALTER TABLE public\.(\w+) VALIDATE CONSTRAINT (\w+);/g),
      ]
        .filter((m) => m[1] === table).at(-1)!;
      const updated = defs.get(validated[2])!;
      assert.ok(updated, validated[2]);
      const allowed = quoted(updated);
      for (const value of quoted(defs.get(old)!)) {
        assert.ok(allowed.has(value), old + " → " + validated[2] + " · " + value);
      }
      defs.delete(old);
    }
  }
  assert.match(sqls[5],/BEGIN;[\s\S]+?current_user[\s\S]+?LOCK TABLE[^;]+ IN SHARE ROW EXCLUSIVE MODE;/);
  assert.match(sqls[4], /CREATE TABLE public\.erp_job_leases \(\s*key text PRIMARY KEY, holder uuid NOT NULL, expires_at timestamptz NOT NULL\s*\);/);
  const leaseTable = getTableConfig(erpJobLeases);
  assert.equal(leaseTable.name, "erp_job_leases");
  assert.ok(leaseTable.enableRLS && erpJobLeases.key.primary && leaseTable.columns.every((c) => c.notNull));
  assert.deepEqual(leaseTable.columns.map((c) => c.name), ["key", "holder", "expires_at"]);
  assert.match(sqls[4], /\(SELECT count\(\*\) FROM public\.erp_job_leases\) leases/);
  assert.match(sqls[4], /AND leases=\(SELECT count\(\*\) FROM public\.erp_job_leases\)/);
  assert.match(sqls[4], /REVOKE ALL ON TABLE public\.erp_job_leases FROM PUBLIC,anon,authenticated/);
  assert.doesNotMatch(sqls.slice(0, 4).concat(sqls[5]).join("\n"), /CREATE TABLE public\.erp_job_leases/);
  const ddlNames = new Set<string>();
  for (const file of sqls) {
    for (const found of file.matchAll(/CREATE (?:UNIQUE )?(?:TABLE|INDEX) (?:public\.)?(\w+)/gi)) {
      assert.ok(!ddlNames.has(found[1]), found[1]); ddlNames.add(found[1]);
    }
  }
  for (const name of ["connections","links","copies","destinations","oauth_states"]) {
    assert.ok(sqls[5].includes("'public.erp_drive_"+name+"'::regclass"));
  }
  assert.match(sqls[3], /ADD COLUMN requester_name text, ADD COLUMN approver_name text/);
  const sql = sqls[4], checks = sql.slice(sql.indexOf("FOREACH t IN ARRAY"));
  for (
    const table of [
      "erp_contracts",
      "erp_bills",
      "erp_contract_events",
      "erp_contract_bills",
      "erp_subscription_terms",
      "erp_job_leases",
    ]
  ) {
    assert.ok(checks.includes("'public." + table + "'::regclass"));
  }
  assert.match(sql, /origin<>'linked' OR \(reason IS NOT NULL AND btrim\(reason\)<>''\)/);
  const kinds = quoted(sql.match(/CHECK\(event IN \(([^)]+)\)/)![1]);
  assert.deepEqual(
    kinds,
    new Set([
      "activate",
      "conditions",
      "reassign",
      "renew",
      "renew_backlog",
      "ended",
      "notice7",
      "notice30",
      "review",
      "backlog",
      "sync_failure",
      "bill",
      "replacement",
      "stop",
      "stop_bill",
    ]),
  );
  assert.ok(
    readFileSync("docs/erp/PHASE2A-DESIGN.md", "utf8").split("\n").find((v) =>
      v.startsWith("| 정기 청구 크론 |")
    )!.includes("45 0 * * *"),
  );
});
