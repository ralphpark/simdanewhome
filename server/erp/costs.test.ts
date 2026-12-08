import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { erpActivity, erpChannels, erpCostChannels, erpCostSettings, erpCosts, erpStaff } from "../../shared/erp-schema";
import { newCost } from "../../shared/erp-costs";
import { channelShares, costSummary, needsAttention, nextPayment, paymentsBetween, type CostBasis } from "./costs-math";
import { Costs } from "./costs";
import { fixtureDatabase } from "./test-helpers/billing-fixture";

const basis = (v: Partial<CostBasis>): CostBasis =>
  ({ cycle: "monthly", currency: "KRW", amount: "10000.00", anchorOn: "2026-01-01", autoRenew: true, archivedAt: null, channelIds: [], ...v });

test("다음 결제일은 원래 일을 유지하며 월말·윤년을 보정하고, 미래 기준일은 그날이 첫 결제다", () => {
  for (const [from, next] of [["2026-02-01", "2026-02-28"], ["2026-03-01", "2026-03-31"], ["2026-04-15", "2026-04-30"], ["2026-01-31", "2026-01-31"]]) {
    assert.equal(nextPayment("2026-01-31", "monthly", from), next, from);
  }
  assert.equal(nextPayment("2028-01-31", "monthly", "2028-02-01"), "2028-02-29");
  assert.equal(nextPayment("2024-02-29", "yearly", "2025-01-01"), "2025-02-28");
  assert.equal(nextPayment("2024-02-29", "yearly", "2027-03-01"), "2028-02-29");
  assert.equal(nextPayment("2027-03-15", "monthly", "2026-12-08"), "2027-03-15");
  assert.equal(nextPayment("2027-03-15", "yearly", "2026-12-08"), "2027-03-15");
  assert.deepEqual(paymentsBetween("2026-01-01", "monthly", "2027-02-01", "2027-03-03"), ["2027-02-01", "2027-03-01"]);
  assert.deepEqual(paymentsBetween("2027-03-15", "monthly", "2026-12-01", "2026-12-31"), []);
});

test("요약은 보관을 빼고 월 환산·이번 달·30일 안·연간을 계산하며, 환율이 없으면 달러를 원화에 섞지 않는다", () => {
  const today = "2026-12-08", costs = [
    basis({ amount: "33000.00", anchorOn: "2026-01-05" }),
    basis({ cycle: "yearly", amount: "120000.00", anchorOn: "2025-12-20" }),
    basis({ currency: "USD", amount: "25.00", anchorOn: "2026-06-10" }),
    basis({ amount: "99999.00", anchorOn: "2026-01-09", archivedAt: "2026-11-01T00:00:00Z" }),
    basis({ cycle: "yearly", amount: "100000.00", anchorOn: "2025-03-01" }),
  ];
  assert.deepEqual(costSummary(costs, null, today), {
    monthly: { krw: 51333, usd: 25 },
    thisMonth: { krw: 153000, usd: 25, count: 3 },
    within30: { krw: 153000, usd: 25, count: 3 },
    annual: { krw: 616000, usd: 300 },
  });
  assert.deepEqual(costSummary(costs, 1400, today), {
    monthly: { krw: 86333, usd: 0 },
    thisMonth: { krw: 188000, usd: 0, count: 3 },
    within30: { krw: 188000, usd: 0, count: 3 },
    annual: { krw: 1036000, usd: 0 },
  });
  // 2월처럼 짧은 달에는 30일 안에 월 결제가 두 번 들 수 있다.
  assert.deepEqual(costSummary([basis({ anchorOn: "2026-01-01" })], null, "2027-02-01").within30, { krw: 20000, usd: 0, count: 2 });
});

test("채널 월 비용은 연결 사이트 수로 똑같이 나누고 공통·보관 비용은 뺀다", () => {
  const [a, b, c] = ["a", "b", "c"], costs = [
    basis({ amount: "30000.00", channelIds: [a, b] }),
    basis({ cycle: "yearly", amount: "120000.00", channelIds: [a] }),
    basis({ amount: "50000.00" }),
    basis({ currency: "USD", amount: "10.00", channelIds: [b, c] }),
    basis({ amount: "70000.00", channelIds: [a], archivedAt: "2026-11-01T00:00:00Z" }),
    basis({ amount: "10000.00", channelIds: [a, b, c] }),
  ];
  assert.deepEqual(channelShares(costs, null), {
    rateMissing: true, channels: { a: { krw: 28333, usd: 0 }, b: { krw: 18333, usd: 5 }, c: { krw: 3333, usd: 5 } },
  });
  assert.deepEqual(channelShares(costs, 1300).channels, { a: { krw: 28333, usd: 0 }, b: { krw: 24833, usd: 0 }, c: { krw: 9833, usd: 0 } });
});

