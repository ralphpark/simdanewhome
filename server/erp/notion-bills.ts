import { singleLine } from "../../shared/erp-billing";
import { z } from "zod";
import { isSupplierIndustry } from "./supplier";
import { BILL, STATUS, ignoredBillTypes, legacyBillReference } from "./notion-schema";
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
const formulaNumber = z.object({ formula: z.object({ number: z.number().finite().nullable() }) }).transform(p => p.formula.number);
const billFields = z.object({
  ...Object.fromEntries(Object.keys(ignoredBillTypes).map(name => [name, z.unknown()])),
  메모: rich.pipe(freeText),
  "청구 월": z.object({date: z.object({start: z.union([z.string().date(), z.string().datetime({offset:true})])}).nullable()})
    .transform(p => p.date ? p.date.start.slice(0,7) + "-01" : null),
  합계: formulaNumber, 부가세: formulaNumber, 미수금: formulaNumber,
  "입금 상태": z.object({formula: z.union([z.object({string: z.string().nullable()}), z.object({boolean: z.boolean().nullable()})])})
    .transform(p => "string" in p.formula ? p.formula.string : p.formula.boolean),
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
  const sourceWarnings: string[] = [];
  for (const [field, value] of Object.entries(page.properties)) {
    if (!value || typeof value !== "object" || !("has_more" in value) || !value.has_more) continue;
    const ignoredType = ignoredBillTypes[field as keyof typeof ignoredBillTypes];
    if (ignoredType === "relation") {
      sourceWarnings.push(`${field} · 원본 관계가 잘렸습니다. 실제 반영 전에 전체 관계를 확인해 주세요.`);
    } else if (!ignoredType) {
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
    sourceId, sourceWarnings, notionEditedAt: page.last_edited_time ? new Date(page.last_edited_time).toISOString() : null,
    lineItems: singleLine(p[BILL.item],p[BILL.supplyCost]), memo: p.메모, supplyMonth: p["청구 월"], formulas: { total: p.합계, tax: p.부가세, balance: p.미수금, payment: p["입금 상태"] },
    title: p[BILL.title], billNo: p[BILL.number], notionCustomerIds: p[BILL.customer], itemName: p[BILL.item],
    supplyAmount: p[BILL.supplyCost], writtenOn: p[BILL.date], notionRequested: p[BILL.requested],
    notionStatus: p[BILL.status], ntsTransactionId: p[BILL.approval], issueError,
    boltaKey: p[BILL.key], notionReference: originalRef, boltaReference, industry: p[BILL.industry], notionInvoiced: p[BILL.invoiced]
  };
}
export type ImportedBill = ReturnType<typeof convertBill>;
// 1B에는 입금 원장이 없으므로 입금 상태·미수금을 0원 또는 미입금으로 추정하지 않는다.
export function formulaWarnings(values: ImportedBill["formulas"], amounts: {total: number | null; tax: number | null}) {
  const warnings: string[] = [];
  for (const [key, name] of [["total", "합계"], ["tax", "부가세"]] as const) {
    const source = values[key], erp = amounts[key];
    if (source !== erp) {
      const amount = (n: number | null) => n === null ? "미상" : n + "원";
      warnings.push(name + " · 원본 " + amount(source) + " / ERP " + amount(erp) +
        (source !== null && erp !== null ? " · 차이 " + Math.abs(source - erp) + "원" : ""));
    }
  }
  if (values.balance !== null) warnings.push("미수금 · ERP 대조는 1C 입금 이관 후 가능합니다.");
  if (values.payment !== null && values.payment !== "") warnings.push("입금 상태 · ERP 대조는 1C 입금 이관 후 가능합니다.");
  return warnings;
}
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
