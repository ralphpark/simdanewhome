import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { billIndustries, lineAmounts, singleLine, monthEnd, type Deadline } from "../../shared/erp-billing";
import { billStatuses, taxTypes } from "../../shared/erp-options";
import type { ErpBill, ErpClient, ErpSite } from "../../shared/erp-schema";
import { billLinesInput, cleanErpJsonText, cleanErpText, safeNote, isBusinessNumber } from "../../shared/erp-validation";
import type { BoltaClient, TaxInvoiceEnvironment } from "../bolta-client";
import { BillingRuleError, ErpStoreError } from "./error";
import { supplierForIndustry } from "./supplier";

export const conflict = (message = "처리 상태나 내용이 바뀌었습니다. 다시 확인해 주세요.") =>
  new ErpStoreError(409, message);
export const missing = () => new ErpStoreError(404, "항목을 찾을 수 없습니다.");
export const denied = () => new ErpStoreError(403, "지정된 대표만 처리할 수 있습니다.");
export const unavailable = () => new ErpStoreError(503, "볼타 연결 또는 마감일을 확인할 수 없습니다. 다시 시도해 주세요.");
export const expired = "마감 경과 · 대표 또는 세무사에게 지연 발급 절차를 확인하세요.";
const id = z.string().uuid();
const shortText = z.string().trim().min(1).max(200).pipe(safeNote);
export const reason = z.string().trim().min(1, "사유를 입력해 주세요.").max(500).pipe(safeNote);
export const version = z.number().int().safe().positive();
const day = z
  .string()
  .date()
  .refine((s) => !s.startsWith("0000"));
const month = day.refine((s) => s.endsWith("-01"), "공급월의 첫날을 입력해 주세요.");
const fields = z
  .object({
    title: shortText,
    clientId: id.nullable(),
    siteId: id.nullable(),
    supplyMonth: month.nullable(),
    writtenOn: day.nullable(),
    industry: z.enum(billIndustries).nullable(),
    taxType: z.enum(taxTypes).nullable(),
    supplyAmount: z.number().int().safe().positive().nullable(),
    itemName: shortText.nullable(),
    lineItems: billLinesInput,
  })
  .strict();
export const createBillInput = fields.partial().extend({ title: shortText, requestKey: id }).strict();
export const patchBillInput = fields
  .partial()
  .extend({ expectedVersion: version, expectedStatus: z.enum(billStatuses) })
  .strict();
export const requestInput = z
  .object({ expectedVersion: version, requestKey: id, assignedTo: id.optional(), duplicateIds: z.array(id).default([]) })
  .strict();
export const decisionInput = z
  .object({ expectedVersion: version, reason: reason.optional(), reconfirmed: z.literal(true).optional() })
  .strict();
export const actionInput = z.object({ expectedVersion: version, reason: reason.optional() }).strict();
export const reviewInput = z
  .object({
    expectedVersion: version,
    target: z.enum(["issued", "issuing", "draft", "failed"]),
    reason,
    reference: z.string().trim().min(1).max(180).optional(),
    issuanceKey: z.string().trim().min(1).max(180).optional(),
    environment: z.enum(["test", "live"]),
    confirmed: z.literal(true),
  })
  .strict();