test("첫 화면 카드는 30일 안의 연 결제 전부와 자동 갱신이 꺼진 월 결제만 고른다", () => {
  const today = "2026-12-08";
  assert.equal(needsAttention(basis({ cycle: "yearly", anchorOn: "2025-12-31" }), today), true);
  assert.equal(needsAttention(basis({ cycle: "yearly", anchorOn: "2025-01-31" }), today), false);
  assert.equal(needsAttention(basis({ anchorOn: "2026-01-20", autoRenew: false }), today), true);
  assert.equal(needsAttention(basis({ anchorOn: "2026-01-20" }), today), false);
  assert.equal(needsAttention(basis({ cycle: "yearly", anchorOn: "2025-12-31", archivedAt: "2026-12-01T00:00:00Z" }), today), false);
});

function setup() {
  const f = fixtureDatabase(), owner = randomUUID(), member = randomUUID(), live = randomUUID(), other = randomUUID(), old = randomUUID();
  f.rows(erpStaff).push({ id: owner, name: "대표", role: "owner", active: true }, { id: member, name: "직원", role: "member", active: true });
  f.rows(erpChannels).push({ id: live, site: "심다" }, { id: other, site: "운세" }, { id: old, site: "보관 사이트", archivedAt: "2026-01-01T00:00:00Z" });
  f.rows(erpCostSettings).push({ id: 1, usdKrw: null, updatedBy: null, updatedAt: null });
  const svc = new Costs(f.db, () => new Date("2026-12-08T03:00:00Z"));
  const input = (v: Record<string, unknown> = {}) => ({
    requestKey: randomUUID(), name: "Supabase", category: "database", cycle: "monthly", currency: "USD", amount: 25,
    anchorOn: "2026-06-10", autoRenew: true, paymentAlias: "법인카드 끝 3456", memo: "Pro 요금제", channelIds: [live], ...v,
  });
  return { f, svc, owner, member, live, other, old, input };
}

test("직원은 목록·채널 월 비용·첫 화면 카드·만들기·환율을 모두 열 수 없다", async () => {
  const { svc, member, input } = setup();
  for (const call of [svc.list(member), svc.byChannel(member), svc.upcoming(member), svc.create(member, input()), svc.setRate(member, { usdKrw: 1400 })]) {
    await assert.rejects(call, { status: 403 });
  }
});

test("같은 요청 키로 다시 보내면 한 건만 만들고, 다른 내용이면 거절한다", async () => {
  const { f, svc, owner, input } = setup(), body = input();
  const [a, b] = await Promise.all([svc.create(owner, body), svc.create(owner, body)]);
  assert.deepEqual(a, b);
  assert.equal(f.rows(erpCosts).length, 1);
  assert.equal(f.rows(erpCostChannels).length, 1);
  await assert.rejects(svc.create(owner, { ...body, amount: 30 }), { status: 409 });
  assert.equal(f.rows(erpCosts)[0].amount, "25.00");
});

test("카드·계좌번호 같은 결제 수단과 원화 소수, 보관 사이트 연결을 거절한다", async () => {
  const { svc, owner, old, input } = setup();
  for (const paymentAlias of ["1234-5678-9012-3456", "1234 5678 9012 3456", "110-123-456789"]) {
    assert.equal(newCost.safeParse(input({ paymentAlias })).success, false, paymentAlias);
  }
  assert.equal(newCost.safeParse(input({ paymentAlias: "신한 법인카드 3456" })).success, true);
  assert.equal(newCost.safeParse(input({ currency: "KRW", amount: 1000.5 })).success, false);
  assert.equal(newCost.safeParse(input({ amount: 0 })).success, false);
  assert.equal(newCost.parse(input({ name: "  Vercel​  ", memo: "" })).name, "Vercel");
  await assert.rejects(svc.create(owner, input({ channelIds: [old] })), { status: 400 });
});

test("고치기는 버전으로 충돌을 막고, 같은 요청 키 재시도는 한 번만 반영한다", async () => {
  const { f, svc, owner, live, other, input } = setup(), { id } = await svc.create(owner, input());
  const edit = { ...input({ amount: 30, channelIds: [other, live] }), expectedVersion: 1 };
  delete (edit as Record<string, unknown>).requestKey;
  const first = { ...edit, requestKey: randomUUID() };
  assert.deepEqual(await svc.update(owner, id, first), { id, version: 2 });
  assert.deepEqual(await svc.update(owner, id, first), { id, version: 2 });
  await assert.rejects(svc.update(owner, id, { ...first, memo: "다른 내용" }), { status: 409 });
  await assert.rejects(svc.update(owner, id, { ...edit, requestKey: randomUUID() }), { status: 409 });
  const row = f.rows(erpCosts)[0];
  assert.equal(row.version, 2);
  assert.equal(row.amount, "30.00");
  assert.deepEqual(f.rows(erpCostChannels).map(l => l.channelId).sort(), [live, other].sort());
  await svc.update(owner, id, { ...edit, channelIds: [], expectedVersion: 2, requestKey: randomUUID() });
  assert.equal(f.rows(erpCostChannels).length, 0);
});

