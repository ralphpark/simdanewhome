import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  erpActivity,
  erpBankImports as batches,
  erpBankPayerAliases as aliases,
  erpBankTransactions as bank,
  erpBillBankMatches as matches,
  erpBills as bills,
  erpClients as clients,
  erpPaymentSettings as settings,
  erpStaff as staff,
} from "../../shared/erp-schema";
import { ErpStoreError } from "./error";
import { autoMatch, PaymentService } from "./payment-ledger";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { financeReport } from "./payment-rules";
function setup() {
  const f = fixtureDatabase(),
    svc = new PaymentService(f.db),
    member = randomUUID(),
    owner = randomUUID(),
    clientId = randomUUID(),
    batchId = randomUUID();
  f.rows(staff).push({ id: owner, name: "가상대표", role: "owner", active: true }, {
    id: member,
    name: "가상직원",
    role: "member",
    active: true,
  });
  f.rows(clients).push({
    id: clientId,
    name: "시험정원",
    legalName: "시험정원",
    payerNames: "시험정원",
    representative: "가상대표",
  });
  f.rows(settings).push({
    id: 1,
    startOn: "2099-04-01",
    autoEnabled: false,
    feeLimitWon: 1000,
    partnerPhrases: ["가상정산사"],
    version: 1,
  });
  f.rows(batches).push({ id: batchId, periodTo: "2099-04-30", inputKind: "sheet" });
  function bill(amount: number, extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    f.rows(bills).push({
      id,
      billNo: "ERP-" + (f.rows(bills).length + 1),
      clientId,
      status: "issued",
      paymentVersion: 1,
      contentVersion: 1,
      supplyMonth: "2099-04-01",
      writtenOn: "2099-04-01",
      totalAmount: amount,
      supplyAmount: amount,
      taxType: "TAX_FREE",
      sourceId: null,
      ...extra,
    });
    return id;
  }
  function receipt(amount: number, extra: Record<string, unknown> = {}) {
    const id = randomUUID();
    f.rows(bank).push({
      id,
      amount,
      tradedOn: "2099-04-30",
      importId: batchId,
      version: 1,
      partyLabel: "시험정원",
      memoMasked: null,
      occurrence: 1,
      direction: "in",
      autoBlocked: false,
      payerAliasId: null,
      correctsId: null,
      nonBillReason: null,
      ...extra,
    });
    return id;
  }
  function line(id: string, amount: number, fee = 0) {
    return {
      billId: id,
      amount,
      fee,
      paymentVersion: f.rows(bills).find((b) => b.id === id)!.paymentVersion,
      contentVersion: 1,
    };
  }
  function command(id: string, lines: ReturnType<typeof line>[]) {
    return {
      requestKey: randomUUID(),
      bankId: id,
      bankVersion: f.rows(bank).find((b) => b.id === id)!.version,
      lines,
    };
  }
  return { ...f, svc, clientId, owner, member, batchId, bill, receipt, line, command };
}
test("부분 입금 두 건과 수수료를 따로 합산하고 연결 해제 후 금액을 복원한다", async () => {
  const f = setup(), b = f.bill(10000), one = f.receipt(4000), two = f.receipt(5500);
  const cmd = f.command(one, [f.line(b, 4000)]);
  const saved = await f.svc.confirm(f.member, cmd);
  assert.deepEqual(await f.svc.confirm(f.member, cmd), saved);
  assert.equal((await f.svc.finance("2099-04")).total, 6000);
  assert.equal((await f.svc.detail(two, "member", "")).proposals[0].feeCandidate, 500);
  const second = await f.svc.confirm(f.member, f.command(two, [f.line(b, 5500, 500)]));
  const report = await f.svc.finance("2099-04");
  assert.equal(report.total, 0);
  assert.equal(report.clients[0].total, 0);
  assert.equal((await f.svc.detail(two, "member", "")).bank.state, "수동 연결");
  await f.svc.release(f.member, {
    requestKey: randomUUID(),
    matchId: second.ids[0],
    bankId: two,
    bankVersion: 2,
    paymentVersion: 3,
    reason: "wrong_amount",
  });
  assert.equal((await f.svc.finance("2099-04")).total, 6000);
  assert.equal((await f.svc.detail(two, "member", "")).bank.remaining, 5500);
  assert.equal(f.rows(matches).length, 2);
  assert.ok(f.rows(matches)[1].releasedAt);
});
test("한 입금을 여러 청구로 배분하며 초과 배분·수수료이면 전체를 되돌린다", async () => {
  const f = setup(), a = f.bill(4000), b = f.bill(6500), d = f.receipt(10000);
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(a, 4000), f.line(b, 6000, 501)])), {
    status: 409,
  });
  assert.equal(f.rows(matches).length, 0);
  assert.equal(f.rows(erpActivity).length, 0);
  await f.svc.confirm(f.member, f.command(d, [f.line(a, 4000), f.line(b, 6000)]));
  assert.equal((await f.svc.finance("2099-04")).total, 500);
  assert.equal((await f.svc.detail(d, "member", "")).bank.remaining, 0);
});
test("다른 요청 키의 동시 확정 1회, 재사용한 키로 내용 변경·다른 직원 재전송 거절", async () => {
  const f = setup(),
    d = f.receipt(1300),
    b = f.bill(1300),
    cmd = f.command(d, [f.line(b, 1300)]),
    second = { ...cmd, requestKey: randomUUID() };
  const result = await Promise.allSettled([f.svc.confirm(f.member, cmd), f.svc.confirm(f.member, second)]);
  assert.deepEqual(result.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.equal(f.rows(matches).length, 1);
  await assert.rejects(f.svc.confirm(f.owner, cmd), { status: 409 });
  await assert.rejects(f.svc.confirm(f.member, { ...cmd, lines: [f.line(b, 12)] }), { status: 409 });
});
test("최초 은행 자료 이전과 노션 이력은 대표가 대조하기 전까지 공급월 미수에 포함되지 않는다", async () => {
  const f = setup(), a = f.bill(1000, { writtenOn: "2099-03-31" });
  f.bill(500, { sourceId: "notion-fixture" });
  f.bill(900, { status: "approved" });
  f.bill(700, { status: "cancelled" });
  f.bill(600, { status: "review" });
  let r = await f.svc.finance("2099-04");
  assert.equal(r.total, null);
  assert.equal(r.historical, 2);
  assert.equal(r.unissued, 1);
  assert.equal(r.cancelled, 1);
  assert.equal(r.review, 1);
  await assert.rejects(f.svc.checkHistory(f.member, a, { requestKey: randomUUID(), paymentVersion: 1 }), {
    status: 403,
  });
  await f.svc.checkHistory(f.owner, a, { requestKey: randomUUID(), paymentVersion: 1 });
  r = await f.svc.finance("2099-04", f.clientId);
  assert.equal(r.total, 1000);
  assert.equal(r.historical, 1);
  assert.equal((await f.svc.finance("2099-05")).total, 0);
  assert.equal(financeReport([], [], [], null, null, "2099-05").total, null);
});
test("청구 아님은 대표만 확정·해제하고 활성 배분은 분류를 차단한다", async () => {
  const f = setup(),
    d = f.receipt(3000),
    b = f.bill(3000),
    cmd = { requestKey: randomUUID(), bankId: d, bankVersion: 1, reason: "internal" as const };
  await assert.rejects(f.svc.classify(f.member, cmd), { status: 403 });
  await f.svc.classify(f.owner, cmd);
  assert.equal((await f.svc.detail(d, "member", "")).bank.state, "청구 아님");
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(b, 3000)])), { status: 409 });
  await f.svc.classify(f.owner, { ...cmd, requestKey: randomUUID(), bankVersion: 2, reason: null });
  await f.svc.confirm(f.member, f.command(d, [f.line(b, 3000)]));
  await assert.rejects(f.svc.classify(f.owner, { ...cmd, requestKey: randomUUID(), bankVersion: 4 }), {
    status: 409,
  });
});
test("월 순서의 유일 조합만 제안하고 같은 금액의 다른 조합 또는 같은 달 동순위는 수동 선택한다", async () => {
  const f = setup(),
    d = f.receipt(8000),
    a = f.bill(3000, { supplyMonth: "2099-02-01" }),
    b = f.bill(5000, { supplyMonth: "2099-03-01" });
  assert.deepEqual((await f.svc.detail(d, "member", "")).proposals.find((p) => p.billIds.length > 1)?.billIds, [
    a,
    b,
  ]);
  const c = f.bill(8000);
  assert.ok(!(await f.svc.detail(d, "member", "")).proposals.some((p) => p.billIds.length > 1));
  f.rows(bills).find((r) => r.id === c)!.status = "draft";
  f.rows(bills).find((r) => r.id === b)!.supplyMonth = "2099-02-01";
  assert.ok(!(await f.svc.detail(d, "member", "")).proposals.some((p) => p.billIds.length > 1));
});
test("환불은 대표에게 기존 동액 배분의 해제 후보만 보여 준다", async () => {
  const f = setup(), b = f.bill(1500), d = f.receipt(1500), out = f.receipt(1500, { direction: "out" });
  const { ids } = await f.svc.confirm(f.member, f.command(d, [f.line(b, 1500)]));
  await assert.rejects(f.svc.detail(out, "member", ""), { status: 403 });
  const detail = await f.svc.detail(out, "owner", "");
  assert.deepEqual(detail.refunds.map((x) => x.link.id), ids);
  assert.equal((await f.svc.finance("2099-04")).total, 0);
  const cmd = {
    requestKey: randomUUID(),
    bankId: d,
    bankVersion: 2,
    matchId: ids[0],
    paymentVersion: 2,
    reason: "refund" as const,
  };
  await assert.rejects(f.svc.release(f.member, cmd), { status: 403 });
  await f.svc.release(f.owner, cmd);
  assert.equal((await f.svc.finance("2099-04")).total, 1500);
});
test("기본은 제안만, 최초 자료 대조 후 대표가 켜도 이름·금액만으로 자동 확정하지 않는다", async () => {
  const f = setup();
  f.bill(8500);
  const d = f.receipt(8500, { memoMasked: "거래 ERP-1 확인" });
  assert.equal((await f.svc.detail(d, "member", "")).proposals[0].autoEvidence, "bill_number");
  assert.equal((await autoMatch(f.db, { batchId: f.batchId })).count, 0);
  const cfg = { version: 1, autoEnabled: true, partnerPhrases: [] };
  await assert.rejects(f.svc.configure(f.member, cfg), { status: 403 });
  await f.svc.configure(f.owner, cfg);
  f.rows(bank)[0].memoMasked = "거래 ERP-11, ERP-1-A";
  assert.equal((await autoMatch(f.db, { batchId: f.batchId })).count, 0);
  f.rows(bank)[0].memoMasked = "확인 (ERP-1)";
  assert.equal((await autoMatch(f.db, { batchId: f.batchId })).count, 1);
  assert.equal((await f.svc.detail(d, "member", "")).bank.state, "자동 연결");
  assert.equal(f.rows(matches)[0].evidence, "bill_number");
  assert.equal((await f.svc.sweep(f.owner)).count, 0);
});
test("은행에서 식별한 검증된 고정 상대 별칭과 거래처가 모두 맞을 때만 자동 확정한다", async () => {
  const f = setup(), a = randomUUID();
  f.rows(settings)[0].autoEnabled = true;
  f.bill(5500);
  f.receipt(5500, { payerAliasId: a });
  assert.equal((await autoMatch(f.db, {})).count, 0);
  f.rows(aliases).push({ id: a, clientId: f.clientId, disabledAt: null });
  assert.equal((await autoMatch(f.db, {})).count, 1);
  assert.equal(f.rows(matches)[0].evidence, "verified_payer_alias");
});
test("페이플·파트너, 개인 이름, 10자 잘림, 법인 표기 생략, 기간 밖, 충돌, 경쟁 입금은 자동 금지", async () => {
  for (
    const kind of [
      "페이플",
      "자사상호",
      "파트너",
      "개인",
      "잘림",
      "법인",
      "날짜",
      "충돌",
      "동액",
      "캡처",
      "경쟁청구",
    ]
  ) {
    const f = setup();
    f.rows(settings)[0].autoEnabled = true;
    f.bill(3000);
    const d = f.receipt(3000, { memoMasked: "ERP-1" });
    const r = f.rows(bank)[0], c = f.rows(clients)[0];
    if (kind === "페이플") r.memoMasked = "ERP-1 페이플";
    if (kind === "자사상호") r.memoMasked = "(주)에스아이엠지오 ERP-1";
    if (kind === "파트너") r.partyLabel = "가상정산사";
    if (kind === "개인") r.partyLabel = c.payerNames = c.representative;
    if (kind === "잘림") r.partyLabel = c.payerNames = "가나다라마바사아자차";
    if (kind === "법인") c.legalName = "(주)시험정원";
    if (kind === "날짜") r.tradedOn = "2099-05-02";
    if (kind === "충돌") r.autoBlocked = true;
    if (kind === "동액") f.receipt(3000);
    if (kind === "캡처") f.rows(batches)[0].inputKind = "image";
    if (kind === "경쟁청구") f.bill(3000);
    if (kind === "페이플" || kind === "자사상호" || kind === "파트너") {
      assert.equal((await f.svc.detail(d, "member", "")).proposals.length, 0);
      await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(f.rows(bills)[0].id, 3000)])), {
        status: 403,
      });
    }
    assert.equal((await autoMatch(f.db, {})).count, 0, kind);
  }
});
test("입금자명은 등록한 쉼표 단위 전체 표기를 확인하고 가운데점·대소문자를 자동 증거로 바꾸지 않는다", async () => {
  const f = setup();
  f.rows(settings)[0].autoEnabled = true;
  f.rows(clients)[0].payerNames = "가상·시험정원, TEST";
  f.bill(2600);
  f.receipt(2600, { memoMasked: "ERP-1" });
  assert.equal((await autoMatch(f.db, {})).count, 0);
  f.rows(bank)[0].partyLabel = "test";
  assert.equal((await autoMatch(f.db, {})).count, 0);
  f.rows(bank)[0].partyLabel = "TEST";
  assert.equal((await autoMatch(f.db, {})).count, 1);
});

