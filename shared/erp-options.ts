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
export const activityEntities = ["client", "site", "channel", "staff", "auth"] as const;
export const activityActions = ["create", "update", "archive", "restore", "note", "import", "login", "login_failed", "password", "unlock"] as const;
export const actionLabels = { create: "생성", update: "수정", archive: "보관", restore: "복원", note: "메모", import: "가져오기", login: "로그인", login_failed: "로그인 실패", password: "비밀번호 변경", unlock: "잠금 해제" } as const;
