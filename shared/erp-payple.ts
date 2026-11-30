import { z } from "zod";
import { safeNote } from "./erp-validation";

export const hubEnvironment = z.enum(["live", "test"]);
export type HubEnvironment = z.infer<typeof hubEnvironment>;
export const merchant = "simda.me";
const integer = z.number().int().safe();
const iso = z.string().datetime();
const note = z.string().trim().min(1).max(300).pipe(safeNote);
export const scopeInput = z.object({ environment: hubEnvironment, merchant: z.literal(merchant) }).strict();
export const refreshInput = scopeInput.extend({ requestKey: z.string().uuid() });
const observed = z.object({ startedAt: iso, checkedAt: iso });
export const hubResult = z.discriminatedUnion("ok", [
  observed.extend({
    ok: z.literal(true),
    code: z.literal("A0000"),
    asOf: iso,
    balance: integer,
    settled: integer.nonnegative(),
    transferred: integer.nonnegative(),
  }).strict(),
  observed.extend({
    ok: z.literal(false),
    code: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}$/).refine((v) => v !== "A0000"),
  }).strict(),
]);
export type HubResult = z.infer<typeof hubResult>;
export const uploadInput = scopeInput.extend({ id: z.string().uuid(), result: hubResult });
export type Upload = z.infer<typeof uploadInput>;
export const withdrawInput = refreshInput.extend({
  assignedTo: z.string().uuid(),
  amount: integer.positive(),
  accountAlias: z.literal("주거래"),
  reason: note,
  printContent: z.string().regex(/^심다[A-Z0-9]{4}$/, "심다 뒤에 영문 대문자·숫자 네 자를 입력해 주세요."),
});
export type WithdrawalInput = z.infer<typeof withdrawInput>;
export type WithdrawalSnapshot = Omit<WithdrawalInput, "requestKey"> & { version: number };
export const completionInput = z.object({
  expectedVersion: integer.positive(),
  manualRef: z.string().trim().min(1).max(100).regex(/^[a-zA-Z0-9._-]+$/),
  netWon: integer.positive(),
  completedAt: iso,
}).strict();
export const preferencesInput = z.object({
  threshold: integer.nonnegative().nullable(),
  dropWon: integer.nonnegative().optional(),
  dropPercent: integer.min(0).max(100).optional(),
  bankField: z.enum(["memo", "party"]).nullable(),
}).strict();
export const stateText = {
  pending: "승인 대기",
  approved: "승인",
  rejected: "반려",
  closed: "종료",
  consumed: "승인 사용 · 완료 증빙 대기",
};
export function withdrawalText(s: WithdrawalSnapshot) {
  return [
    `페이플 예치금 꺼내기 · ${s.environment === "live" ? "운영" : "테스트"} · ${s.merchant}`,
    `국민은행 ${s.accountAlias} · ${s.amount.toLocaleString("ko-KR")}원`,
    "통장 표시 · " + s.printContent,
    "신청 사유 · " + s.reason,
  ].join("\n");
}
