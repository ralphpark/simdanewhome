import { z } from "zod";
import { billIndustries } from "./erp-billing";
import { taxTypeLabels, taxTypes } from "./erp-options";
import { billLinesInput, publicLabel, safeNote, slackUserId } from "./erp-validation";

const id = z.string().uuid();
const short = z.string().trim().min(1).max(200).pipe(safeNote);
export const draftFields = z.object({
  title: short,
  itemName: short.optional(),
  lineItems: billLinesInput.optional(),
  supplyMonth: z.string().date().refine((v) => v.endsWith("-01") && !v.startsWith("0000")),
  writtenOn: z.string().date().optional(),
  industry: z.enum(billIndustries).optional(),
  taxType: z.enum(taxTypes),
  supplyAmount: z.number().int().safe().positive().optional(),
}).strict();
export const draftPreviewInput = draftFields.extend({ clientId: id, requestKey: id });
export const dmLocation = z.object({
  team: z.string().regex(/^T[A-Z0-9]+$/),
  channel: z.string().regex(/^D[A-Z0-9]+$/),
  ts: z.string().regex(/^\d+\.\d+$/),
}).strict();
export const interactionInput = dmLocation.extend({
  slackUserId,
  expectedVersion: z.number().int().safe().positive(),
});
export type DmLocation = z.infer<typeof dmLocation>;
export type SlackInteraction = z.infer<typeof interactionInput>;
export const billSummary = z.object({
  clientName: z.string(),
  items: z.array(z.object({ name: z.string(), supplyAmount: z.number(), tax: z.number().nullable() })).optional(),
  recipient: z.string().nullable(),
  itemName: z.string().nullable(),
  supplyMonth: z.string().nullable(),
  writtenOn: z.string().nullable(),
  taxType: z.enum(taxTypes).nullable(),
  supplyAmount: z.number().nullable(),
  taxAmount: z.number().nullable(),
  totalAmount: z.number().nullable(),
});
export type BillSummary = z.infer<typeof billSummary>;
export const billPreview = z.object({
  staffId: id,
  summary: billSummary,
  duplicates: z.array(z.object({ id, billNo: z.string().nullable() })),
});
export function summaryText(s: BillSummary) {
  const won = (n: number | null) => n === null ? "미상" : n.toLocaleString("ko-KR") + "원";
  return [
    "거래처 · " + publicLabel(s.clientName),
    "계산서 수신처 · " + (s.recipient || "미등록"),
    ...(s.items?.length
      ? s.items.map((line, i) =>
        `품목 ${i + 1} · ${line.name} · 공급가액 ${won(line.supplyAmount)} · 세액 ${
          s.taxType === "TAX_FREE" ? "해당 없음" : won(line.tax)
        }`
      )
      : ["품목 · " + (s.itemName ?? "미입력")]),
    "공급월 · " + (s.supplyMonth?.slice(0, 7) ?? "미상") + " / 작성일 · " + (s.writtenOn ?? "미상"),
    "과세유형 · " + (s.taxType ? taxTypeLabels[s.taxType] : "미상"),
    "공급가액 " + won(s.supplyAmount) + " / 세액 " + (s.taxType === "TAX_FREE" ? "해당 없음" : won(s.taxAmount)) +
    " / 합계 " + won(s.totalAmount),
  ].join("\n");
}
