import type { ErpBill } from "./erp-schema";

export const billIndustries = [
  "정기 식물관리",
  "식물·화분 납품",
  "정원·조경 설계",
  "공간 컨설팅",
  "디자인",
  "교육·클래스",
  "온라인 판매",
  "소프트웨어",
] as const;
export function monthEnd(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return "";
  const date = new Date(month + "-01T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}
export type TaxType = NonNullable<ErpBill["taxType"]>;
export function billAmounts(supply: number | null, taxType: TaxType | null) {
  if (supply === null || !taxType || !Number.isSafeInteger(supply) || supply <= 0) return { tax: null, total: null };
  const amount = BigInt(supply);
  const tax = taxType === "TAXABLE" ? (amount + BigInt(5)) / BigInt(10) : null;
  const total = Number(amount + (tax ?? BigInt(0)));
  return { tax: tax === null ? null : Number(tax), total: Number.isSafeInteger(total) ? total : null };
}
export type Deadline = { date: string; issueDueDate: string; today: string; days: number };
export function deadlineLabel(days: number) {
  return days < 0 ? `기한 ${-days}일 경과` : days ? `D-${days}` : "D-day";
}
