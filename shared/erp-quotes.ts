import { z } from "zod";
import { billIndustries, lineAmounts } from "./erp-billing";
import { alignedTerm } from "./erp-subscriptions";
import { taxTypes } from "./erp-options";
import { cleanErpText, publicLabel, publicText, safeNote } from "./erp-validation";

const text = (max: number, multiline = false) =>
  z.string().transform((v) => cleanErpText(v, multiline).trim()).pipe(z.string().min(1).max(max)).pipe(
    safeNote,
  );
const email = z.string().transform((v) => cleanErpText(v).trim()).pipe(z.string().email().max(254));
const integer = z.number().int().safe(),
  uuid = z.string().uuid(),
  day = z.string().date().refine((v) => !v.startsWith("0000"), "날짜를 확인해 주세요.");
export const quoteTotalLabels = { monthly: "월 합계", once: "총액" } as const;
export const units = ["개", "회", "식", "월"] as const;
export const quoteLine = z.object({
  name: text(160),
  unit: z.enum(units),
  quantity: integer.positive(),
  unitSupply: integer.nonnegative(),
  discount: integer.nonnegative().default(0),
}).strict();
export const serviceTerms = z.object({
  description: text(4000, true).optional(),
  startOn: day.optional(),
  endOn: day.optional(),
  visitCycle: text(100).optional(),
  autoRenew: z.boolean().default(false),
  renewMonths: integer.min(1).max(120).default(1),
  noticeDays: integer.min(0).max(365).default(30),
  partialMonthRule: z.enum(["confirm", "prorate", "full"]).default("confirm"),
}).strict();
export const quoteFields = z.object({
  title: text(160),
  industry: z.enum(billIndustries),
  taxType: z.enum(taxTypes),
  lines: z.array(quoteLine).min(1).max(16),
  serviceKind: z.enum(["once", "monthly"]),
  serviceTerms: serviceTerms.default({}),
  recipient: email.nullable().default(null),
  writtenOn: day,
  validUntil: day.optional(),
  useSeal: z.boolean().default(false),
}).strict();
export const quoteReadRow = z.object({
  signingStatus: z.enum(["서명 요청 전","발송 승인 대기","전달 준비","서명 대기","서명 완료","거절","만료","회수"]),
  id: uuid,
  quoteNo: z.string().regex(/^Q-\d{4}-\d{6,}$/),
  title: z.string().transform(publicText),
  client: z.string().transform(publicLabel),
  revision: integer.positive(),
  serviceKind: quoteFields.shape.serviceKind,
  totalLabel: z.enum(["월 합계", "총액"]),
  total: integer,
  validUntil: day,
  frozen: z.boolean(),
}).refine(row => row.totalLabel === quoteTotalLabels[row.serviceKind]);
export type QuoteFields = z.infer<typeof quoteFields>;
export function defaultValidity(writtenOn: string) {
  const date = new Date(writtenOn + "T00:00:00Z");
  if (!Number.isFinite(date.getTime())) return "";
  date.setUTCDate(date.getUTCDate() + 30);
  return date.toISOString().slice(0, 10);
}
export function quoteAmounts(lines: QuoteFields["lines"], taxType: QuoteFields["taxType"]) {
  if (!lines.length || lines.length > 16) throw Error("품목을 1~16줄 입력해 주세요.");
  const expanded = lines.map((line) => {
    if (
      !Number.isSafeInteger(line.quantity) || line.quantity < 1 || !Number.isSafeInteger(line.unitSupply) ||
      line.unitSupply < 0 || !Number.isSafeInteger(line.discount) || line.discount < 0
    ) throw Error("수량·단가·할인을 원 단위 정수로 입력해 주세요.");
    const gross = line.quantity * line.unitSupply, supplyAmount = gross - line.discount;
    if (!Number.isSafeInteger(gross) || !Number.isSafeInteger(supplyAmount) || supplyAmount < 1) {
      throw Error("줄 공급가액과 할인액을 확인해 주세요.");
    }
    return { ...line, supplyAmount };
  });
  const { supply, tax, total } = lineAmounts(expanded, taxType);
  if (supply === null || total === null) throw Error("견적 금액이 허용 범위를 벗어났습니다.");
  return { lines: expanded, supply, tax, total };
}
export const quoteInput = quoteFields.extend({
  opportunityId: uuid,
  clientId: uuid,
  siteId: uuid.nullable().default(null),
}).strict().superRefine((v, ctx) => {
  if (
    !day.safeParse(v.validUntil ?? defaultValidity(v.writtenOn)).success ||
    (v.validUntil ?? defaultValidity(v.writtenOn)) < v.writtenOn
  ) ctx.addIssue({ code: "custom", path: ["validUntil"], message: "유효일을 작성일 이후로 선택해 주세요." });
  if (v.serviceTerms.endOn && v.serviceTerms.startOn && v.serviceTerms.endOn < v.serviceTerms.startOn) {
    ctx.addIssue({
      code: "custom",
      path: ["serviceTerms"],
      message: "종료일을 시작일 이후로 선택해 주세요.",
    });
  }
  const { autoRenew, startOn, endOn } = v.serviceTerms;
  if (v.serviceKind === "monthly" && autoRenew &&
      (!startOn || !endOn || !day.safeParse(startOn).success || !day.safeParse(endOn).success || !alignedTerm(startOn, endOn))) {
    ctx.addIssue({ code: "custom", path: ["serviceTerms","endOn"],
      message: "자동 갱신 종료일을 시작일 기준 개월 만료일로 선택해 주세요." });
  }
  try {
    quoteAmounts(v.lines, v.taxType);
  } catch (e) {
    ctx.addIssue({ code: "custom", path: ["lines"], message: (e as Error).message });
  }
});
export type QuoteInput = z.infer<typeof quoteInput>;
export const quoteCreate = z.object({ requestKey: uuid, input: quoteInput }).strict();
export const expectedQuote = z.object({ revision: integer.positive(), expectedVersion: integer.positive() })
  .strict();
