import { z } from "zod";
import { billAmounts, type BillLine, type TaxType } from "./erp-billing";
import { cleanErpText, safeNote } from "./erp-validation";
import { monthOf, nextMonth } from "./erp-subscriptions";

const id = z.string().uuid(), version = z.number().int().nonnegative().safe();
const text = (max: number) =>
  z.string().max(max * 3).transform((v) => cleanErpText(v).trim()).pipe(z.string().min(1).max(max));
export const extraFields = z.object({
  item: text(135).pipe(safeNote),
  quantity: z.number().int().positive().max(2147483647),
  unitSupply: z.number().int().positive().safe(),
  taxType: z.enum(["TAXABLE", "TAX_FREE"]),
  assetId: id.nullable(),
  basis: text(500),
}).strict();
export type ExtraFields = z.infer<typeof extraFields>;
export const changeExtra = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    key: id,
    version,
    fields: extraFields,
    correctsId: id.optional(),
    reason: text(500).optional(),
  }).strict(),
  z.object({ action: z.literal("edit"), id, version, fields: extraFields }).strict(),
  z.object({ action: z.literal("withdraw"), id, version }).strict(),
  z.object({ action: z.literal("confirm"), version }).strict(),
  z.object({ action: z.literal("owner"), version, reason: text(500) }).strict(),
]);
export const settleExtra = z.object({
  mode: z.enum(["append", "create", "match"]),
  ids: z.array(id).min(1).max(16),
  version,
  key: id,
  clientId: id,
  supplyDate: z.string().date(),
  verifiedSupplyDate: z.literal(true).optional(),
  taxType: z.enum(["TAXABLE", "TAX_FREE"]),
  reason: text(500),
  candidates: z.array(z.object({ id, version, status: z.string().max(40) }).strict()),
  billId: id.optional(),
  billVersion: version.optional(),
  lineNo: z.number().int().min(1).max(16).optional(),
}).strict();
export type Settlement = z.infer<typeof settleExtra>;
export const extraApprovalLimit = 100000;
export const targetMonth = (actualOn: string) => nextMonth(monthOf(actualOn));
export function extraAmounts(r: { quantity: number; unitSupply: number; taxType: TaxType }) {
  const supply = r.quantity * r.unitSupply;
  const { tax, total } = billAmounts(supply, r.taxType);
  if (total === null) throw new RangeError("줄 금액이 안전한 원 단위 범위를 넘었습니다.");
  return { supply, tax, total };
}
export function extraLine(r: ExtraFields, day: string): BillLine {
  return {
    name: day.slice(5).replace("-", "/") + " " + r.item + " " + r.quantity + "개",
    supplyAmount: extraAmounts(r).supply,
  };
}
