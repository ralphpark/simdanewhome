import { BankStore } from "./bank-store";
import { PaymentService } from "./payment-ledger";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  erpActivity,
  erpApprovals,
  erpBankImports,
  erpBankTransactions,
  erpBillBankMatches,
  erpBills,
  erpStaff,
  paypleAlerts,
  paypleChecks,
  paypleSettings,
  paypleWithdrawals,
} from "../../shared/erp-schema";
import { completionInput, type HubResult, hubResult, merchant } from "../../shared/erp-payple";
import { abnormalDrop, balanceView, PaypleBalance, scheduleDay } from "./payple-balance";
import { PaypleWithdrawals } from "./payple-withdrawals";
import { bankWindow, reconcilePayple } from "./payple-reconcile";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { BillingService } from "./billing-service";

const t0 = Date.parse("2026-11-30T00:00:00Z");
const iso = (t: number) => new Date(t).toISOString();
function setup() {
  const f = fixtureDatabase(), owner = randomUUID(), member = randomUUID();
  f.rows(erpStaff).push({ id: owner, role: "owner", active: true, slackUserId: "U12345678" }, {
    id: member,
    role: "member",
    active: true,
  });
  f.rows(paypleSettings).push({
    id: 1,
    threshold: 10,
    dropWon: 1000000,
    dropPercent: 50,
    bankField: "memo",
    band: null,
  });
  const balance = new PaypleBalance(f.db, () => t0 + 300000);
  const withdrawals = new PaypleWithdrawals(f.db, () => t0 + 300000);
  const input = {
    environment: "live" as const,
    merchant,
    requestKey: randomUUID(),
    assignedTo: owner,
    amount: 5000,
    accountAlias: "주거래" as const,
    printContent: "심다AB12",
    reason: "법인 통장으로 이동",
  };
  return { ...f, owner, member, balance, withdrawals, input };
}
const good = (n: number, time: number, asOf = time): HubResult => ({
  ok: true,
  code: "A0000",
  startedAt: iso(time),
  checkedAt: iso(time + 100),
  asOf: iso(asOf),
  balance: n,
  settled: 100,
  transferred: 10,
});
test("09시 예약과 동시에 온 지금 조회는 한 키를 쓰고 재전송은 멱등이며 다른 결과는 거절한다", async () => {
  const f = setup(), k = randomUUID();
  assert.equal(scheduleDay(t0 - 1), null);
  assert.equal(scheduleDay(t0), "2026-11-30");
  const [one, two] = await Promise.all([
    f.balance.refresh(f.owner, "live", k),
    f.balance.refresh(f.owner, "live", k),
  ]);
  assert.equal(one.id, two.id);
  assert.equal((await f.balance.claim("live")).id, one.id);
  assert.equal((await f.balance.claim("live")).id, null);
  const upload = { merchant, environment: "live" as const, id: one.id, result: good(0, t0 + 299950) };
  await f.balance.save(upload);
  await f.balance.save(upload);
  assert.equal((await f.balance.refresh(f.owner, "live", randomUUID())).id, one.id);
  assert.equal(f.rows(paypleChecks).length, 1);
  await assert.rejects(f.balance.save({ ...upload, result: good(99, t0) }), { status: 409 });
  assert.equal((await f.balance.summary("live")).success?.balance, 0);
});
test("지연 응답·오류가 최신 성공 잔액·경고를 덮지 않고 부족·주의·회복은 한 번만 보낸다", async () => {
  const f = setup();
  async function save(result: HubResult, environment: "test" | "live" = "live") {
    const { id } = await f.balance.refresh(f.owner, environment, randomUUID());
    await f.balance.save({ merchant, environment, id, result });
  }
  await save(good(100, t0));
  await save(good(5, t0 + 1000));
  await save(good(4, t0 + 2000));
  await save(good(-1, t0 + 3000));
  await save(good(-2, t0 + 4000));
  await save(good(100, t0 + 1500));
  await save({ ok: false, code: "T1004", startedAt: iso(t0 + 5000), checkedAt: iso(t0 + 5100) });
  const view = await f.balance.summary("live");
  assert.equal(view.status, "조회 실패");
  assert.equal(view.success?.balance, -2);
  await save(good(20, t0 + 6000));
  await save(good(20, t0 + 7000));
  await save(good(-1000, t0 + 10000), "test");
  assert.deepEqual(f.rows(paypleAlerts).map((r) => r.kind), ["warning", "negative", "recovered"]);
  assert.equal((await f.balance.summary("live")).success?.balance, 20);
  assert.equal(balanceView(view.last, view.success, t0 + 86400000 + 4001).stale, true);
  assert.equal(balanceView(null, null, t0).success, null);
});
test("대표만 신청하며 미승인·반려·철회는 시작할 수 없고 자기승인에는 사유가 필요하다", async () => {
  const f = setup();
  await assert.rejects(f.withdrawals.submit(f.member, f.input), { status: 403 });
  const { id } = await f.withdrawals.submit(f.owner, f.input);
  assert.equal((await f.withdrawals.submit(f.owner, f.input)).id, id);
  await assert.rejects(f.withdrawals.action(id, f.owner, "start", 1), { status: 409 });
  await assert.rejects(f.withdrawals.decide(id, f.owner, "approve", { expectedVersion: 1 }), { status: 400 });
  await f.withdrawals.decide(id, f.owner, "reject", { expectedVersion: 1, reason: "금액 오류" });
  await assert.rejects(f.withdrawals.action(id, f.owner, "start", 1), { status: 409 });
  const next = await f.withdrawals.submit(f.owner, { ...f.input, requestKey: randomUUID() }, {
    id,
    expectedVersion: 1,
  });
  await f.withdrawals.action(next.id, f.owner, "withdraw", 2);
  await assert.rejects(f.withdrawals.action(next.id, f.owner, "start", 2), { status: 409 });
});
test("금액 변경은 새 결재를 요구하고 1B 슬랙 버튼은 지정 DM에서만 출금 결재를 기록한다", async () => {
  const f = setup();
  const { id } = await f.withdrawals.submit(f.owner, f.input);
  const old = f.rows(erpApprovals)[0];
  Object.assign(old, {
    slackTeamId: "T1",
    slackDmChannel: "D2",
    slackDmTs: "3.4",
    slackRecipientId: "U12345678",
  });
  const click = { slackUserId: "U12345678", team: "T1", channel: "D2", ts: "3.4", expectedVersion: 1 };
  const service = new BillingService(f.db, { bolta: () => assert.fail("볼타 호출 금지") } as never);
  await assert.rejects(service.slackInteraction(id, f.owner, { ...click, channel: "D3" }), { status: 403 });
  assert.ok("withdrawal" in (await service.slackInteraction(id, f.owner, click)));
  await service.decide(
    id,
    f.owner,
    "approve",
    { expectedVersion: 1, reconfirmed: true, reason: "내용 확인" },
    click,
  );
  const next = await f.withdrawals.submit(f.owner, { ...f.input, amount: 6000, requestKey: randomUUID() }, {
    id,
    expectedVersion: 1,
  });
  await assert.rejects(f.withdrawals.action(id, f.owner, "start", 1), { status: 409 });
  await assert.rejects(f.withdrawals.action(next.id, f.owner, "start", 2), { status: 409 });
  await f.withdrawals.decide(next.id, f.owner, "approve", {
    expectedVersion: 2,
    reconfirmed: true,
    reason: "금액 확인",
  });
  await assert.rejects(f.withdrawals.action(next.id, f.member, "start", 2), { status: 403 });
  const attempts = await Promise.allSettled([
    f.withdrawals.action(next.id, f.owner, "start", 2),
    f.withdrawals.action(next.id, f.owner, "start", 2),
  ]);
  assert.ok(attempts.every((a) => a.status === "fulfilled"));
  assert.equal(f.rows(erpActivity).filter((r) => r.note?.includes("관리자 작업 시작")).length, 1);
  assert.deepEqual(f.rows(erpApprovals).map((a) => a.state), ["closed", "consumed"]);
  assert.equal(f.rows(paypleWithdrawals)[0].manualRef, null);
});
test("완료 증거와 국민은행의 확정 칸·계좌·실지급액·날짜가 유일하게 맞을 때만 후보가 되며 중복은 대표 확정을 막고 미수는 그대로다", async () => {
  const f = setup(), { id } = await f.withdrawals.submit(f.owner, f.input);
  await f.withdrawals.decide(id, f.owner, "approve", {
    expectedVersion: 1,
    reconfirmed: true,
    reason: "재확인",
  });
  await f.withdrawals.action(id, f.owner, "start", 1);
  const row = {
    id: randomUUID(),
    direction: "in",
    accountAlias: "주거래",
    amount: 4900,
    tradedOn: "2026-12-02",
    memoMasked: "심다AB12",
    partyLabel: "페이플",
    autoBlocked: false,
    version: 1,
  };
  f.rows(erpBills).push({ id: randomUUID(), total: 4900, paymentVersion: 1 });
  f.rows(erpBankTransactions).push(
    row,
    ...[
      { memoMasked: null, partyLabel: "심다AB12" },
      { amount: 5000 },
      { tradedOn: "2026-12-08" },
      { accountAlias: "기타" },
    ].map((p) => ({ ...row, ...p, id: randomUUID() })),
  );
  const v = { expectedVersion: 1, completedAt: iso(t0 + 10000), netWon: 4900, manualRef: "REF-1" };
  await f.withdrawals.record(id, f.owner, v);
  const proof = f.rows(paypleWithdrawals)[0];
  assert.equal(proof.candidateBankId, row.id);
  assert.equal(proof.bankId, null);
  assert.ok(f.rows(erpBankTransactions).every((r) => !r.nonBillReason && !r.autoBlocked && r.version === 1));
  assert.equal(f.rows(erpBillBankMatches).length, 0);
  assert.equal(f.rows(erpBills)[0].paymentVersion, 1);
  const payments = new PaymentService(f.db);
  const command = {
    requestKey: randomUUID(),
    bankId: row.id,
    bankVersion: 1,
    reason: "payple_withdrawal" as const,
    withdrawalId: proof.id,
  };
  await assert.rejects(payments.classify(f.member, command), { status: 403 });
  await assert.rejects(payments.classify(f.owner, { ...command, withdrawalId: randomUUID() }), {
    status: 409,
  });
  f.rows(erpBankTransactions).push({ ...row, id: randomUUID() });
  await assert.rejects(payments.classify(f.owner, command), { status: 409 });
  await f.db.transaction((tx) => reconcilePayple(tx, [f.input.printContent]));
  assert.equal(f.rows(paypleWithdrawals)[0].candidateBankId, null);
  assert.ok(f.rows(erpBankTransactions).every((r) => !r.nonBillReason && r.version === 1));
  assert.equal(f.rows(erpActivity).filter((r) => r.entity === "bank_transaction").length, 0);
  assert.deepEqual(bankWindow("2026-12-04T08:00:00Z"), { first: "2026-12-04", last: "2026-12-09" });
});
test("ERP 서버와 99 서버 소스에는 페이플 이체 요청·실행 호출이 없다", async () => {
  const files = (await readdir("server", { recursive: true })).filter((p) =>
    p.endsWith(".ts") && !p.endsWith(".test.ts")
  );
  for (const p of files) {
    const src = await readFile(join("server", p), "utf8");
    assert.doesNotMatch(src, /\/transfer\/(?:request|execute)/, p);
    if (p !== "slack/payple-hub.ts") {
      assert.doesNotMatch(src, /(?:demo)?hub\.payple\.kr|PAYPLE_HUB_CUST_KEY/, p);
    }
  }
});