export const quoteFilter = z.object({
  q: z.string().transform((v) => cleanErpText(v).trim()).pipe(z.string().max(100)).optional(),
  opportunityId: uuid.optional(),
  archived: z.enum(["true", "false"]).optional(),
}).strict();
export type QuoteTerms = Omit<QuoteFields, "lines"> & ReturnType<typeof quoteAmounts> & {
  schemaVersion: 1;
  templateVersion: string;
  consentVersion: string;
  sealVersion: string | null;
  validUntil: string;
  clientName: string;
  siteName: string | null;
  companyRecipient: string;
  supplier: {
    organizationName: string;
    identificationNumber: string;
    representativeName: string;
    address: string;
    businessType: string;
    businessItem: string;
    email: string;
  };
};
export type SignatureBox = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  origin: "bottom-left";
};
export const quoteCommand = z.object({
  opportunityId: uuid,
  title: text(160),
  industry: z.enum(billIndustries),
  taxType: z.enum(taxTypes),
  serviceKind: z.enum(["once", "monthly"]),
  lines: z.array(quoteLine).min(1).max(16),
  requestKey: uuid,
}).strict();
export type QuoteCommand = z.infer<typeof quoteCommand>;
export const quoteCommandProperties = {
  opportunityId: { type: "string", format: "uuid" },
  title: { type: "string", maxLength: 160 },
  industry: { type: "string", enum: billIndustries },
  taxType: { type: "string", enum: taxTypes },
  serviceKind: { type: "string", enum: ["once", "monthly"] },
  lines: {
    type: "array",
    minItems: 1,
    maxItems: 16,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["name", "unit", "quantity", "unitSupply"],
      properties: {
        name: { type: "string", maxLength: 160 },
        unit: { type: "string", enum: units },
        quantity: { type: "integer", minimum: 1 },
        unitSupply: { type: "integer", minimum: 0 },
        discount: { type: "integer", minimum: 0 },
      },
    },
  },
};
