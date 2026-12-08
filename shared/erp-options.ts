// Text values match the Notion choices and are also the labels in the ERP.
export const clientStatuses = ["진행중", "일시중지", "종료"] as const;
export const clientCategories = ["정기관리", "정원", "실내 큐레이션", "교육", "납품", "기타"] as const;
export const billingMethods = ["월 정액", "건별", "혼합"] as const;
export const visitCycles = ["주 1회", "월 2회", "월 1회", "비정기"] as const;
export const channelPurposes = ["쇼핑몰", "공식 홈페이지", "판매 플랫폼", "운세 서비스"] as const;
export const channelPlatforms = ["카페24", "자체 운영(Vercel·Supabase)", "기타"] as const;
export const paymentProviders = ["토스페이먼츠", "페이플", "나이스페이", "Dodo Payments", "결제 없음"] as const;
export const multiSelectOptions = { categories: clientCategories, pg: paymentProviders } as const;
export function isMultiSelect(key: string): key is keyof typeof multiSelectOptions {
  return Object.hasOwn(multiSelectOptions, key);
}
// 단일 선택 시절의 조회 응답도 현재의 여러 값 칸으로 표시한다.
export function selectionValues(value: string | string[] | null): string[] {
  return Array.isArray(value) ? value : value === null ? [] : [value];
}
export const settlementBanks = ["국민은행", "농협은행", "없음"] as const;
export const staffRoles = ["owner", "member"] as const;
export const roleLabels = { owner: "대표", member: "직원" } as const;
export const activityEntities = ["client", "site", "channel", "staff", "auth", "bill", "approval", "bank_import", "bank_transaction", "payment_settings", "opportunity", "task", "quote", "visit", "site_asset", "visit_rule", "closed_day", "visit_extra", "service_request", "visit_survey", "cost"] as const;
export const costCategories = ["hosting", "database", "domain", "email", "software", "other"] as const;
export const costCycles = ["monthly", "yearly"] as const;
export const costCurrencies = ["KRW", "USD"] as const;
export const activityActions = ["read", "create", "update", "archive", "restore", "note", "import", "login", "login_failed", "password", "unlock",
  "request_approval", "approve", "reject", "close_approval", "withdraw", "cancel", "reopen", "issue", "reconcile", "resolve_review"] as const;
export const actionLabels = { read: "조회", create: "생성", update: "수정", archive: "보관", restore: "복원", note: "메모", import: "가져오기", login: "로그인", login_failed: "로그인 실패", password: "비밀번호 변경", unlock: "잠금 해제",
  request_approval: "승인 요청", approve: "승인", reject: "반려", close_approval: "결재 종료", withdraw: "철회",
  cancel: "취소", reopen: "초안 복귀", issue: "발행", reconcile: "대조", resolve_review: "이관 확인" } as const;

export const billStatuses = ["draft", "requested", "approved", "issuing", "issued", "failed", "cancelled", "review"] as const;
export type BillStatus = typeof billStatuses[number];
export const billStatusLabels = {
  draft: "초안", requested: "승인 요청", approved: "승인됨", issuing: "발행 중",
  issued: "발행 완료", failed: "실패", cancelled: "취소", review: "확인 필요"
} as const;
export const taxTypes = ["TAXABLE", "TAX_FREE"] as const;
export const taxTypeLabels = { TAXABLE: "과세 세금계산서", TAX_FREE: "면세 계산서" } as const;
export const approvalStates = ["pending", "approved", "rejected", "closed", "consumed"] as const;
export const approvalStateLabels = { pending: "대기", approved: "승인", rejected: "반려", closed: "종료", consumed: "발행에 사용" } as const;
export const activityEntityLabels = { client: "거래처", site: "현장", channel: "채널", staff: "직원", auth: "인증", bill: "청구", approval: "결재", bank_import: "입금 가져오기", bank_transaction: "은행 거래", payment_settings: "수납 설정", visit: "방문", site_asset: "관리 대상" } as const;

export const opportunityStages = ["inquiry", "consult", "sent", "signed", "lost"] as const;
export type OpportunityStage = typeof opportunityStages[number];
export const opportunityStageLabels = { inquiry: "문의", consult: "상담", sent: "견적 발송", signed: "서명 완료", lost: "실패" };
export const opportunitySources = ["booking", "b2b", "phone", "referral", "email", "other"] as const;
export const opportunitySourceLabels = { booking: "홈페이지 예약", b2b: "홈페이지 B2B 문의", phone: "전화", referral: "소개", email: "이메일", other: "기타" };

export const signStates = ["preparing","open","signed","declined","expired","revoked"] as const;
export const signLabels = {preparing:"전달 준비",open:"서명 대기",signed:"서명 완료",declined:"거절",expired:"만료",revoked:"회수"} as const;
export const deliveryLabels = {off:"자동 메일 꺼짐",pending:"대기",sending:"전송 중",accepted:"메일 서버 접수",manual_done:"수동 전달함",failed:"실패",review:"접수 확인 필요"} as const;
export const purposes = ["invitation","signed_customer","signed_company"] as const;
