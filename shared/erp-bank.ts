import { z } from "zod";

export const accountAliases = ["주거래", "기타"] as const;
// ‘기타’는 별도 실계좌에 배정한 이후 가져오기 목록에 추가한다.
export const importAliases = ["주거래"] as const;
export const bankColumns = {
  date: "거래일 또는 거래일시",
  time: "거래 시각",
  incoming: "입금액",
  outgoing: "출금액",
  signed: "거래금액(부호)",
  direction: "입출금 구분",
  balance: "거래 후 잔액",
  party: "보낸 분·받는 분",
  memo: "적요",
} as const;
export type BankColumn = keyof typeof bankColumns;
export type ColumnMap = Partial<Record<BankColumn, number>>;
export const MAX_BANK_BYTES = 2 * 1024 * 1024;
const column = z.number().int().min(0).max(79);
const mapping = z
  .object({
    date: column,
    time: column,
    incoming: column,
    outgoing: column,
    signed: column,
    direction: column,
    balance: column,
    party: column,
    memo: column,
  })
  .partial()
  .strict();
export const bankInput = z
  .object({
    alias: z.enum(importAliases),
    kind: z.enum(["paste", "csv", "xlsx"]),
    encoded: z.boolean().optional(),
    content: z
      .string()
      .min(1)
      .max(Math.ceil(MAX_BANK_BYTES / 3) * 4),
    headerRow: z.number().int().min(1).max(50).optional(),
    mapping: mapping.optional(),
    discarded: z.array(column).max(80).optional(),
    decisions: z.record(z.string().regex(/^[1-9]\d{0,3}$/), z.enum(["separate", "skip"])).default({}),
    acceptChain: z.boolean().default(false),
    requestKey: z.string().uuid(),
  })
  .strict();
export type BankInput = z.infer<typeof bankInput>;
export const bankFilters = z
  .object({
    alias: z.enum(accountAliases).optional(),
    direction: z.enum(["in", "out"]).optional(),
    from: z.string().date().optional(),
    to: z.string().date().optional(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, "조회 기간을 확인해 주세요.");
export type BankFilters = z.infer<typeof bankFilters>;
export type BankRow = {
  sourceRow: number;
  tradedOn: string;
  tradedTime: string | null;
  timePrecision: "day" | "minute" | "second";
  direction: "in" | "out";
  amount: number;
  balanceAfter: number | null;
  partyLabel: string | null;
  memoMasked: string | null;
};
export type BankItem = Omit<BankRow, "balanceAfter"> & {
  id: string;
  accountAlias: string;
  balanceAfter?: number | null;
};
export type BankSummary = {
  id: string;
  accountAlias: string;
  confirmedAt: string;
  confirmedByName: string;
  sourceLabel: string;
  periodFrom: string;
  periodTo: string;
  insertedCount: number;
  duplicateCount: number;
  skippedCount: number;
  insertedInWon: number;
  insertedOutWon?: number;
};
export type PreviewRow = Omit<BankRow, "balanceAfter"> & {
  balanceAfter?: number | null;
  status: "new" | "duplicate" | "conflict";
  candidates: string[];
};
export type BankPreview = {
  headers: string[];
  headerRow: number;
  mapping: ColumnMap;
  discarded: number[];
  sensitiveDiscarded: number[];
  issues: string[];
  rows: PreviewRow[];
  chain: "ok" | "unknown" | "mismatch";
  period: string[];
  incoming: number;
  outgoing?: number;
  addedIn: number;
  addedOut?: number;
  insertCount: number;
  skippedCount: number;
  expiresAt?: string;
  token?: string;
  reviewToken?: string;
  existingId?: string;
  needsOwner: boolean;
  capture?: boolean;
  sheetExcluded?: number;
  slackFileId?: string;
};

export const bankReviewChoices = bankInput.pick({ decisions: true, acceptChain: true });
export type BankReviewChoices = z.infer<typeof bankReviewChoices>;
export type BankReviewItem = {
  id: string;
  accountAlias: string;
  submittedAt: string;
  submittedByName: string;
  status: "pending" | "approved" | "rejected";
};

/** Only parsed, masked fields are queued for owner review. File bytes and unused cell values are never persisted. */
export type BankReviewSnapshot = Pick<
  BankPreview,
  "headerRow" | "headers" | "mapping" | "discarded" | "sensitiveDiscarded" | "chain"
> & {
  captureEvidence?: import("./erp-slack-bank").CaptureEvidence;
  source?: import("./erp-slack-bank").SlackBankSource;
  hash: string;
  rows: BankRow[];
};
