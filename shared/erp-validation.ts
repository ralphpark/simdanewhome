import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { erpChannels, erpClients, erpSites } from "./erp-schema";
import { billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, paymentProviders, settlementBanks, visitCycles } from "./erp-options";

// A complete, grouped phone number or date separates the numbers on either side.
// Digit boundaries keep a substring of a longer account from qualifying as a phone/date.
const groupedPhone = /(?<!\d)(?<!\d-)0\d{1,2}[-. \t]+\d{3,4}[-. \t]+\d{4}(?!\d|-\d)/g;
const calendarDate = /(?<!\d)(?<!\d ?- ?)\d{4}([./-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?!\d| ?- ?\d)/g;

export function containsAccountNumber(value: string, mode: "freeText" | "alias" = "freeText"): boolean {
  const text = value.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s+/g, " ");
  const withoutDates = mode === "alias" ? text : text.replace(calendarDate, "|");
  const grouped = withoutDates.replace(/(?: ?-)+ ?/g, "-");
  if (mode === "alias" && grouped.search(groupedPhone) >= 0) return true;
  const candidate = mode === "alias" ? grouped : grouped.replace(groupedPhone, "|");
  return /\d{10}/.test(candidate.replace(/[ -]/g, ""));
}

export function containsPasswordAssignment(value: string): boolean {
  return /(?:비밀번호|비번|패스워드|password|passwd|pwd)\s*[:=]\s*\S/i.test(value.normalize("NFKC"));
}

export function isBusinessNumber(value: string): boolean {
  const digits = value.replace(/[-\s]/g, "");
  if (!/^\d{10}$/.test(digits) || /^0{10}$/.test(digits)) return false;
  const weights = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  const sum = weights.reduce((total, weight, i) => total + Number(digits[i]) * weight, 0)
    + Math.floor(Number(digits[8]) * 5 / 10);
  return (10 - sum % 10) % 10 === Number(digits[9]);
}

export const loginName = z.string().trim().regex(/^[a-z0-9._-]{3,30}$/, "영문 소문자·숫자·점·밑줄·붙임표로 3~30자를 입력해 주세요.");
export const slackUserId = z.string().trim().regex(/^U[A-Z0-9]{8,}$/, "U로 시작하는 슬랙 사용자 ID를 입력해 주세요.");
export const passwordInput = z.string().min(10, "비밀번호를 10자 이상 입력해 주세요.").max(256, "비밀번호는 256자까지 입력할 수 있습니다.");
const accountMessage = "계좌번호는 적지 않습니다. 별칭만 적어 주세요.";
const withoutAccount = (schema: z.ZodString) => schema.refine(value => !containsAccountNumber(value), accountMessage);
const memoText = z.string().max(5000, "5,000자까지 입력할 수 있습니다.");
// 이미 저장된 메모의 공백까지 그대로 보존한 채 덧붙인 최종 본문을 검사한다.
export const storedNote = withoutAccount(memoText)
  .refine(value => !containsPasswordAssignment(value), "비밀번호는 적지 않습니다.");
