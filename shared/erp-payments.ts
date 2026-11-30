import { z } from "zod";
import type { BillStatus } from "./erp-options";
export const matchStates = ["자동 연결", "수동 연결", "확인 필요", "청구 아님"] as const;
export type MatchState = typeof matchStates[number];
export const reasons = { internal: "내부 이동", pg: "PG 정산", loan: "차입", other: "기타" } as const;
export const releaseReasons = {
  wrong_bill: "잘못 연결한 청구",
  wrong_amount: "배분액 정정",
  refund: "환불 확인",
  correction: "원장 정정",
  other: "기타",
} as const;
export type ReleaseReason = keyof typeof releaseReasons | "bill_rejected" | "bill_withdrawn" | "bill_failed";
export type PaymentActivityCode =
  | ReleaseReason
  | `non_bill_${keyof typeof reasons}`
  | "non_bill_payple_withdrawal"
  | "non_bill_reverted"
  | "manual_match"
  | "bill_number"
  | "verified_payer_alias"
  | "payment_settings_updated"
  | "payment_history_checked";
const uuid = z.string().uuid(),
  positive = z.number().int().positive().safe(),
  nonnegative = z.number().int().nonnegative().safe();
const command = z.object({ requestKey: uuid, bankId: uuid, bankVersion: positive }).strict();
export const allocationInput = command.extend({
  lines: z.array(
    z.object({
      billId: uuid,
      paymentVersion: positive,
      contentVersion: positive,
      amount: positive,
      fee: nonnegative,
    }).strict(),
  ).min(1).max(100),
})
  .refine(
    (v) => new Set(v.lines.map((l) => l.billId)).size === v.lines.length,
    "같은 청구는 한 번만 선택해 주세요.",
  );
export type AllocationInput = z.infer<typeof allocationInput>;
// The fee is a separate adjustment on the one bill receiving all remaining cash.
export function maximumFeeWon(
  lines: number,
  cashAmount: number,
  cashRemaining: number,
  billRemaining: number,
  feeLimitWon: number,
) {
  if (lines !== 1 || cashAmount <= 0 || cashAmount !== cashRemaining) return 0;
  return Math.max(0, Math.min(feeLimitWon, billRemaining - cashAmount));
}
export const releaseInput = command.extend({
  matchId: uuid,
  paymentVersion: positive,
  reason: z.enum(["wrong_bill", "wrong_amount", "refund", "correction", "other"]),
});
export const classifyInput = z.union([
  command.extend({ reason: z.literal("payple_withdrawal"), withdrawalId: uuid }),
  command.extend({ reason: z.enum(["internal", "pg", "loan", "other"]).nullable() }),
]);
export const historyInput = z.object({ requestKey: uuid, paymentVersion: positive }).strict();
export const settingsInput = z.object({
  version: positive,
  feeLimitWon: nonnegative.optional(),
  autoEnabled: z.boolean(),
  partnerPhrases: z.array(
    z.string().trim().min(2).max(60).regex(/^[가-힣a-zA-Z0-9㈜() ._-]+$/).refine(
      (v) => !/[0-9](?:[\s.-]*[0-9]){8}/.test(v),
      "상호만 입력해 주세요.",
    ),
  ).max(24),
}).strict();
export const financeQuery = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  clientId: uuid.optional(),
}).strict();
export const depositQuery = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  amount: z.coerce.number().int().positive().safe().optional(),
  direction: z.enum(["in", "out"]).optional(),
  page: z.coerce.number().int().positive().max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(20).default(10),
  includeBalance: z.enum(["true", "false"]).optional().transform((v) => v === "true"),
  state: z.enum(matchStates).optional(),
}).strict().refine((q) => !q.from || !q.to || q.from <= q.to, "조회 기간을 확인해 주세요.");
export type DepositQuery = z.infer<typeof depositQuery>;
export type PaymentSettings = {
  startOn: string | null;
  feeLimitWon: number;
  autoEnabled: boolean;
  partnerPhrases: string[];
  version: number;
};
export type PaymentLink = {
  id: string;
  bankId: string;
  billId: string;
  amount: number;
  fee: number;
  method: "auto" | "manual";
  confirmedAt: string;
  releasedAt: string | null;
  releaseReason: string | null;
};
export type BillChoice = {
  id: string;
  billNo: string | null;
  clientId: string | null;
  clientName: string | null;
  title: string | null;
  supplyMonth: string | null;
  writtenOn: string | null;
  status: BillStatus;
  total: number | null;
  remaining: number | null;
  paymentVersion: number;
  contentVersion: number;
};
export type Deposit = {
  id: string;
  tradedOn: string;
  direction: "in" | "out";
  amount: number;
  partyLabel: string | null;
  bankVersion: number;
  state: MatchState;
  paypleWithdrawal?: boolean;
  hasPaypleCandidate?: boolean;
  remaining: number;
};
export type Proposal = {
  billIds: string[];
  reason: string;
  feeCandidate: number;
  autoEvidence: "bill_number" | "verified_payer_alias" | null;
};
export type MatchDetail = {
  feeLimitWon: number;
  events: { id: string; at: string; note: string | null; actor: string }[];
  bank: Deposit;
  paypleCandidate?: { id: string; printContent: string; manualRef: string | null; completedAt: string | null };
  memo: string | null;
  links: (PaymentLink & { billNo: string | null; paymentVersion: number })[];
  proposals: Proposal[];
  choices: BillChoice[];
  moreChoices: boolean;
  refunds: { link: PaymentLink; bankVersion: number; paymentVersion: number; billNo: string | null }[];
  excluded: boolean;
  autoEnabled: boolean;
};
export type FinanceReport = {
  month: string;
  startOn: string | null;
  lastTradedOn: string | null;
  total: number | null;
  included: number;
  historical: number;
  unknown: number;
  unissued: number;
  cancelled: number;
  review: number;
  clients: { id: string; name: string; total: number; count: number }[];
  bills: (BillChoice & { category: "included" | "historical" | "unknown" })[];
};
export type BillPayment = {
  total: number | null;
  remaining: number | null;
  links: (PaymentLink & { tradedOn: string; billNo?: string })[];
  needsCheck: boolean;
  checkedAt: string | null;
  paymentVersion: number;
};
