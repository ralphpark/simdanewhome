import { reasons, releaseReasons, type PaymentActivityCode } from "@shared/erp-payments";
import { billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, paymentProviders, settlementBanks, visitCycles } from "@shared/erp-options";
import type { ErpChannel, ErpClient, ErpSite } from "@shared/erp-schema";

export type Kind = "clients" | "sites" | "channels";
export type FieldValue = string | number | string[] | null;
export type Values = Record<string, FieldValue>;
type FieldKind = "text" | "select" | "multi" | "email" | "tel" | "money" | "business" | "memo" | "url" | "staff" | "date";
export type Field = { key: string; label: string; type?: FieldKind; options?: readonly string[]; optionLabels?: Record<string, string>; required?: boolean; hint?: string };
export type FieldGroup = { title: string; fields: Field[] };
type Definition<T> = { title: string; fields: (Field & { key: keyof T })[] }[];
export const labels = { clients: "거래처", sites: "현장", channels: "채널·결제" };
export const entities = { clients: "client", sites: "site", channels: "channel" } as const;

const paymentActivityLabels: Record<PaymentActivityCode, string> = {
  ...releaseReasons,
  bill_rejected: "청구 반려", bill_withdrawn: "승인 철회", bill_failed: "발행 실패",
  non_bill_internal: "청구 아님 · " + reasons.internal, non_bill_pg: "청구 아님 · " + reasons.pg,
  non_bill_loan: "청구 아님 · " + reasons.loan, non_bill_other: "청구 아님 · " + reasons.other,
  non_bill_payple_withdrawal: "청구 아님 · 페이플 출금",
  non_bill_reverted: "청구 아님 해제", manual_match: "수동 연결",
  bill_number: "자동 연결 · 청구번호 확인", verified_payer_alias: "자동 연결 · 고정 입금자 확인",
  payment_settings_updated: "수납 설정 변경", payment_history_checked: "과거 수납 이력 대조 완료",
};
export function paymentActivityText(note: string | null) {
  if (!note || !Object.hasOwn(paymentActivityLabels, note)) return note;
  const label = paymentActivityLabels[note as PaymentActivityCode];
  const released = Object.hasOwn(releaseReasons, note) || ["bill_rejected","bill_withdrawn","bill_failed"].includes(note);
  return released ? "연결 해제 · " + label : label;
}

export function recordInitial(name: string) {
  return Array.from(name.trim().replace(/^법무법인\s+/, ""))[0] ?? "";
}

