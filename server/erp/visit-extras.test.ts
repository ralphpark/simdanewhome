import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { BillingService } from "./billing-service";
import { VisitExtras } from "./visit-extras";
import { extraAmounts, type ExtraFields, type Settlement, targetMonth } from "../../shared/erp-visit-extras";
import {
  contractBills,
  erpApprovals,
  erpBillBankMatches,
  erpBillIssueAttempts,
  erpBills,
  erpClients,
  erpSiteAssets,
  erpSites,
  erpStaff,
  erpVisits,
  paypleWithdrawals,
  signContracts,
  subscriptionTerms,
  visitExtras,
} from "../../shared/erp-schema";
function setup(kind: "monthly" | "once" | "none" = "monthly", source = true) {
  const f = fixtureDatabase(),
    member = randomUUID(),
    other = randomUUID(),
    owner = randomUUID(),
    site = randomUUID(),
    client = randomUUID(),
    id = randomUUID(),
    contract = randomUUID(),
    bill = randomUUID();
  const today = "2027-01-10", actualOn = "2026-12-31", clock = () => new Date(today + "T01:00:00Z");
  f.rows(erpStaff).push(
    ...[owner, member, other].map((id) => ({ id, role: id === owner ? "owner" : "member", active: true })),
  );
  f.rows(erpClients).push({ id: client, name: "기관" });
  f.rows(erpSites).push({ id: site, clientId: client, name: "로비" });
  f.rows(erpVisits).push({
    id,
    siteId: site,
    clientId: client,
    state: "done",
    actualOn,
    assignedTo: member,
    contractId: kind === "none" ? null : contract,
  });
  if (kind !== "none") {
    f.rows(signContracts).push({
      id: contract,
      siteId: site,
      clientId: client,
      serviceKind: kind,
      assignedTo: member,
    });
  }
  if (kind === "monthly") {
    f.rows(subscriptionTerms).push({
      contractId: contract,
      startOn: "2026-11-01",
      currentEndOn: "2027-12-31",
    });
  }
  if (source) {
    const date = kind === "once" ? actualOn : "2027-01-31", month = date.slice(0, 7) + "-01";
    f.rows(erpBills).push({
      id: bill,
      clientId: client,
      siteId: site,
      status: "draft",
      contentVersion: 1,
      taxType: "TAXABLE",
      billNo: "ERP-1",
      writtenOn: date,
      supplyMonth: month,
      lineItems: [{ name: "정액", supplyAmount: 100 }],
      supplyAmount: 100,
      itemName: "정액",
    });
    if (kind !== "none") {
      f.rows(contractBills).push({
        contractId: contract,
        billId: bill,
        serviceKind: kind,
        supplyMonth: month,
        origin: "staff",
      });
    }
  }
  const billing = new BillingService(f.db);
  for (const name of ["request", "approve", "createAndRequest", "decide", "sync"] as const) {
    Object.assign(billing, {
      [name]: () => assert.fail("결재·발행 호출 " + name),
    });
  }
  const s = new VisitExtras(f.db, billing, clock);
  const data = (n: number, taxType: ExtraFields["taxType"] = "TAXABLE"): ExtraFields => ({
    item: "화분 교체",
    quantity: 1,
    unitSupply: n,
    taxType,
    basis: "고객 합의",
    assetId: null,
  });
  const version = () => Math.max(0, ...f.rows(visitExtras).map((r) => r.batchVersion));
  const add = async (n: number, taxType: ExtraFields["taxType"] = "TAXABLE", patch = {}) => {
    const key = randomUUID();
    await s.change(id, member, {
      action: "add",
      key,
      version: version(),
      fields: { ...data(n, taxType), ...patch },
    });
    return key;
  };
  const confirm = () => s.change(id, member, { action: "confirm", version: version() });
  const approve = () =>
    s.change(id, owner, { action: "owner", version: version(), reason: "합의 금액·작업 대조" });
  const settle = async (
    ids: string[],
    type: Settlement["mode"] = "create",
    date = actualOn,
    changes: Partial<Settlement> = {},
  ) => {
    const r = f.rows(visitExtras).find((r) => r.id === ids[0])!, choices = await s.preview(id, owner, date);
    const cmd: Settlement = {
      ids,
      version: version(),
      mode: type,
      clientId: client,
      candidates: choices.map(({ id, version, status }) => ({ id, version, status })),
      supplyDate: date,
      key: randomUUID(),
      taxType: r.taxType,
      reason: "원 증빙 및 공급일 확인",
      ...changes,
    };
    return cmd;
  };
  return {
    ...f,
    s,
    billing,
    id,
    bill,
    member,
    other,
    owner,
    site,
    client,
    contract,
    actualOn,
    data,
    add,
    version,
    confirm,
    approve,
    settle,
  };
}
test("실제 방문 월말·연말·늦은 입력, 줄별 세액과 면세, 안전정수", () => {
  assert.equal(targetMonth("2026-12-31"), "2027-01-01");
  assert.equal(targetMonth("2028-02-29"), "2028-03-01");
  assert.deepEqual(extraAmounts({ quantity: 2, unitSupply: 28, taxType: "TAXABLE" }), {
    supply: 56,
    tax: 6,
    total: 62,
  });
  assert.deepEqual(extraAmounts({ quantity: 3, unitSupply: 10, taxType: "TAX_FREE" }), {
    supply: 30,
    tax: null,
    total: 30,
  });
  assert.throws(() =>
    extraAmounts({ quantity: 2, unitSupply: Number.MAX_SAFE_INTEGER, taxType: "TAX_FREE" })
  );
  assert.throws(() => extraAmounts({ quantity: 1, unitSupply: Number.MAX_SAFE_INTEGER, taxType: "TAXABLE" }));
});
test("99,999원과 100,000원 경계·분할·배부 뒤 증액·대표 본인 근거와 양방향 ID", async () => {
  const a = setup();
  a.rows(erpBills)[0].taxType = "TAX_FREE";
  await a.add(99999, "TAX_FREE");
  await a.confirm();
  assert.equal(a.rows(visitExtras)[0].billId, a.bill);
  assert.equal(a.rows(visitExtras)[0].targetMonth, "2027-01-01");
  const id = await a.add(1, "TAX_FREE");
  await a.confirm();
  assert.equal(a.rows(visitExtras)[1].billId, null);
  assert.equal((await a.s.queue(a.owner))[0].reason, "대표 금액 확인 필요");
  await Promise.all([a.approve(), a.approve()]);
  assert.equal(a.rows(erpBills)[0].lineItems.length, 3);
  assert.equal(a.rows(erpBills)[0].taxAmount, null);
  const sources = await a.s.sources(a.bill, a.member);
  assert.deepEqual(sources.map((r) => r.visitId), [a.id, a.id]);
  assert.ok(sources.some((r) => r.id === id && r.lineNo === 3));
  assert.equal((await a.s.sources(a.bill, a.other)).length, 0);
  const b = setup("none", false);
  b.rows(erpVisits)[0].assignedTo = b.owner;
  for (const n of [40000, 60000]) {
    await b.s.change(b.id, b.owner, {
      action: "add",
      version: b.version(),
      key: randomUUID(),
      fields: b.data(n, "TAX_FREE"),
    });
  }
  await b.s.change(b.id, b.owner, { action: "confirm", version: b.version() });
  await assert.rejects(b.s.change(b.id, b.owner, { action: "owner", version: b.version(), reason: " " }));
  await b.approve();
  assert.ok(b.rows(visitExtras).every((r) => r.ownerAt && r.ownerReason));
  assert.equal(b.rows(erpApprovals).length + b.rows(erpBillIssueAttempts).length, 0);
});
test("권한·관리 대상·판·입력 키·미배부 전체 재확인·철회", async () => {
  const a = setup("monthly", false);
  const asset = randomUUID();
  a.rows(erpSiteAssets).push({ id: asset, siteId: randomUUID(), name: "다른 현장" });
  await assert.rejects(a.add(100, "TAXABLE", { assetId: asset }), { status: 409 });
  const cmd = { key: randomUUID(), action: "add", version: 0, fields: a.data(120000) };
  await Promise.all([a.s.change(a.id, a.member, cmd), a.s.change(a.id, a.member, cmd)]);
  await assert.rejects(a.s.change(a.id, a.member, { ...cmd, fields: a.data(5) }), { status: 409 });
  await assert.rejects(a.s.info(a.id, a.other), { status: 404 });
  await assert.rejects(a.s.change(a.id, a.owner, { action: "confirm", version: 1 }), { status: 403 });
  await a.confirm();
  await a.approve();
  const second = await a.add(1000);
  assert.ok(a.rows(visitExtras).every((r) => !r.confirmedBy && !r.ownerBy));
  await assert.rejects(
    a.s.change(a.id, a.member, { action: "edit", id: second, version: 1, fields: a.data(10) }),
    { status: 409 },
  );
  await a.s.change(a.id, a.member, { action: "withdraw", id: second, version: a.version() });
  assert.equal((await a.s.info(a.id, a.member)).total, 132000);
  assert.ok(a.rows(visitExtras)[1].archivedAt);
  a.rows(erpVisits)[0].state = "scheduled";
  await assert.rejects(a.confirm(), { status: 409 });
  assert.equal(a.rows(erpBills).length, 0);
});
test("혼합 세율과 16·17번째 줄, 안전정수 상한과 잠긴 청구를 미배부로 보존", async () => {
  const a = setup();
  const b = a.rows(erpBills)[0];
  b.lineItems = Array.from({ length: 15 }, (_, i) => ({ name: "관리 " + i, supplyAmount: 1 }));
  b.supplyAmount = 15;
  await a.add(10);
  await a.add(20);
  await a.add(5, "TAX_FREE");
  await a.confirm();
  assert.equal(a.rows(erpBills)[0].lineItems.length, 16);
  assert.equal(a.rows(visitExtras).filter((r) => r.billId).length, 1);
  assert.ok(a.rows(visitExtras).some((r) => r.holdReason?.includes("16줄")));
  assert.ok(a.rows(visitExtras).some((r) => r.holdReason?.includes("세율")));
  for (
    const mode of [
      "overflow",
      "requested",
      "issued",
      "cancelled",
      "edit",
      "payment",
      "linked",
      "end",
      "replace",
      "manual",
    ]
  ) {
    const s = setup(), b = s.rows(erpBills)[0];
    if (mode === "overflow") {
      b.taxType = "TAX_FREE";
      b.lineItems[0].supplyAmount = b.supplyAmount = Number.MAX_SAFE_INTEGER;
    }
    if (["requested", "issued", "cancelled"].includes(mode)) b.status = mode;
    if (mode === "edit") b.contentVersion = 2;
    if (mode === "payment") {
      s.rows(erpBillBankMatches).push({ id: randomUUID(), billId: s.bill, releasedAt: null });
    }
    if (mode === "linked") s.rows(contractBills)[0].origin = "linked";
    if (mode === "manual") s.rows(contractBills).pop();
    if (mode === "end") s.rows(subscriptionTerms)[0].stopOn = "2027-01-01";
    if (mode === "replace") {
      s.rows(subscriptionTerms).push({
        contractId: randomUUID(),
        previousId: s.contract,
        startOn: "2027-01-01",
      });
    }
    await s.add(1, mode === "overflow" ? "TAX_FREE" : "TAXABLE");
    await s.confirm();
    assert.equal(s.rows(visitExtras)[0].billId, null, mode);
    assert.ok(s.rows(visitExtras)[0].holdReason, mode);
    assert.equal(s.rows(erpBills)[0].lineItems.length, 1);
  }
});
test("단건은 공급일을 대조하고 무계약은 대표가 후보를 확인해 보충 초안을 생성·재시도한다", async () => {
  const a = setup("once");
  await a.add(20);
  await a.confirm();
  assert.equal(a.rows(visitExtras)[0].billId, a.bill);
  const b = setup("once");
  b.rows(erpBills)[0].writtenOn = "2026-12-30";
  await b.add(20);
  await b.confirm();
  assert.ok(b.rows(visitExtras)[0].holdReason);
  const s = setup("none", false), id = await s.add(55, "TAX_FREE");
  await s.confirm();
  const cmd = await s.settle([id]);
  await assert.rejects(s.s.settle(s.id, s.member, cmd), { status: 403 });
  s.failCommitWhen((rows) => rows.erp_visit_extras[0].billId != null);
  await assert.rejects(s.s.settle(s.id, s.owner, cmd), /커밋/);
  assert.equal(s.rows(erpBills).length, 0);
  assert.equal(s.rows(visitExtras)[0].billId, null);
  const [one, two] = await Promise.all([s.s.settle(s.id, s.owner, cmd), s.s.settle(s.id, s.owner, cmd)]);
  assert.equal(one.billId, two.billId);
  assert.equal(s.rows(erpBills).length, 1);
  assert.equal(s.rows(contractBills).length, 0);
  assert.equal(s.rows(erpBills)[0].writtenOn, s.actualOn);
  assert.equal(s.rows(erpBills)[0].taxAmount, null);
  assert.equal((await s.s.sources(one.billId, s.member))[0].visitId, s.id);
});
test("명시적 대조는 다른 계약·청구 판·입금 배분을 막고 기존 발행 증빙 한 줄은 변경 없이 연결", async () => {
  const s = setup("none"), id = await s.add(100);
  await s.confirm();
  const b = s.rows(erpBills)[0];
  b.writtenOn = s.actualOn;
  b.supplyMonth = "2026-12-01";
  const cmd = await s.settle([id], "append", s.actualOn, { billId: s.bill, billVersion: 1 });
  await assert.rejects(s.s.settle(s.id, s.owner, { ...cmd, candidates: [] }), { status: 409 });
  await assert.rejects(s.s.settle(s.id, s.owner, { ...cmd, billVersion: 0 }), { status: 409 });
  s.rows(erpBillBankMatches).push({ id: randomUUID(), billId: s.bill });
  await assert.rejects(s.s.settle(s.id, s.owner, cmd), { status: 409 });
  s.rows(contractBills).push({ billId: s.bill, contractId: randomUUID() });
  await assert.rejects(s.s.settle(s.id, s.owner, { ...cmd, mode: "match", lineNo: 1 }), { status: 409 });
  s.rows(contractBills).pop();
  s.rows(erpBills)[0].status = "issued";
  await assert.rejects(s.s.settle(s.id, s.owner, { ...cmd, mode: "match", lineNo: 1 }), { status: 409 });
  const match = await s.settle([id], "match", s.actualOn, { billId: s.bill, billVersion: 1, lineNo: 1 });
  await s.s.settle(s.id, s.owner, match);
  assert.equal(s.rows(erpBills)[0].status, "issued");
  assert.equal(s.rows(erpBills)[0].contentVersion, 1);
  assert.deepEqual(s.rows(visitExtras)[0].billedLine, { name: "정액", supplyAmount: 100 });
});
test("취소 후에도 원본 줄·청구 ID 유지, 대표 근거가 있는 정정 줄만 재배부", async () => {
  const s = setup(), id = await s.add(20);
  await s.confirm();
  const original = { ...s.rows(visitExtras)[0] };
  s.rows(erpBills)[0].status = "cancelled";
  const cmd = {
    action: "add",
    key: randomUUID(),
    version: s.version(),
    fields: s.data(25),
    correctsId: id,
    reason: "원 청구 취소와 합의서 확인",
  };
  await assert.rejects(s.s.change(s.id, s.member, cmd), { status: 403 });
  await s.s.change(s.id, s.owner, cmd);
  await s.confirm();
  await assert.rejects(s.s.change(s.id, s.owner, { ...cmd, key: randomUUID(), version: s.version() }), {
    status: 409,
  });
  const decision = await s.settle([cmd.key], "create", "2027-01-31");
  await s.s.settle(s.id, s.owner, decision);
  assert.deepEqual(s.rows(visitExtras)[0], original);
  assert.equal(s.rows(visitExtras)[1].correctsId, id);
  assert.notEqual(s.rows(visitExtras)[1].billId, s.bill);
  assert.equal(s.rows(erpBills)[0].status, "cancelled");
  assert.equal(s.rows(erpApprovals).length + s.rows(erpBillIssueAttempts).length, 0);
});
test("운영 SQL은 연결 품목의 순번·내용·세율·거래처·현장·공급 정보를 모든 청구 UPDATE에서 검사한다", () => {
  const s = readFileSync("docs/erp/PHASE2B-04.sql", "utf8");
  for (
    const token of [
      "FOR EACH ROW EXECUTE FUNCTION public.erp_keep_extra_bill_lines()",
      "BEFORE UPDATE OF line_items,item_name,supply_amount,client_id,site_id,supply_month,tax_type,written_on",
      "-> (e.bill_line_no-1)) IS DISTINCT FROM e.billed_line",
      "OLD.bill_id IS NOT NULL",
      "BEFORE DELETE",
      "EXCEPT ALL",
      "ENABLE ROW LEVEL SECURITY",
      "has_any_column_privilege",
      "VALIDATE CONSTRAINT",
      "UNIQUE(bill_id,bill_line_no)",
    ]
  ) assert.ok(s.includes(token), token);
});

