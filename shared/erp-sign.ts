import { z } from "zod";
import { cleanErpText, publicText, safeNote } from "./erp-validation";
import type { QuoteFields } from "./erp-quotes";

export const consentVersion = "계약-1", privacyVersion = "개인정보-1";
export const consentText =
  "계약 조건을 확인했습니다. 이 계약을 전자서명으로 체결하며 이 서명에 서명·기명날인과 같은 효력을 부여하는 데 동의합니다.";
export const privacyText =
  "계약 체결과 분쟁 시 증명을 위해 이름·소속·직위·서명·접속 IP·기기·열람 및 제출 시각을 기록합니다. 계약 증거는 계약 종료 회계연도 장부 폐쇄 후 10년, 미체결 초대의 열람 정보는 초대 종료 후 1년 보관합니다.";
const field = z.string().max(200).transform((v) => cleanErpText(v).trim()).pipe(z.string().min(1).max(80)).pipe(
  safeNote,
);
export const typedNameMismatch="서명자 이름과 타자 서명이 일치해야 합니다.";
export const signSubmit = z.object({
  name: field,
  capacity: field,
  consent: z.literal(true),
  consentVersion: z.literal(consentVersion),
  privacyVersion: z.literal(privacyVersion),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  signature: z.discriminatedUnion("method", [
    z.object({ method: z.literal("typed"), text: field }).strict(),
    z.object({
      method: z.literal("draw"),
      png: z.string().max(176000),
      strokes: z.number().int().min(1).max(2000),
    }).strict(),
  ]),
}).strict().refine(
  (v) => v.signature.method !== "typed" || v.signature.text === v.name,
  typedNameMismatch,
);
export type SignInput = z.infer<typeof signSubmit>;
export type SendSnapshot = {
  schemaVersion: 1;
  quoteId: string;
  quoteNo: string;
  revision: number;
  version: number;
  clientName: string;
  title: string;
  recipient: string;
  company: string | null;
  replyTo: string;
  serviceKind: QuoteFields["serviceKind"];
  total: number;
  tax: number | null;
  validUntil: string;
  hash: string;
  mode: "smtp" | "manual";
  completion: "양쪽에 완료본 송부";
};
export { deliveryLabels, purposes, signLabels, signStates } from "./erp-options";
import type { purposes } from "./erp-options";
export type Purpose = typeof purposes[number];
export const purposeLabels = {
  invitation: "서명 요청",
  signed_customer: "고객 완료 메일",
  signed_company: "회사 보관 메일",
} as const;
export const declineReasons = ["조건 조정 요청", "기관 지정 절차 필요", "계약 진행 중단", "기타"] as const;

export function quoteApprovalSummary(s: SendSnapshot) {
  return [
    publicText(s.title),
    s.quoteNo + " · " + s.revision + "판",
    s.serviceKind === "monthly" ? "월 합계 " + s.total + "원" : "총액 " + s.total + "원",
    "수신처 " + s.recipient,
    "회신 담당 " + s.replyTo,
    "회사 보관 " + (s.company ?? "메일 꺼짐"),
    "유효일 " + s.validUntil,
    s.mode === "manual" ? "승인 후 수동 전달" : "승인 후 서명 요청 메일 발송",
    s.completion,
  ].join("\n");
}