const clients: Definition<ErpClient> = [
  { title: "기본", fields: [
    { key: "name", label: "거래처명", required: true }, { key: "categories", label: "구분", type: "multi", options: clientCategories },
    { key: "status", label: "상태", type: "select", options: clientStatuses, required: true },
    { key: "ownerStaffId", label: "우리 담당", type: "staff" }, { key: "contactPerson", label: "고객 담당자" },
    { key: "phone", label: "연락처", type: "tel" }, { key: "email", label: "이메일", type: "email" }, { key: "address", label: "주소" },
  ] },
  { title: "계약·청구", fields: [
    { key: "billingMethod", label: "청구 방식", type: "select", options: billingMethods }, { key: "monthlyFee", label: "월 관리비", type: "money" },
    { key: "payerNames", label: "입금자명", hint: "여러 이름은 쉼표로 구분해 주세요." },
  ] },
  { title: "세금계산서 정보", fields: [
    { key: "legalName", label: "상호(법인명)" }, { key: "businessNumber", label: "사업자번호", type: "business" },
    { key: "representative", label: "대표자명" }, { key: "businessType", label: "업태" },
    { key: "businessItem", label: "종목" }, { key: "invoiceEmail", label: "계산서 이메일", type: "email" },
  ] },
  { title: "메모", fields: [{ key: "memo", label: "메모", type: "memo" }] },
];
const sites: Definition<ErpSite> = [
  { title: "기본", fields: [{ key: "name", label: "현장명", required: true }, { key: "address", label: "현장 주소" }] },
  { title: "현장 갈 때", fields: [
    { key: "visitCycle", label: "방문 주기", type: "select", options: visitCycles }, { key: "preContact", label: "사전 연락", type: "memo" },
    { key: "accessNotes", label: "주차·출입 요령", type: "memo" }, { key: "careNotes", label: "관리 유의사항", type: "memo" },
    { key: "contactPerson", label: "현장 담당자" }, { key: "phone", label: "연락처", type: "tel" },
  ] },
];
const channels: Definition<ErpChannel> = [
  { title: "채널 정보", fields: [{ key: "site", label: "사이트", required: true }, { key: "url", label: "사이트 주소", type: "url" },
    { key: "purpose", label: "용도", type: "select", options: channelPurposes }, { key: "platform", label: "운영 플랫폼", type: "select", options: channelPlatforms },
    { key: "ownerStaffId", label: "우리 담당", type: "staff" }] },
  { title: "결제·정산", fields: [{ key: "pg", label: "결제사", type: "multi", options: paymentProviders, hint: "‘결제 없음’은 단독으로 선택해 주세요." }, { key: "paymentMethods", label: "결제 수단" },
    { key: "fee", label: "수수료" }, { key: "settlementCycle", label: "정산 주기" }, { key: "settlementBank", label: "정산 은행", type: "select", options: settlementBanks },
    { key: "settlementAccountAlias", label: "정산 계좌 별칭", hint: "계좌번호는 적지 않습니다. 별칭만 적어 주세요." }] },
  { title: "환불·관리", fields: [{ key: "refundMethod", label: "환불 방법", type: "memo" }, { key: "pgSupport", label: "결제사 고객센터" },
    { key: "pgAdminUrl", label: "결제사 관리자", type: "url" }, { key: "siteAdminUrl", label: "사이트 관리자", type: "url" }] },
  { title: "메모", fields: [{ key: "memo", label: "메모", type: "memo" }] },
];
export const groups: Record<Kind, FieldGroup[]> = { clients, channels, sites };
export const fieldNames: Record<string, string> = Object.fromEntries(Object.values(groups).flat(2).flatMap(group => group.fields.map(field => [field.key, field.label])));
export function fieldLabel(entity: string, key: string) {
  const kind = Object.entries(entities).find(([, value]) => value === entity)?.[0] as Kind | undefined;
  return (kind && groups[kind].flatMap(group => group.fields).find(field => field.key === key)?.label) || fieldNames[key] || key;
}
Object.assign(fieldNames, { assignedTo: "담당자", role: "권한", active: "계정 상태", login: "아이디", slackUserId: "슬랙 사용자 ID", archivedAt: "보관일", clientId: "거래처",
  approvalId: "결재 번호", supplyAmount: "공급가액", taxAmount: "세액", totalAmount: "합계" });

export function formatValue(key: string, value: unknown) {
  if (value == null || value === "" || (Array.isArray(value) && value.length === 0)) {
    return key === "ownerStaffId" ? "지정 안 됨" : "미입력";
  }
  if (key === "monthlyFee" && typeof value === "number") return `${value.toLocaleString("ko-KR")}원`;
  if (key === "businessNumber") return String(value).replace(/^(\d{3})(\d{2})(\d{5})$/, "$1-$2-$3");
  if (key === "role") return value === "owner" ? "대표" : "직원";
  if (typeof value === "boolean") return value ? "활성" : "비활성";
  return Array.isArray(value) ? value.join(" · ") : String(value);
}

const seoulDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" });
// PostgreSQL timestamptz text can contain a space, six fractional digits and a bare +09 offset.
export function timeValue(value: string) {
  const iso = value.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1")
    .replace(/([+-]\d{2})(\d{2})$/, "$1:$2").replace(/(T.*[+-]\d{2})$/, "$1:00");
  return Date.parse(iso);
}
export function dateLabel(value: string | Date | null) {
  if (!value) return "미입력";
  const time = typeof value === "string" ? timeValue(value) : value.getTime();
  return Number.isFinite(time) ? seoulDate.format(time) : "미입력";
}
const seoulClock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function clockLabel(value: string) {
  const time = timeValue(value);
  return Number.isFinite(time) ? seoulClock.format(time) : "";
}