test("완료 기록 뒤에 도착한 입금은 은행 칸 검증 후 후보로 표시하고 대표가 확정·해제한 짝은 다시 확정하지 않는다", async () => {
  const f = setup(),
    payments = new PaymentService(f.db),
    { id } = await f.withdrawals.submit(f.owner, f.input);
  await f.withdrawals.decide(id, f.owner, "approve", {
    expectedVersion: 1,
    reason: "확인",
    reconfirmed: true,
  });
  await f.withdrawals.action(id, f.owner, "start", 1);
  await f.withdrawals.record(id, f.owner, {
    expectedVersion: 1,
    manualRef: "LATER",
    netWon: 5000,
    completedAt: iso(t0 + 1000),
  });
  f.rows(paypleSettings)[0].bankField = null;
  const bankId = randomUUID();
  f.rows(erpBankTransactions).push({
    id: bankId,
    tradedOn: "2026-11-30",
    direction: "in",
    amount: 5000,
    memoMasked: "심다AB12",
    accountAlias: "주거래",
    version: 1,
    autoBlocked: false,
  });
  await f.db.transaction((tx) => reconcilePayple(tx, ["심다AB12"]));
  assert.equal(f.rows(paypleWithdrawals)[0].bankId, null);
  await f.withdrawals.configure(f.owner, { bankField: "memo", threshold: 0 });
  assert.equal(f.rows(paypleWithdrawals)[0].candidateBankId, bankId);
  assert.equal(f.rows(paypleWithdrawals)[0].bankId, null);
  assert.ok(!f.rows(erpBankTransactions)[0].nonBillReason);
  await f.withdrawals.configure(f.owner, { bankField: null, threshold: 0 });
  assert.equal(f.rows(paypleWithdrawals)[0].candidateBankId, null);
  await f.withdrawals.configure(f.owner, { bankField: "memo", threshold: 0 });
  const confirm = {
    requestKey: randomUUID(),
    bankId,
    bankVersion: 1,
    reason: "payple_withdrawal" as const,
    withdrawalId: f.rows(paypleWithdrawals)[0].id,
  };
  await payments.classify(f.owner, confirm);
  await payments.classify(f.owner, confirm);
  assert.equal(f.rows(paypleWithdrawals)[0].bankId, bankId);
  assert.equal(f.rows(paypleWithdrawals)[0].candidateBankId, null);
  assert.equal(f.rows(erpBankTransactions)[0].nonBillReason, "payple_withdrawal");
  assert.equal(
    f.rows(erpActivity).filter((r) => r.note === "non_bill_payple_withdrawal" && r.staffId === f.owner)
      .length,
    1,
  );
  assert.equal(f.rows(erpBillBankMatches).length, 0);
  const command = { requestKey: randomUUID(), bankId, bankVersion: 2, reason: null };
  await assert.rejects(payments.classify(f.member, command), { status: 403 });
  await payments.classify(f.owner, command);
  await f.db.transaction((tx) => reconcilePayple(tx, ["심다AB12"]));
  assert.equal(f.rows(erpBankTransactions)[0].nonBillReason, null);
  assert.equal(f.rows(paypleWithdrawals)[0].bankId, null);
  assert.ok(f.rows(paypleWithdrawals)[0].unlinkedAt);
});