test("1B 편집은 다른 줄만 변경하고 고정 위치와 출처를 보존하며 새 배부는 대표가 대조한다", async () => {
  const s = setup(), first = await s.add(10);
  await s.confirm();
  const base = s.rows(erpBills)[0].lineItems,
    common = { expectedStatus: "draft" as const, expectedVersion: 2 };
  await assert.rejects(s.billing.patch(s.bill, s.member, { ...common, lineItems: [base[1], base[0]] }), {
    constraint: "erp_extra_bill_fixed",
  });
  await assert.rejects(s.billing.patch(s.bill, s.member, { ...common, writtenOn: "2027-01-29" }), {
    constraint: "erp_extra_bill_fixed",
  });
  await s.billing.patch(s.bill, s.member, {
    ...common,
    lineItems: [{ ...base[0], supplyAmount: 250 }, base[1]],
  });
  assert.equal(s.rows(erpBills)[0].contentVersion, 3);
  assert.deepEqual(s.rows(visitExtras).find((r) => r.id === first)?.billedLine, base[1]);
  const second = await s.add(30);
  await s.confirm();
  assert.match(s.rows(visitExtras)[1].holdReason, /수동 편집/);
  const cmd = await s.settle([second], "append", "2027-01-31", { billId: s.bill, billVersion: 3 });
  await s.s.settle(s.id, s.owner, cmd);
  assert.equal(s.rows(visitExtras)[1].lineNo, 3);
  const third = await s.add(5);
  await s.confirm();
  // 다른 공급일에 같은 요청 키를 재사용해도 새로운 문서를 만들 수 없다.
  const other = await s.settle([third], "create", "2027-01-30", { key: cmd.key });
  await assert.rejects(s.s.settle(s.id, s.owner, other), { status: 409 });
  assert.equal(
    s.rows(erpApprovals).length + s.rows(erpBillIssueAttempts).length + s.rows(erpBillBankMatches).length +
      s.rows(paypleWithdrawals).length,
    0,
  );
});

test("대표가 다른 실제 공급일의 증빙을 확인한 경우에만 해당 월로 연결하고 목표월은 보존한다", async () => {
  const s = setup("monthly", false);
  const id = await s.add(5);
  await s.confirm();
  const cmd = await s.settle([id], "create", s.actualOn);
  await assert.rejects(s.s.settle(s.id, s.owner, cmd), { status: 409 });
  await s.s.settle(s.id, s.owner, {
    ...cmd,
    verifiedSupplyDate: true,
    reason: "서명된 납품서의 실제 공급일 대조",
  });
  assert.equal(s.rows(erpBills)[0].writtenOn, s.actualOn);
  assert.equal(s.rows(visitExtras)[0].targetMonth, "2027-01-01");
});