test("10만원 입금에서 1원과 수수료 99,999원으로 청구를 닫는 요청은 409이고 미수·미배분액을 보존한다", async () => {
  const f = setup(), d = f.receipt(100000), a = f.bill(100000), b = f.bill(99999);
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(a, 1, 99999)])), { status: 409 });
  assert.equal((await f.svc.detail(d, "member", "")).bank.remaining, 100000);
  assert.equal((await f.svc.finance("2099-04")).total, 199999);
  assert.equal(f.rows(matches).length, 0);
  await f.svc.confirm(f.member, f.command(d, [f.line(b, 99999)]));
  assert.equal((await f.svc.bill(a)).remaining, 100000);
});

test("수수료는 한 청구로 보내는 남은 실입금 전액과 설정 한도·청구 부족분을 함께 검사한다", async () => {
  const f = setup(), d = f.receipt(10000), a = f.bill(10000), b = f.bill(10500);
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(a, 9999, 1)])), { status: 409 });
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(a, 100), f.line(b, 9900, 1)])), {
    status: 409,
  });
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(b, 10000, 501)])), { status: 409 });
  const cfg = { version: 1, autoEnabled: false, partnerPhrases: [], feeLimitWon: 200 };
  await assert.rejects(f.svc.configure(f.member, cfg), { status: 403 });
  await f.svc.configure(f.owner, cfg);
  const detail = await f.svc.detail(d, "member", "");
  assert.equal(detail.feeLimitWon, 200);
  assert.equal(detail.proposals.find((p) => p.billIds[0] === b)?.feeCandidate, 0);
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(b, 10000, 201)])), { status: 409 });
  assert.equal(f.rows(matches).length, 0);
  await f.svc.confirm(f.member, f.command(d, [f.line(b, 10000, 200)]));
  assert.equal((await f.svc.bill(b)).remaining, 300);
});