test("운영 급락은 마지막 확인 잔액을 유지하고 대표가 최신 조회를 확인한 뒤에만 부족을 통지한다", async () => {
  const f = setup();
  await f.withdrawals.configure(f.owner, {
    threshold: 10,
    bankField: "memo",
    dropWon: 1000,
    dropPercent: 50,
  });
  async function save(n: number, offset: number, environment: "test" | "live" = "live") {
    const { id } = await f.balance.refresh(f.owner, environment, randomUUID());
    const upload = { environment, merchant, id, result: good(n, t0 + offset) };
    await f.balance.save(upload);
    await f.balance.save(upload);
    return id;
  }
  await save(10000, 0);
  const first = await save(-3000, 1000);
  const newest = await save(-3001, 2000);
  await save(-9999, 2000);
  await save(0, 1500);
  await save(10000, 2000, "test");
  await save(-30000, 3000, "test");
  const view = await f.balance.summary("live");
  assert.equal(view.status, "확인 필요");
  assert.equal(view.success?.balance, 10000);
  assert.equal(view.review?.id, newest);
  assert.equal(view.review?.result.balance, -3001);
  assert.equal(view.dropWon, 1000);
  assert.equal(view.dropPercent, 50);
  assert.equal((await f.balance.summary("test")).review, null);
  assert.deepEqual(f.rows(paypleAlerts).map((r) => [r.kind, r.staffId]), [["review", f.owner]]);
  assert.equal(f.rows(paypleSettings)[0].band, "normal");
  await assert.rejects(f.balance.confirmReview(f.member, newest), { status: 403 });
  await assert.rejects(f.balance.confirmReview(f.owner, first), { status: 409 });
  await f.balance.confirmReview(f.owner, newest);
  await f.balance.confirmReview(f.owner, newest);
  const resolved = await f.balance.summary("live");
  assert.equal(resolved.review, null);
  assert.equal(resolved.success?.balance, -3001);
  assert.equal(f.rows(paypleChecks).find((r) => r.id === newest)?.reviewedBy, f.owner);
  assert.ok(f.rows(paypleAlerts).find((r) => r.kind === "review")?.cancelledAt);
  assert.deepEqual(f.rows(paypleAlerts).map((r) => r.kind), ["review", "negative"]);
  await save(10000, 4000);
  assert.deepEqual(f.rows(paypleAlerts).map((r) => r.kind), ["review", "negative", "recovered"]);
});

