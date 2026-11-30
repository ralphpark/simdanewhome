import type { ErpBill } from "../../shared/erp-schema";

export const CUSTOMER_DATA_SOURCE_ID = "4220808e-1338-811b-9195-000bc9660c71";
export const BILLING_DATA_SOURCE_ID = "4220808e-1338-810a-85ea-000b1f4d7d4b";

export const BILL = {
  title: "청구",
  customer: "거래처",
  item: "품목",
  supplyCost: "공급가액",
  date: "계산서 발행일",
  requested: "발행 요청",
  status: "발행 상태",
  approval: "승인번호",
  error: "발행 오류",
  key: "볼타 발행키",
  reference: "발행 참조번호",
  industry: "계산서 업종",
  invoiced: "계산서 발행",
  number: "청구 번호",
} as const;

// 원본 공식은 비교만 하며 ERP 금액이나 입금 상태를 덮어쓰지 않는다.
export const billFormulaTypes = { 합계: "formula", 부가세: "formula", 미수금: "formula", "입금 상태": "formula" } as const;
export const ignoredBillTypes = {
  담당: "people", // 직원 매핑은 1C 이후. 원본 사람 ID는 저장하지 않는다.
  입금액: "number", "입금 기한": "date", 입금일: "date", "입금 내역": "relation", // 1C 입금
  계약: "relation", "포함 방문": "relation", // 2A 계약 · 2B 방문
} as const;
export const extraBillTypes = { 메모: "rich_text", "청구 월": "date", ...billFormulaTypes, ...ignoredBillTypes } as const;

export const CUSTOMER = {
  title: "거래처명",
  company: "상호(법인명)",
  businessNumber: "사업자번호",
  representative: "대표자명",
  address: "주소",
  businessType: "업태",
  businessItem: "종목",
  email: "계산서 이메일",
} as const;

export const STATUS = {
  ready: "미요청",
  pending: "발행 중",
  complete: "발행 완료",
  failed: "실패",
} as const;

export function legacyBillReference(pageId: string) {
  return "erp-" + pageId.replace(/-/g, "").toLowerCase();
}

export function hasOriginalIssueEvidence(bill: Pick<ErpBill,
  "notionInvoiced" | "notionStatus" | "notionReference" | "boltaReference" | "boltaKey" | "ntsTransactionId">) {
  return Boolean(
    bill.notionInvoiced ||
    bill.notionStatus === STATUS.complete ||
    bill.notionStatus === STATUS.pending ||
    bill.notionReference ||
    bill.boltaReference ||
    bill.boltaKey ||
    bill.ntsTransactionId,
  );
}