test("수수료 연결이 활성인 동안 다른 연결 해제로 생긴 미배분액도 재배분할 수 없다", async () => {
  const f = setup(), d = f.receipt(10000), a = f.bill(4000), b = f.bill(6500), c = f.bill(4000);
  const first = await f.svc.confirm(f.member, f.command(d, [f.line(a, 4000)]));
  const last = await f.svc.confirm(f.member, f.command(d, [f.line(b, 6000, 500)]));
  await f.svc.release(f.member, {
    bankId: d,
    bankVersion: 3,
    matchId: first.ids[0],
    requestKey: randomUUID(),
    paymentVersion: 2,
    reason: "wrong_bill",
  });
  const detail = await f.svc.detail(d, "member", "");
  assert.equal(detail.bank.remaining, 4000);
  assert.deepEqual(detail.choices, []);
  assert.deepEqual(detail.proposals, []);
  await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(c, 4000)])), { status: 409 });
  await f.svc.release(f.member, {
    bankId: d,
    bankVersion: 4,
    matchId: last.ids[0],
    requestKey: randomUUID(),
    paymentVersion: 2,
    reason: "wrong_amount",
  });
  assert.equal((await f.svc.detail(d, "member", "")).bank.remaining, 10000);
  await f.svc.confirm(f.member, f.command(d, [f.line(c, 4000)]));
});