test("급락은 금액과 직전 잔액 절댓값 대비 비율을 모두 초과할 때 확인하고 정상 재조회는 요청을 해제한다", async () => {
  assert.equal(abnormalDrop(10000, 5000, 100, 50), false);
  assert.equal(abnormalDrop(10000, 4000, 6000, 50), false);
  assert.equal(abnormalDrop(0, -101, 100, 50), true);
  assert.equal(abnormalDrop(-100, -160, 50, 50), true);
  assert.equal(
    abnormalDrop(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 100),
    true,
  );
  const f = setup();
  for (const [i, value] of [2000001, 0, 2000000].entries()) {
    const { id } = await f.balance.refresh(f.owner, "live", randomUUID());
    await f.balance.save({ id, merchant, environment: "live", result: good(value, t0 + i * 1000) });
  }
  assert.equal((await f.balance.summary("live")).success?.balance, 2000000);
  assert.equal((await f.balance.summary("live")).review, null);
  assert.equal(f.rows(paypleAlerts).length, 1);
  assert.ok(f.rows(paypleAlerts)[0].cancelledAt);
});

test("09시 실패는 5분·15분 뒤 재시도하고 재시작해도 하루 3회까지만 자동 조회한다", async () => {
  const f = setup();
  let now = t0, balance = new PaypleBalance(f.db, () => now);
  const failed = (id: string) =>
    balance.save({
      id,
      environment: "live",
      merchant,
      result: {
        ok: false,
        code: "T1004",
        startedAt: iso(now),
        checkedAt: iso(now),
      },
    });
  const claim = async () => {
    const { id } = await balance.claim("live");
    assert.ok(id);
    return id;
  };
  const first = await claim();
  await failed(first);
  now += 299999;
  assert.equal((await balance.claim("live")).id, null);
  now++;
  balance = new PaypleBalance(f.db, () => now);
  const second = await claim();
  assert.notEqual(second, first);
  await failed(second);
  now += 899999;
  assert.equal((await balance.claim("live")).id, null);
  now++;
  const third = await claim();
  await failed(third);
  now += 3600000;
  assert.equal((await balance.claim("live")).id, null);
  assert.deepEqual(f.rows(paypleChecks).map((r) => r.dailyAttempt), [1, 2, 3]);
  const manual = await balance.refresh(f.owner, "live", randomUUID());
  assert.equal(await claim(), manual.id);
  await failed(manual.id);
  now = t0 + 86400000;
  const next = await claim();
  assert.equal(f.rows(paypleChecks).find((r) => r.id === next)?.dailyAttempt, 1);
});