export const safeNote = z.string().trim().pipe(storedNote);
const domainName = new RegExp(String.raw`(?:[\p{L}\d](?:[\p{L}\d-]{0,62})\.)+(?:[\p{L}]{2,63}|xn--[a-z0-9-]{2,59})(?![\p{L}\d-])|(?:\d{1,3}\.){3}\d{1,3}`, "iu");
const controlCharacters = new RegExp(String.raw`[\p{Cc}\p{Cf}]`, "gu");
export function cleanErpText(raw: string, multiline = false): string {
  return raw.normalize("NFKC").replace(controlCharacters, c => multiline && c === "\n" ? c : "").normalize("NFC");
}
// Review details and billing snapshots contain only JSON data. Keep LF only in note fields.
export function cleanErpJsonText<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, (key, value) =>
    typeof value === "string" ? cleanErpText(value, key === "note") : value));
}
function filteredText(raw: string, kind: "label" | "text" | "source") {
  if (kind !== "label" && raw.length > 5000) return "가림";
  const normalized = raw.normalize("NFKC").replace(/\s+/g, " ").replace(controlCharacters, "");
  if (/비\s*밀\s*번\s*호|패스\s*(?:워드|코드)|pass\s*(?:word|wd|code)|pwd|비\s*번|현관|도어[락록]|출입\s*번호/i.test(normalized) ||
      (/\d{4,}/.test(normalized) && /출입|잠금|키패드|열쇠|누르|눌러|공동문|해제|암호|pin|entry|keypad|unlock/i.test(normalized))) return "가림";
  const value = normalized.replace(/[^\s<>()[\],;:"\\@]+@[^\s<>()[\],;:"\\@]+\.[^\s<>()[\],;:"\\@]+/g,"[이메일 가림]");
  if (value.includes("@")) return "가림";
  if (kind === "label") {
    const label = value.replace(/\s+/g, " ").trim();
    if (containsAccountNumber(label.replace(/\./g, " "), "alias")) return "가림";
    return Array.from(label).slice(0, 200).join("");
  }
  if (value.includes("//") || domainName.test(value) ||
      /(?:https?|ftp|file|javascript|data):|www\.|<[^>]+>|\]\s*\(|승인번호|발행키|인증키|계좌번호|출금|예치금|잔액|잔고|\d(?:[ .-]*\d){8,}/i.test(value)) return "가림";
  if (!safeNote.safeParse(value).success) return "가림";
  if (kind === "source") {
    // Slack uses the original safe note for its append-only optimistic update.
    return value === normalized && raw.replace(/[\n\r\t]/g, "").search(controlCharacters) === -1 ? raw : "가림";
  }
  return Array.from(value).slice(0, 200).join("");
}
export function publicText(raw: string) {
  return filteredText(raw, "text");
}
export function publicLabel(raw: string) {
  return filteredText(raw, "label");
}
export function botNote(value: string | null) {
  return value === null ? null : filteredText(value, "source");
}
export const activityNoteInput = z.string().transform(value => cleanErpText(value, true)).pipe(safeNote).refine(value => value.length > 0, "메모를 입력해 주세요.");
const aliasText = z.string().trim().pipe(memoText).refine(value => !containsAccountNumber(value, "alias"), accountMessage)
  .refine(value => !containsPasswordAssignment(value), "비밀번호는 적지 않습니다.");
export const staffNameInput = withoutAccount(z.string().trim().min(1, "이름을 입력해 주세요.").max(100, "이름은 100자까지 입력할 수 있습니다."));

const systemFields = { id: true, createdAt: true, updatedAt: true, archivedAt: true, sourceId: true } as const;
export const recordNameInput = z.string().transform(value => cleanErpText(value))
  .pipe(withoutAccount(z.string().trim().min(1, "이름을 입력해 주세요.").max(200, "200자까지 입력할 수 있습니다.")));
function optionalText(schema: z.ZodType<string, z.ZodTypeDef, string>) {
  return schema.nullish().transform(value => value || null).optional();
}
const short = z.string().trim().max(1000, "1,000자까지 입력할 수 있습니다.");
const shortText = optionalText(withoutAccount(short));
const phone = optionalText(short);
const note = optionalText(safeNote);
const email = optionalText(z.string().trim().refine(s => !s || z.string().email().max(254).safeParse(s).success, "이메일 주소를 확인해 주세요."));
const webAddress = optionalText(z.string().trim().max(2048).refine(value => {
  if (!value) return true;
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !url.username && !url.password
      && !Array.from(url.searchParams).some(([key, item]) => containsPasswordAssignment(key + "=" + item))
      && !containsPasswordAssignment(decodeURIComponent(url.hash));
  } catch { return false; }
}, "아이디·비밀번호가 포함되지 않은 http(s) 주소를 입력해 주세요."));
const ownerStaffId = z.string().uuid("담당 직원을 선택해 주세요.").nullish();

const clientFreeText = {
  name: recordNameInput, payerNames: shortText, legalName: shortText, representative: shortText,
  businessType: shortText, businessItem: shortText, contactPerson: shortText, address: shortText, memo: note,
};
const siteFreeText = {
  name: recordNameInput.optional(), address: shortText, contactPerson: shortText,
  preContact: note, accessNotes: note, careNotes: note,
};
const channelFreeText = {
  site: recordNameInput, paymentMethods: shortText, fee: shortText, settlementCycle: shortText,
  settlementAccountAlias: optionalText(aliasText), refundMethod: note, pgSupport: shortText, memo: note,
};
const freeTextFields = new Set(Object.keys({ ...clientFreeText, ...siteFreeText, ...channelFreeText }));

export function containsAccountInField(key: string, value: string): boolean {
  return freeTextFields.has(key) && containsAccountNumber(value, key === "settlementAccountAlias" ? "alias" : "freeText");
}

function selectionList<T extends string>(options: readonly [T, ...T[]]) {
  return z.array(z.enum(options)).max(options.length).transform(values => Array.from(new Set(values)));
}
export const clientInput = createInsertSchema(erpClients).omit(systemFields).extend({
  ...clientFreeText, status: z.enum(clientStatuses).optional(),
  categories: selectionList(clientCategories).optional(),
  billingMethod: z.enum(billingMethods).nullish(),
  monthlyFee: z.number().int("원 단위 정수로 입력해 주세요.").min(0, "0원 이상 입력해 주세요.").max(2147483647, "관리비가 허용 범위를 초과합니다.").nullish(),
  businessNumber: optionalText(z.string().trim().refine(value => !value || isBusinessNumber(value), "사업자등록번호 10자리와 검증 숫자를 확인해 주세요.").transform(value => value.replace(/[-\s]/g, ""))),
  invoiceEmail: email, email, phone, ownerStaffId,
}).strict();

export const siteInput = createInsertSchema(erpSites).omit(systemFields).extend({
  ...siteFreeText, clientId: z.string().uuid("거래처를 선택해 주세요."), visitCycle: z.enum(visitCycles).nullish(), phone,
}).strict();

export const channelInput = createInsertSchema(erpChannels).omit(systemFields).extend({
  ...channelFreeText, url: webAddress, purpose: z.enum(channelPurposes).nullish(), platform: z.enum(channelPlatforms).nullish(),
  pg: selectionList(paymentProviders).refine(values => !values.includes("결제 없음") || values.length === 1,
    "‘결제 없음’은 다른 결제사와 함께 선택할 수 없습니다.").optional(),
  settlementBank: z.enum(settlementBanks).nullish(),
  pgAdminUrl: webAddress, siteAdminUrl: webAddress, ownerStaffId,
}).strict();

export const clientPatch = clientInput.partial();
export const sitePatch = siteInput.omit({ clientId: true }).partial();
export const channelPatch = channelInput.partial();

export type ClientInput = z.infer<typeof clientInput>;
export type SiteInput = z.infer<typeof siteInput>;
export type ChannelInput = z.infer<typeof channelInput>;

export const billLinesInput = z.array(z.object({
  name:z.string().trim().min(1,"품목명을 입력해 주세요.").max(200).pipe(safeNote),
  supplyAmount:z.number().int().safe().positive("품목 공급가액은 1원 이상이어야 합니다."),
}).strict()).min(1,"품목을 입력해 주세요.").max(16,"품목은 최대 16줄입니다.");
