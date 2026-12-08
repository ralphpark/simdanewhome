import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { erpActivity, erpChannels, erpCostChannels as links, erpCostSettings as settings, erpCosts as costs, erpStaff } from "../../shared/erp-schema";
import {
  costCategoryLabels, costRateInput, costStateInput, editCost, newCost,
  type ChannelCosts, type CostList, type CostRate, type CostRow, type UpcomingCost,
} from "../../shared/erp-costs";
import { actor, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, missing, seoulDay } from "./billing-domain";
import { ErpStoreError } from "./error";
import { channelShares, costSummary, daysBetween, monthlyValue, needsAttention, nextPayment } from "./costs-math";

type Cost = typeof costs.$inferSelect;
type Fields = Omit<ReturnType<typeof newCost.parse>, "requestKey">;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reused = () => conflict("이미 사용한 요청 키입니다. 입력 내용을 확인해 주세요.");
const fieldLabels: Record<keyof Fields, string> = {
  name: "서비스", category: "분류", cycle: "주기", currency: "통화", amount: "금액", anchorOn: "결제일",
  autoRenew: "자동 갱신", paymentAlias: "결제 수단", memo: "메모", channelIds: "사이트",
};
async function lockKey(tx: Tx, key: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"cost/" + key}))`);
}
// 활동 기록에는 분류와 바뀐 칸 이름만 남긴다. 금액·메모·결제 수단 원문은 넣지 않는다.
async function record(tx: Tx, id: string | null, staff: string, action: "create" | "update" | "archive" | "restore", note: string) {
  await tx.insert(erpActivity).values({ entity: "cost", entityId: id, staffId: staff, action, note });
}
async function load(tx: Tx) {
  const rows = await tx.select().from(costs);
  const pairs = await tx.select({ costId: links.costId, channelId: links.channelId }).from(links);
  const [setting] = await tx.select({ usdKrw: settings.usdKrw, updatedAt: settings.updatedAt, updatedBy: erpStaff.name })
    .from(settings).leftJoin(erpStaff, eq(erpStaff.id, settings.updatedBy)).where(eq(settings.id, 1));
  const linked = new Map<string, string[]>();
  for (const p of pairs) linked.set(p.costId, [...linked.get(p.costId) ?? [], p.channelId]);
  const rate: CostRate = setting ?? { usdKrw: null, updatedAt: null, updatedBy: null };
  return {
    items: rows.map(row => ({ ...row, channelIds: (linked.get(row.id) ?? []).sort() })),
    rate, usdKrw: rate.usdKrw ? Number(rate.usdKrw) : null,
  };
}
// 새로 고르는 사이트는 보관하지 않은 채널이어야 한다. 이미 연결된 보관 채널은 그대로 둘 수 있다.
async function checkChannels(tx: Tx, ids: string[]) {
  if (!ids.length) return;
  const found = await tx.select({ id: erpChannels.id }).from(erpChannels)
    .where(and(inArray(erpChannels.id, ids), isNull(erpChannels.archivedAt))).for("share");
  if (found.length !== ids.length) throw new ErpStoreError(400, "사이트를 다시 골라 주세요.", { channelIds: "보관했거나 없는 사이트가 있습니다." });
}
async function replaceChannels(tx: Tx, id: string, next: string[], current: string[] = []) {
  const removed = current.filter(c => !next.includes(c)), added = next.filter(c => !current.includes(c));
  await checkChannels(tx, added);
  if (removed.length) await tx.delete(links).where(and(eq(links.costId, id), inArray(links.channelId, removed)));
  if (added.length) await tx.insert(links).values(added.map(channelId => ({ costId: id, channelId })));
}

export class Costs {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  private view(c: Cost & { channelIds: string[] }, rate: number | null, today: string): CostRow {
    const nextOn = nextPayment(c.anchorOn, c.cycle, today);
    return {
      id: c.id, name: c.name, category: c.category, cycle: c.cycle, currency: c.currency, amount: c.amount, anchorOn: c.anchorOn,
      autoRenew: c.autoRenew, paymentAlias: c.paymentAlias, memo: c.memo, version: c.version, archivedAt: c.archivedAt,
      updatedAt: c.updatedAt, channelIds: c.channelIds, nextOn, daysLeft: daysBetween(today, nextOn), ...monthlyValue(c, rate),
    };
  }
  list(staff: string): Promise<CostList> {
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      const today = seoulDay(this.clock()), { items, rate, usdKrw } = await load(tx);
      const channels = await tx.select({ id: erpChannels.id, site: erpChannels.site, archivedAt: erpChannels.archivedAt }).from(erpChannels);
      return {
        today, rate, summary: costSummary(items, usdKrw, today),
        items: items.map(c => this.view(c, usdKrw, today)),
        channels: channels.map(c => ({ id: c.id, site: c.site, archived: Boolean(c.archivedAt) })).sort((a, b) => a.site.localeCompare(b.site, "ko")),
      };
    });
  }
  byChannel(staff: string): Promise<ChannelCosts> {
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      const { items, usdKrw } = await load(tx);
      return channelShares(items, usdKrw);
    });
  }
  upcoming(staff: string): Promise<{ today: string; items: UpcomingCost[] }> {
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      const today = seoulDay(this.clock()), { items } = await load(tx);
      return {
        today,
        items: items.filter(c => needsAttention(c, today)).map(c => {
          const nextOn = nextPayment(c.anchorOn, c.cycle, today);
          return { id: c.id, name: c.name, cycle: c.cycle, currency: c.currency, amount: c.amount, autoRenew: c.autoRenew, nextOn, daysLeft: daysBetween(today, nextOn) };
        }).sort((a, b) => a.nextOn.localeCompare(b.nextOn) || a.name.localeCompare(b.name, "ko")),
      };
    });
  }
  create(staff: string, raw: unknown) {
    const { requestKey, ...values } = newCost.parse(raw), hash = digest(values);
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      await lockKey(tx, requestKey);
      const [prior] = await tx.select().from(costs).where(eq(costs.creationKey, requestKey));
      if (prior) {
        if (prior.inputHash !== hash || prior.createdBy !== staff) throw reused();
        return { id: prior.id, version: prior.version };
      }
      const { channelIds, ...data } = values;
      const [row] = await tx.insert(costs).values({
        ...data, version: 1, creationKey: requestKey, inputHash: hash, createdBy: staff, updatedBy: staff, updatedAt: this.clock().toISOString(),
      }).returning({ id: costs.id, version: costs.version });
      await replaceChannels(tx, row.id, channelIds);
      await record(tx, row.id, staff, "create", costCategoryLabels[data.category]);
      return row;
    });
  }
  update(staff: string, id: string, raw: unknown) {
    const { requestKey, expectedVersion, ...values } = editCost.parse(raw);
    return this.change(staff, id, requestKey, expectedVersion, [id, values], async (tx, row, current) => {
      if (row.archivedAt) throw conflict("보관한 항목은 되살린 뒤 고쳐 주세요.");
      const { channelIds, ...data } = values;
      const changed = (Object.keys(fieldLabels) as (keyof Fields)[]).filter(key => key === "channelIds"
        ? channelIds.slice().sort().join() !== current.join() : String((row as Record<string, unknown>)[key]) !== String(values[key]));
      await replaceChannels(tx, id, channelIds, current);
      await record(tx, id, staff, "update", [costCategoryLabels[data.category], changed.length ? "바뀐 칸: " + changed.map(k => fieldLabels[k]).join(", ") : "바뀐 칸 없음"].join(" · "));
      return data;
    });
  }
  setArchived(staff: string, id: string, raw: unknown, archived: boolean) {
    const { requestKey, expectedVersion } = costStateInput.parse(raw);
    return this.change(staff, id, requestKey, expectedVersion, [id, archived ? "archive" : "restore"], async (tx, row) => {
      if (Boolean(row.archivedAt) === archived) throw conflict(archived ? "이미 보관한 항목입니다." : "보관하지 않은 항목입니다.");
      await record(tx, id, staff, archived ? "archive" : "restore", costCategoryLabels[row.category]);
      return { archivedAt: archived ? this.clock().toISOString() : null };
    });
  }
  // 같은 요청 키의 재시도는 마지막 변경과 내용이 같으면 그 결과를 그대로 돌려준다. 그 밖에는 버전으로 충돌을 막는다.
  private change(staff: string, id: string, key: string, expected: number, input: unknown,
    apply: (tx: Tx, row: Cost, channels: string[]) => Promise<Partial<typeof costs.$inferInsert>>) {
    const hash = digest(input);
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      await lockKey(tx, key);
      const [row] = await tx.select().from(costs).where(eq(costs.id, id)).for("update");
      if (!row) throw missing();
      if (row.changeKey === key) {
        if (row.changeHash !== hash || row.updatedBy !== staff) throw reused();
        return { id, version: row.version };
      }
      if (row.version !== expected) throw conflict("다른 곳에서 먼저 고쳤습니다. 새로 불러온 뒤 다시 저장해 주세요.");
      const current = (await tx.select({ channelId: links.channelId }).from(links).where(eq(links.costId, id))).map(l => l.channelId).sort();
      const values = await apply(tx, row, current);
      await tx.update(costs).set({
        ...values, version: row.version + 1, changeKey: key, changeHash: hash, updatedBy: staff, updatedAt: this.clock().toISOString(),
      }).where(eq(costs.id, id));
      return { id, version: row.version + 1 };
    });
  }
  setRate(staff: string, raw: unknown): Promise<CostRate> {
    const { usdKrw } = costRateInput.parse(raw);
    return this.db.transaction(async tx => {
      await actor(tx, staff, true);
      const [row] = await tx.select({ id: settings.id }).from(settings).where(eq(settings.id, 1)).for("update");
      if (!row) throw new ErpStoreError(503, "구독·고정비 설정을 준비 중입니다.");
      const updatedAt = this.clock().toISOString();
      await tx.update(settings).set({ usdKrw, updatedBy: staff, updatedAt }).where(eq(settings.id, 1));
      await record(tx, null, staff, "update", "기준 환율 변경");
      return (await load(tx)).rate;
    });
  }
}