test("페이플·상호·파트너 입금은 직원에게 확인 대상으로 남고 대표는 제안 없이 수동 확정한다", async () => {
  for (const marker of ["페이플", "에스아이엠지오", "가상정산사"]) {
    const f = setup(), b = f.bill(8000), d = f.receipt(8000, { memoMasked: marker + " ERP-1" });
    f.rows(settings)[0].autoEnabled = true;
    const member = await f.svc.detail(d, "member", ""), owner = await f.svc.detail(d, "owner", "ERP-1");
    assert.equal(member.bank.state, "확인 필요");
    assert.deepEqual(member.choices, []);
    assert.deepEqual(owner.proposals, []);
    assert.deepEqual(owner.choices.map((c) => c.id), [b]);
    assert.equal((await f.svc.sweep(f.owner)).count, 0);
    await assert.rejects(f.svc.confirm(f.member, f.command(d, [f.line(b, 8000)])), { status: 403 });
    const { ids } = await f.svc.confirm(f.owner, f.command(d, [f.line(b, 8000)]));
    assert.equal((await f.svc.bill(b)).remaining, 0);
    assert.equal(f.rows(matches)[0].method, "manual");
    assert.equal(f.rows(matches)[0].confirmedBy, f.owner);
    const release = {
      requestKey: randomUUID(),
      bankId: d,
      bankVersion: 2,
      paymentVersion: 2,
      matchId: ids[0],
      reason: "wrong_bill" as const,
    };
    await assert.rejects(f.svc.release(f.member, release), { status: 403 });
    await f.svc.release(f.owner, release);
    assert.equal((await f.svc.detail(d, "member", "")).bank.state, "확인 필요");
  }
});

