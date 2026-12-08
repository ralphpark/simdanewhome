import { z } from "zod";
import { cleanErpText, containsAccountNumber, containsPasswordAssignment } from "./erp-validation";
import { costCategories, costCurrencies, costCycles } from "./erp-options";
export { costCategories, costCurrencies, costCycles };
export const costCategoryLabels = {
  hosting: "호스팅", database: "데이터베이스", domain: "도메인", email: "메일", software: "소프트웨어", other: "기타",
} as const;
export const costCycleLabels = { monthly: "매월", yearly: "매년" } as const;

const accountMessage = "카드·계좌번호는 적지 않습니다. 별칭만 적어 주세요.";
const passwordMessage = "비밀번호는 적지 않습니다.";
const clean = (multiline = false) => z.string().transform(v => cleanErpText(v, multiline).trim());
const optional = (max: number, mode: "alias" | "freeText", multiline = false) => z.union([
  clean(multiline).pipe(z.string().max(max, `${max}자까지 입력할 수 있습니다.`)
    .refine(v => !containsAccountNumber(v, mode), accountMessage).refine(v => !containsPasswordAssignment(v), passwordMessage)),
  z.null(),
]).optional().transform(v => v || null);

// 금액은 소수 둘째 자리까지 받은 그대로 문자열로 저장한다. 부동소수 합산을 피한다.
export const decimalText = (max: number, message: string) => z.union([z.string(), z.number()])
  .transform(v => String(v).trim())
  .refine(v => /^\d{1,10}(\.\d{1,2})?$/.test(v), message)
  .transform(v => Number(v).toFixed(2))
  .refine(v => Number(v) > 0 && Number(v) <= max, message);

const id = z.string().uuid("항목 번호를 확인해 주세요.");
export const costFields = z.object({
  name: clean().pipe(z.string().min(1, "서비스 이름을 입력해 주세요.").max(60, "60자까지 입력할 수 있습니다.")
    .refine(v => !containsAccountNumber(v), accountMessage)),
  category: z.enum(costCategories),
  cycle: z.enum(costCycles),
  currency: z.enum(costCurrencies),
  amount: decimalText(100_000_000, "0보다 크고 1억 이하인 금액을 입력해 주세요."),
  anchorOn: z.string().date("결제일을 확인해 주세요.").refine(v => v >= "2000-01-01" && v <= "2099-12-31", "결제일을 확인해 주세요."),
  autoRenew: z.boolean(),
  paymentAlias: optional(40, "alias"),
  memo: optional(500, "freeText", true),
  channelIds: z.array(id).max(50, "사이트는 50개까지 고를 수 있습니다.").default([])
    .refine(ids => new Set(ids).size === ids.length, "같은 사이트를 두 번 고를 수 없습니다."),
}).strict();
const wholeWon = <T extends { currency: string; amount: string }>(v: T, ctx: z.RefinementCtx) => {
  if (v.currency === "KRW" && !v.amount.endsWith(".00")) ctx.addIssue({ code: "custom", path: ["amount"], message: "원화는 원 단위로 입력해 주세요." });
};
const version = z.number().int().positive();
export const newCost = costFields.extend({ requestKey: id }).superRefine(wholeWon);
export const editCost = costFields.extend({ requestKey: id, expectedVersion: version }).superRefine(wholeWon);
export const costStateInput = z.object({ requestKey: id, expectedVersion: version }).strict();
export const costRateInput = z.object({
  usdKrw: z.union([decimalText(999_999.99, "1 USD 기준 원화 금액을 확인해 주세요."), z.null()]),
}).strict();

export type CostCategory = typeof costCategories[number];
export type CostCycle = typeof costCycles[number];
export type CostCurrency = typeof costCurrencies[number];
// usd는 환율이 없어 원화로 바꾸지 못한 달러 금액이다. 원화 합계에 섞지 않는다.
export type CostMoney = { krw: number; usd: number };
export type CostSummary = {
  monthly: CostMoney; thisMonth: CostMoney & { count: number }; within30: CostMoney & { count: number }; annual: CostMoney;
};
export type CostRow = {
  id: string; name: string; category: CostCategory; cycle: CostCycle; currency: CostCurrency; amount: string;
  anchorOn: string; autoRenew: boolean; paymentAlias: string | null; memo: string | null; version: number;
  archivedAt: string | null; updatedAt: string; channelIds: string[];
  nextOn: string; daysLeft: number; monthlyKrw: number | null; monthlyUsd: number | null;
};
export type CostRate = { usdKrw: string | null; updatedAt: string | null; updatedBy: string | null };
export type CostChannel = { id: string; site: string; archived: boolean };
export type CostList = { today: string; rate: CostRate; summary: CostSummary; items: CostRow[]; channels: CostChannel[] };
export type ChannelCosts = { rateMissing: boolean; channels: Record<string, CostMoney> };
export type UpcomingCost = Pick<CostRow, "id" | "name" | "cycle" | "currency" | "amount" | "autoRenew" | "nextOn" | "daysLeft">;