test("실패 후 대기 중인 수동 조회와 정시 재시도는 합쳐지고 성공하면 그날 예약이 끝난다", async () => {
  const f = setup();
  let now = t0;
  const balance = new PaypleBalance(f.db, () => now);
  const first = await balance.claim("live");
  await balance.save({
    merchant,
    environment: "live",
    id: first.id!,
    result: {
      ok: false,
      code: "NOT_CONNECTED",
      startedAt: iso(now),
      checkedAt: iso(now),
    },
  });
  const manual = await balance.refresh(f.owner, "live", randomUUID());
  assert.notEqual(manual.id, first.id);
  now += 300000;
  assert.equal((await balance.claim("live")).id, manual.id);
  await balance.save({ merchant, environment: "live", id: manual.id, result: good(300, now) });
  now += 3600000;
  assert.equal((await balance.claim("live")).id, null);
  assert.deepEqual(f.rows(paypleChecks).map((r) => r.dailyAttempt), [1, 2]);
});

test("스냅숏 결과 금액은 운영 SQL과 업로드 양쪽에서 원 단위 정수만 허용한다", async () => {
  const sql = await readFile("docs/erp/PHASE1C-04.sql", "utf8");
  const sample = good(-1, t0);
  assert.equal(hubResult.safeParse(sample).success, true);
  for (const key of ["balance", "settled", "transferred"]) {
    assert.ok(
      sql.includes("(result->>'" + key + "')::numeric=trunc((result->>'" + key + "')::numeric)"),
      key,
    );
    assert.ok(
      sql.includes(
        "(result->>'" + key + "')::numeric BETWEEN " + (key === "balance" ? "-9007199254740991" : "0") +
          " AND 9007199254740991",
      ),
      key,
    );
    for (const invalid of [0.5, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      assert.equal(hubResult.safeParse({ ...sample, [key]: invalid }).success, false, key);
    }
  }
});

test("꺼내기 결과 양식은 신청 금액이 있어도 실지급액을 비워 두고 필수 입력을 받는다", async (t) => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { PayplePage } = await import("../../client/src/erp/Payple");
  const cache = new QueryClient();
  const id = randomUUID();
  cache.setQueryData(["payple/withdrawals/" + id], {
    id,
    state: "consumed",
    requestedAt: iso(t0),
    snapshot: { merchant, environment: "live", amount: 5000, printContent: "심다AB12", version: 1 },
    row: {},
  });
  // The tsx runner uses the classic JSX runtime for the existing ERP components.
  t.mock.method(console, "error", (...args: unknown[]) => {
    if (!String(args[0]).includes("useLayoutEffect does nothing on the server")) throw Error(String(args[0]));
  });
  const previousReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  Object.defineProperty(globalThis, "React", { value: React, configurable: true });
  try {
    const html = renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: cache },
        React.createElement(PayplePage, { id, staffId: randomUUID() }),
      ),
    );
    assert.match(html, /5,000원/);
    const field = html.match(/실지급액\(원\)(<input[^>]+>)/)?.[1] ?? "";
    assert.match(field, /required=""/);
    assert.match(field, /value=""/);
  } finally {
    if (previousReact) Object.defineProperty(globalThis, "React", previousReact);
    else Reflect.deleteProperty(globalThis, "React");
    cache.clear();
  }
  const completed = { expectedVersion: 1, manualRef: "R1", completedAt: iso(t0) };
  assert.equal(completionInput.safeParse({ ...completed, netWon: Number("") }).success, false);
  assert.equal(completionInput.safeParse({ ...completed, netWon: 4900 }).success, true);
});