test("활동에는 확정·해제·분류 사유 코드만 남긴다", async () => {
  const f = setup(), d = f.receipt(8000), b = f.bill(8000);
  const { ids } = await f.svc.confirm(f.member, f.command(d, [f.line(b, 8000)]));
  await f.svc.release(f.member, {
    bankId: d,
    bankVersion: 2,
    matchId: ids[0],
    requestKey: randomUUID(),
    paymentVersion: 2,
    reason: "wrong_bill",
  });
  await f.svc.classify(f.owner, { bankId: d, bankVersion: 3, requestKey: randomUUID(), reason: "pg" });
  assert.deepEqual(f.rows(erpActivity).map((a) => a.note), [
    "manual_match",
    "manual_match",
    "wrong_bill",
    "wrong_bill",
    "non_bill_pg",
  ]);
  assert.equal(f.rows(matches)[0].releaseReason, "wrong_bill");
});

test("자동 대조 409는 전체 트랜잭션을 다시 실행해 경쟁 건이 생겼으면 제안으로 남긴다", async () => {
  const f = setup();
  f.rows(settings)[0].autoEnabled = true;
  f.bill(9000);
  f.receipt(9000, { memoMasked: "ERP-1" });
  let attempts = 0;
  f.failCommitWhen(() => {
    if (++attempts === 1) {
      f.receipt(9000);
      throw new ErpStoreError(409, "자료가 변경되었습니다.");
    }
    return false;
  });
  assert.equal((await f.svc.sweep(f.owner)).count, 0);
  assert.equal(attempts, 2);
  assert.equal(f.rows(matches).length, 0);
  assert.equal(f.rows(erpActivity).length, 0);
});

test("자동 대조 409가 계속되면 총 세 번에 멈추며 권한 오류는 재시도하지 않는다", async () => {
  for (const status of [409, 403]) {
    const f = setup();
    f.rows(settings)[0].autoEnabled = true;
    f.bill(9000);
    f.receipt(9000, { memoMasked: "ERP-1" });
    let attempts = 0;
    f.failCommitWhen(() => {
      attempts++;
      throw new ErpStoreError(status, "시험 오류");
    });
    await assert.rejects(f.svc.sweep(f.owner), { status });
    assert.equal(attempts, status === 409 ? 3 : 1);
    assert.equal(f.rows(matches).length, 0);
  }
});
