export class ErpStoreError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export const billingReasons = {
  owner_missing: "승인할 수 있는 대표가 없습니다.",
  version_changed: "청구 내용이 변경되었습니다. 다시 조회해 주세요.",
  not_draft: "승인 요청을 보낼 수 있는 초안이 아닙니다.",
  amount_out_of_range: "청구 금액 범위를 확인해 주세요.",
  too_many_lines: "품목은 최대 16줄입니다.",
} as const;

export class BillingRuleError extends ErpStoreError {
  constructor(readonly reason: keyof typeof billingReasons, status = 409) {
    super(status, billingReasons[reason]);
  }
}