test("직원의 실제 은행 미리보기·가져오기 경로는 정확 일치를 후보로 남기며 미수·은행 분류를 잠그지 않는다", async () => {
  const f = setup();
  f.rows(paypleWithdrawals).push({
    id: randomUUID(),
    environment: "live",
    manualRef: "REF-IMPORT",
    completedAt: iso(t0),
    printContent: "심다AB12",
    accountAlias: "주거래",
    netWon: 4900,
  });
  const importer = new BankStore(f.db, () => "fixture-preview-only").imports;
  const staff = { id: f.member, role: "member" as const };
  const data = {
    alias: "주거래",
    kind: "paste",
    requestKey: randomUUID(),
    content: "날짜,입금액,입금자명,메모\n2026-11-30,4900,페이플,심다AB12",
  };
  const preview = await importer.preview(staff, data, "session");
  assert.ok(preview.token, preview.issues.join(" / "));
  await importer.confirm(staff, data, "session", preview.token);
  assert.equal(f.rows(erpBankImports)[0].confirmedBy, f.member);
  const [row] = f.rows(erpBankTransactions);
  assert.equal(row.nonBillReason, null);
  assert.equal(row.version, 1);
  assert.equal(row.autoBlocked, false);
  assert.equal(f.rows(paypleWithdrawals)[0].candidateBankId, row.id);
  assert.ok(!f.rows(paypleWithdrawals)[0].bankId);
  assert.equal(f.rows(erpBillBankMatches).length, 0);
});
