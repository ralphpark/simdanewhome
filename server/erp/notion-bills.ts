import { z } from "zod";
import { isSupplierIndustry } from "./supplier";
import { BILL, STATUS, legacyBillReference } from "./notion-schema";
import { ImportProblem, type SourcePage } from "./notion-import";
import { safeNote } from "../../shared/erp-validation";
import { redactBoltaSensitiveText, type TaxInvoiceEnvironment } from "../bolta-client";
import type { BillStatus } from "../../shared/erp-options";

const text = z.array(z.object({ plain_text: z.string() })).transform(parts => parts.map(part => part.plain_text).join("").trim() || null);
const rich = z.object({ rich_text: text }).transform(p => p.rich_text);
const choice = z.object({ name: z.string() }).nullable().transform(p => p?.name ?? null);
const numericId = z.number().int().safe();
const billNumber = z.union([
  z.object({ unique_id: z.object({ prefix: z.string().nullable(), number: numericId.nullable() }) })
    .transform(({ unique_id: u }) => u.number === null ? null : [u.prefix, u.number].filter(v => v !== null && v !== "").join("-")),
  z.object({ number: numericId.nullable() }).transform(p => p.number),
  z.object({ formula: z.union([z.object({ string: z.string().nullable() }), z.object({ number: numericId.nullable() })]) })
    .transform(p => "string" in p.formula ? p.formula.string : p.formula.number),
  rich,
]).transform(n => n === null ? null : String(n).trim() || null);
const freeText = safeNote.nullable();
// uuid[] reads back in hyphenated form; use that spelling for repeatable comparisons.
const relationId = z.union([z.string().uuid(), z.string().regex(/^[0-9a-f]{32}$/i)
  .transform(id => id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"))])
  .transform(id => id.toLowerCase());
const billFields = z.object({
  [BILL.title]: z.object({ title: text }).transform(p => p.title).pipe(freeText),
  [BILL.number]: billNumber,
  [BILL.customer]: z.object({ relation: z.array(z.object({ id: relationId })), has_more: z.literal(false).optional() })
    .transform(p => p.relation.map(row => row.id)),
  [BILL.item]: rich.pipe(freeText),
  [BILL.supplyCost]: z.object({ number: z.number().int().safe().positive().nullable() }).transform(p => p.number),
  [BILL.date]: z.object({ date: z.object({ start: z.union([z.string().date(), z.string().datetime({ offset: true })]) }).nullable() })
    .transform(p => p.date?.start.slice(0, 10) ?? null),
  [BILL.requested]: z.object({ checkbox: z.boolean() }).transform(p => p.checkbox),
  [BILL.status]: z.union([z.object({ select: choice }).transform(p => p.select), z.object({ status: choice }).transform(p => p.status)]),
  [BILL.approval]: rich, [BILL.key]: rich, [BILL.reference]: rich,
  [BILL.error]: rich.transform(value => {
    if (!value) return null;
    const clean = redactBoltaSensitiveText(value);
    return safeNote.safeParse(clean).success ? clean.slice(0, 2000) : "민감정보가 포함된 발행 오류를 가렸습니다.";
  }),
  [BILL.industry]: z.object({ select: choice }).transform(p => p.select).pipe(freeText),
  [BILL.invoiced]: z.object({ checkbox: z.boolean() }).transform(p => p.checkbox),
}).strict();

export function convertBill(page: SourcePage) {
  const result = billFields.safeParse(page.properties);
  if (!result.success) {
    const fields = Array.from(new Set(result.error.issues.map(issue => String(issue.path[0] ?? "속성"))));
    throw new ImportProblem(`청구 ${page.id} · ${fields.join(", ")} · 원본 칸의 값·자료형·잘림 여부를 확인해 주세요.`);
  }
  for (const [field, value] of Object.entries(page.properties)) {
    if (value && typeof value === "object" && "has_more" in value && value.has_more) {
      throw new ImportProblem(`청구 ${page.id} · ${field} · 원본 속성이 잘렸습니다.`);
    }
  }
  const p = result.data;
  let issueError = p[BILL.error];
  if (issueError) {
    for (const identifier of [p[BILL.key], p[BILL.approval], p[BILL.reference]]) {
      if (identifier) issueError = issueError.split(identifier).join("[발행 식별자 제거]");
    }
    issueError = issueError.slice(0, 2000);
  }
  const sourceId = page.id.toLowerCase();
  const originalRef = p[BILL.reference];
  const boltaReference = originalRef ?? (p[BILL.status] === STATUS.pending ? legacyBillReference(sourceId) : null);
  return {
    sourceId, notionEditedAt: page.last_edited_time ? new Date(page.last_edited_time).toISOString() : null,
    title: p[BILL.title], billNo: p[BILL.number], notionCustomerIds: p[BILL.customer], itemName: p[BILL.item],
    supplyAmount: p[BILL.supplyCost], writtenOn: p[BILL.date], notionRequested: p[BILL.requested],
    notionStatus: p[BILL.status], ntsTransactionId: p[BILL.approval], issueError,
    boltaKey: p[BILL.key], notionReference: originalRef, boltaReference, industry: p[BILL.industry], notionInvoiced: p[BILL.invoiced]
  };
}
export type ImportedBill = ReturnType<typeof convertBill>;
export function importedBillStatus(b: ImportedBill, environment: TaxInvoiceEnvironment | null): BillStatus {
  if (b.ntsTransactionId) return "issued";
  if (b.notionInvoiced || b.notionStatus === STATUS.complete) return "review";
  if (b.notionStatus === STATUS.pending || b.boltaReference || b.boltaKey) {
    const consistent = b.notionStatus === STATUS.pending || b.notionStatus === null;
    return consistent && b.boltaReference && environment ? "issuing" : "review";
  }
  if (b.industry && !isSupplierIndustry(b.industry)) return "review";
  if (b.notionStatus === STATUS.failed) return "failed";
  if (b.notionStatus !== null && b.notionStatus !== STATUS.ready) return "review";
  return "draft";
}