test("보관한 항목은 요약에서 빠지고 되살릴 수 있으며, 활동 기록에는 금액·메모가 남지 않는다", async () => {
  const { f, svc, owner, input } = setup();
  const { id } = await svc.create(owner, input({ currency: "KRW", amount: 33000, anchorOn: "2026-01-05", memo: "비밀 메모" }));
  await svc.setRate(owner, { usdKrw: "1400" });
  let list = await svc.list(owner);
  assert.equal(list.rate.usdKrw, "1400.00");
  assert.equal(list.rate.updatedBy, "대표");
  assert.deepEqual(list.summary.monthly, { krw: 33000, usd: 0 });
  assert.equal(list.items[0].nextOn, "2027-01-05");
  assert.equal(list.items[0].daysLeft, 28);
  await svc.setArchived(owner, id, { requestKey: randomUUID(), expectedVersion: 1 }, true);
  list = await svc.list(owner);
  assert.deepEqual(list.summary.monthly, { krw: 0, usd: 0 });
  assert.ok(list.items[0].archivedAt);
  await assert.rejects(svc.update(owner, id, { ...input(), expectedVersion: 2 }), { status: 409 });
  await assert.rejects(svc.setArchived(owner, id, { requestKey: randomUUID(), expectedVersion: 2 }, true), { status: 409 });
  await svc.setArchived(owner, id, { requestKey: randomUUID(), expectedVersion: 2 }, false);
  assert.deepEqual((await svc.list(owner)).summary.monthly, { krw: 33000, usd: 0 });
  const activity = f.rows(erpActivity);
  assert.deepEqual(activity.map(a => [a.entity, a.action]), [["cost", "create"], ["cost", "update"], ["cost", "archive"], ["cost", "restore"]]);
  assert.ok(activity.every(a => a.changes == null && !/33000|33,000|비밀|1400|3456/.test(a.note)), JSON.stringify(activity.map(a => a.note)));
  await svc.setRate(owner, { usdKrw: null });
  assert.equal((await svc.list(owner)).rate.usdKrw, null);
});

test("첫 화면 카드와 채널 월 비용은 대표에게 같은 계산을 돌려준다", async () => {
  const { svc, owner, live, input } = setup();
  await svc.create(owner, input({ cycle: "yearly", currency: "KRW", amount: 120000, anchorOn: "2025-12-20", name: "도메인" }));
  await svc.create(owner, input({ currency: "KRW", amount: 30000, anchorOn: "2026-01-10", autoRenew: false, name: "카페24", channelIds: [] }));
  await svc.create(owner, input({ currency: "KRW", amount: 50000, anchorOn: "2026-01-10", name: "Vercel" }));
  const soon = await svc.upcoming(owner);
  assert.deepEqual(soon.items.map(i => [i.name, i.nextOn, i.daysLeft]), [["카페24", "2026-12-10", 2], ["도메인", "2026-12-20", 12]]);
  assert.deepEqual(await svc.byChannel(owner), { rateMissing: true, channels: { [live]: { krw: 60000, usd: 0 } } });
});

test("운영 SQL은 추가형 한 거래로 소유·RLS·공개 권한과 기존 행을 대조하고 스키마와 같은 이름을 쓴다", () => {
  const s = readFileSync("docs/erp/COSTS-01.sql", "utf8");
  assert.equal(s.match(/^BEGIN;$/gm)?.length, 1);
  assert.equal(s.match(/^COMMIT;$/gm)?.length, 1);
  assert.doesNotMatch(s, /\bDROP (TABLE|COLUMN|CONSTRAINT)\b|\bDELETE FROM\b|\bUPDATE public\./i);
  for (const token of [
    "current_user<>'simda_app'", "ENABLE ROW LEVEL SECURITY", "REVOKE ALL ON TABLE %s FROM PUBLIC,anon,authenticated",
    "has_any_column_privilege", "pg_get_userbyid(relowner)='simda_app'", "EXCEPT ALL", "VALIDATE CONSTRAINT erp_activity_costs",
    "numeric(12,2)", "numeric(8,2)", "CHECK(id=1)", "amount=trunc(amount)", "keep_rows BEFORE DELETE", "PRIMARY KEY(cost_id,channel_id)",
  ]) assert.ok(s.includes(token), token);
  for (const name of [
    "erp_costs_creation_key_key", "erp_cost_name", "erp_cost_category", "erp_cost_cycle", "erp_cost_amount", "erp_cost_currency", "erp_cost_anchor",
    "erp_cost_alias", "erp_cost_memo", "erp_cost_version", "erp_cost_hashes", "erp_cost_channels_pkey", "erp_cost_channels_channel",
    "erp_cost_settings_one", "erp_cost_settings_rate", "erp_cost_settings_writer",
  ]) {
    assert.ok(s.includes(name), name);
    assert.ok(readFileSync("shared/erp-schema.ts", "utf8").includes(`"${name}"`), name);
  }
});