export type RequestInput = z.infer<typeof requestInput>;
export type DecisionInput = z.infer<typeof decisionInput>;
export type ReviewInput = z.infer<typeof reviewInput>;
type LineFields = {itemName?: string | null; supplyAmount?:number | null; lineItems?: ErpBill["lineItems"]};
export function normalizedLines(fields:LineFields, previous?:LineFields) {
  if (fields.lineItems && (fields.itemName !== undefined || fields.supplyAmount !== undefined))
    throw new ErpStoreError(400,"줄 품목과 단일 품목 입력을 함께 보낼 수 없습니다.");
  if (previous && !fields.lineItems && fields.itemName === undefined && fields.supplyAmount === undefined) return {};
  if (previous?.lineItems && previous.lineItems.length>1 && !fields.lineItems)
    throw conflict("여러 줄 청구는 전체 품목 목록으로 수정해 주세요.");
  const lines=fields.lineItems ?? singleLine(fields.itemName === undefined ? previous?.itemName : fields.itemName,
    fields.supplyAmount === undefined ? previous?.supplyAmount : fields.supplyAmount);
  if (!lines) {
    if (previous && !previous.lineItems) return {lineItems:null}; // 미완성 과거 자료
    throw new ErpStoreError(400,"품목명과 공급가액을 입력해 주세요.");
  }
  const valid=billLinesInput.parse(lines), amounts=lineAmounts(valid,null);
  if (amounts.supply === null) throw new BillingRuleError("amount_out_of_range", 400);
  return {lineItems:valid,itemName:valid[0].name,supplyAmount:amounts.supply};
}
export function defaults(input: z.infer<typeof createBillInput>) {
  const { requestKey, ...data } = input;
  return {
    ...data, ...normalizedLines(data),
    writtenOn: data.writtenOn === undefined && data.supplyMonth ? monthEnd(data.supplyMonth.slice(0, 7)) : data.writtenOn,
    industry: data.industry ?? "정기 식물관리",
  };
}
export const seoulDay = (date: Date) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short" }).format(date);
export async function deadline(bolta: BoltaClient | null, date: string | null, now: () => Date): Promise<Deadline> {
  if (!date) throw new ErpStoreError(400, "작성일을 입력해 주세요.");
  if (!bolta) throw unavailable();
  try {
    const result = await bolta.getIssueDueDate(date);
    if (result.date !== date || !day.safeParse(result.issueDueDate).success) throw unavailable();
    const today = seoulDay(now());
    return {
      date,
      issueDueDate: result.issueDueDate,
      today,
      days: (Date.parse(result.issueDueDate) - Date.parse(today)) / 86400000,
    };
  } catch {
    throw unavailable();
  }
}
export type BillContext = { bill: ErpBill; client?: ErpClient; site?: ErpSite };
export function validInvoiceClient(client: ErpClient) {
  const invalid = (message:string):never=>{throw new ErpStoreError(400,message);};
  if (client.status !== "진행중") invalid("진행중인 거래처만 발행을 요청할 수 있습니다.");
  if (!client.invoiceEmail)
    invalid("거래처에 계산서 수신 이메일이 없습니다. 거래처 상세에서 이메일을 등록한 뒤 다시 요청해 주세요.");
  if (!client.businessNumber?.trim()) invalid("거래처에 사업자번호가 없습니다. 거래처 상세에서 등록한 뒤 승인 요청해 주세요.");
  const number = client.businessNumber?.replace(/[-\s]/g, "") ?? "";
  if (
    !isBusinessNumber(number) ||
    !client.legalName?.trim() ||
    !client.representative?.trim() ||
    !z.string().email().safeParse(client.invoiceEmail).success
  ) {
    invalid("거래처의 사업자번호·상호·대표자·계산서 이메일을 확인해 주세요.");
  }
  return number;
}
export function snapshot(context: BillContext, environment: TaxInvoiceEnvironment, schemaVersion: 1 | 2 = 1) {
  if (schemaVersion !== 1 && schemaVersion !== 2) throw conflict();
  // Version 1 approvals must still compare against the exact data the employee originally approved.
  const { bill, client: originalClient, site } = context;
  const b = schemaVersion === 2 ? cleanErpJsonText(bill) : bill;
  // Recipient identifiers always use their original domain validation.
  const client = originalClient && schemaVersion === 2
    ? { ...cleanErpJsonText(originalClient), invoiceEmail: originalClient.invoiceEmail, businessNumber: originalClient.businessNumber }
    : originalClient;
  const invalid = (message: string): never => {
    throw new ErpStoreError(400, message);
  };
  if (!client || client.archivedAt || client.id !== b.clientId)
    throw new ErpStoreError(400, "사용 중인 거래처를 선택해 주세요.");
  const number=validInvoiceClient(client);
  if (b.siteId && (!site || site.archivedAt || site.clientId !== client.id))
    invalid("거래처에 속한 사용 중인 현장을 선택해 주세요.");
  if (
    !shortText.safeParse(b.title).success ||
    !shortText.safeParse(b.itemName).success ||
    !month.safeParse(b.supplyMonth).success ||
    !day.safeParse(b.writtenOn).success ||
    !z.enum(billIndustries).safeParse(b.industry).success
  )
    invalid("제목·품목·공급월·작성일·업종을 확인해 주세요.");
  const lines = billLinesInput.parse(b.lineItems ?? singleLine(b.itemName,b.supplyAmount));
  const { supply, tax, total } = lineAmounts(lines, b.taxType);
  if (supply !== b.supplyAmount || total === null || total !== b.totalAmount || tax !== b.taxAmount) invalid("금액과 과세유형을 확인해 주세요.");
  const invoice = {
    date: b.writtenOn!,
    purpose: "CLAIM",
    taxType: b.taxType!,
    supplier: supplierForIndustry(b.industry),
    trustee: null,
    description: null,
    supplied: {
      identificationNumber: number,
      taxRegistrationId: null,
      organizationName: client.legalName!,
      representativeName: client.representative!,
      address: client.address || null,
      businessType: client.businessType || null,
      businessItem: client.businessItem || null,
      managers: [{ email: client.invoiceEmail! }],
    },
    items: lines.map(line=>({
      date:b.writtenOn!,name:line.name,unitPrice:null,quantity:null,supplyCost:line.supplyAmount,
      tax:lineAmounts([line],b.taxType).tax,description:null,
    })),
  };
  return {
    schemaVersion,
    environment,
    billId: b.id,
    clientId: client.id,
    siteId: b.siteId,
    siteName: site && schemaVersion === 2 ? cleanErpText(site.name) : site?.name ?? null,
    title: b.title,
    clientName: client.name,
    industry: b.industry,
    supplyMonth: b.supplyMonth,
    version: b.contentVersion,
    supplyAmount: b.supplyAmount!,
    taxAmount: tax,
    totalAmount: total!,
    invoice,
  };
}
export type Snapshot = ReturnType<typeof snapshot>;
export type Submission = Snapshot & { request: RequestInput };
export function approvalView(value: Snapshot) {
  const { organizationName, businessType, businessItem } = value.invoice.supplier;
  return { ...value, invoice: { ...value.invoice, supplier: { organizationName, businessType, businessItem } } };
}
export function snapshotMatches(submission: Submission, context: BillContext, environment: TaxInvoiceEnvironment) {
  const { request, ...original } = submission;
  try {
    return isDeepStrictEqual(original, snapshot(context, environment, original.schemaVersion));
  } catch {
    return false;
  }
}
