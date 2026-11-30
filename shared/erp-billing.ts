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
  if (supply === null || !taxType || !Number.isSafeInteger(supply) || supply <= 0) {
    return { tax: null, total: null };
  }
  const amount = BigInt(supply);
  const tax = taxType === "TAXABLE" ? (amount + BigInt(5)) / BigInt(10) : null;
  const total = Number(amount + (tax ?? BigInt(0)));
  return { tax: tax === null ? null : Number(tax), total: Number.isSafeInteger(total) ? total : null };
}
export type Deadline = { date: string; issueDueDate: string; today: string; days: number };
export function deadlineLabel(days: number) {
  return days < 0 ? `기한 ${-days}일 경과` : days ? `D-${days}` : "D-day";
}

export type BillLine = { name: string; supplyAmount: number };
export function singleLine(
  itemName: string | null | undefined,
  supplyAmount: number | null | undefined,
): BillLine[] | null {
  return itemName && supplyAmount != null ? [{ name: itemName, supplyAmount }] : null;
}
export function lineAmounts(lines: readonly BillLine[], taxType: TaxType | null) {
  const supply = lines.reduce((n, line) => n + line.supplyAmount, 0);
  if (
    !lines.length || !Number.isSafeInteger(supply) ||
    lines.some((l) => !Number.isSafeInteger(l.supplyAmount) || l.supplyAmount < 1)
  ) {
    return { supply: null, tax: null, total: null };
  }
  if (!taxType) return { supply, tax: null, total: null };
  const tax = taxType === "TAXABLE"
    ? lines.reduce((sum, l) => sum + billAmounts(l.supplyAmount, taxType).tax!, 0)
    : null;
  const total = supply + (tax ?? 0);
  if (taxType === "TAXABLE" && billAmounts(supply, taxType).total === null) return { supply, tax, total: null }; // 기존 원장의 안전정수 상한도 지킨다.
  return { supply, tax, total: Number.isSafeInteger(total) ? total : null };
}

// 부가세 포함액을 맞추는 공급가액이 없으면 위·아래의 실제 발행 가능 금액을 반환한다.
export function reverseLineAmount(gross: number) {
  if (!Number.isSafeInteger(gross) || gross < 1) throw new Error("양의 원 단위 금액을 입력해 주세요.");
  const floor = Number(BigInt(gross) * BigInt(10) / BigInt(11));
  const candidates = [floor, floor + 1].filter((n) => n > 0).map((supply) => ({
    supply,
    ...billAmounts(supply, "TAXABLE"),
  }))
    .filter((row): row is { supply: number; tax: number; total: number } => row.total !== null);
  return { exact: candidates.find((c) => c.total === gross) ?? null, candidates };
}
