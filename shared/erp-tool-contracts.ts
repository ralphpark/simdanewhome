import { financeQuery, matchStates } from "./erp-payments";
import { z } from "zod";
import { approvalStates, billStatuses, taxTypes } from "./erp-options";
const uuid = z.string().uuid();
export const statuses = ["미요청", "발행 중", "발행 완료", "실패"] as const;
export function customerName(min: number) {
  return z.string().trim().refine((value) => {
    const length = Array.from(value).length;
    return length >= min && length <= 100;
  });
}
export const billReadRow = z.object({
  id: uuid,
  contentVersion: z.number().int().positive(),
  billNo: z.string().nullable(),
  customerNames: z.array(z.string().nullable()).nullable(),
  itemName: z.string().nullable(),
  supplyAmount: z.number().nullable(),
  writtenOn: z.string().nullable(),
  taxType: z.enum(taxTypes).nullable(),
  taxAmount: z.number().nullable(),
  totalAmount: z.number().nullable(),
  status: z.string(),
  workflowStatus: z.enum(billStatuses),
  lineItems: z.array(z.object({ name: z.string(), supplyAmount: z.number() })).nullish(),
  hasApprovalNumber: z.boolean(),
  lastApprovalState: z.enum(approvalStates).nullable(),
});

const term = customerName(2);
const day = z.string().date();
const n = z.number().int().safe();
const optional = <T extends z.ZodTypeAny>(schema: T) => schema.optional();
export const fields = {
  assignedTo:uuid,
  period:z.enum(["today","week"]),
  name: term,
  site: term,
  customer: term,
  clientId: z.string().uuid(),
  billId: z.string().uuid(),
  month: financeQuery.shape.month.unwrap(),
  from: day,
  to: day,
  amount: n.positive(),
  state: z.enum(matchStates),
  workflowStatus: z.enum(billStatuses),
  status: z.enum(statuses),
  unissued: z.boolean(),
  limit: n.min(1).max(20),
  cursor: z.string().max(100).regex(/^\d{1,9}\.[\w-]{43}$/),
};
export type Field = keyof typeof fields;
export const jsonFields: Record<Field, object> = {
  assignedTo:{type:"string",format:"uuid",description:"대표의 담당 직원 필터"},
  period:{type:"string",enum:["today","week"]},
  name: { type: "string", minLength: 2, maxLength: 100 },
  site: { type: "string", minLength: 2, maxLength: 100 },
  customer: { type: "string", minLength: 2, maxLength: 100 },
  clientId: { type: "string", format: "uuid" },
  billId: { type: "string", format: "uuid" },
  month: { type: "string", pattern: "^\\d{4}-(0[1-9]|1[0-2])$" },
  from: { type: "string", format: "date" },
  to: { type: "string", format: "date" },
  amount: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  state: { type: "string", enum: matchStates },
  workflowStatus: { type: "string", enum: billStatuses },
  status: { type: "string", enum: statuses },
  unissued: { type: "boolean" },
  limit: { type: "integer", minimum: 1, maximum: 20 },
  cursor: { type: "string", maxLength: 100 },
};
function contract(description: string, keys: Field[], paged = true, required: Field[] = []) {
  const names = paged ? [...keys, "limit", "cursor"] as Field[] : keys;
  return {
    description,
    json: {
      type: "object" as const,
      additionalProperties: false,
      properties: Object.fromEntries(names.map((k) => [k, jsonFields[k]])),
      required,
    },
    schema: z.object(
      Object.fromEntries(names.map((k) => [k, required.includes(k) ? fields[k] : optional(fields[k])])),
    ).strict(),
  };
}
export const contracts = {
  find_service_requests:contract("담당 고객 요청의 현장·접수 상태와 상세 링크를 조회합니다.",[]),
  find_visits:contract("오늘 또는 이번 주 현장 방문 일정을 조회합니다.",["period","assignedTo"]),
  find_subscriptions: contract("정기관리 구독의 월 합계·방문 주기·기간·상태를 조회합니다.", ["name"]),
  find_quotes: contract("견적 번호·판·월 합계 또는 단건 총액·유효일·서명 진행 상태를 조회합니다.", ["name"]),
  find_opportunities: contract("영업 기회·단계·담당·금액을 조회합니다.", ["name"]),
  find_tasks: contract("미완료 할 일과 기한을 조회합니다.", []),
  find_customers: contract("거래처 이름으로 조회합니다.", ["name"], true, ["name"]),
  find_sites: contract("현장 이름 또는 거래처 번호로 조회합니다.", ["name", "clientId"]),
  find_channels: contract("채널별 결제 수단, 정산 은행과 계좌 별칭을 조회합니다.", ["site"]),
  find_bills: contract("작성일 기준 청구와 세금계산서 상태를 조회합니다.", [
    "customer",
    "from",
    "to",
    "workflowStatus",
    "status",
    "unissued",
  ]),
  find_receivables: contract("공급월의 거래처별 미수를 조회합니다.", ["month", "clientId"]),
  find_receivable_bills: contract("공급월의 청구별 미수와 대조 여부를 조회합니다.", [
    "month",
    "clientId",
    "billId",
  ]),
  find_deposits: contract("가져온 은행 자료에서 확정 입금만 조회합니다.", ["from", "to", "amount", "state"]),
  get_today_summary: contract("오늘 입금과 이번 공급월의 미수 요약을 조회합니다.", [], false),
  get_payple_balance: contract("페이플에서 마지막으로 확인한 예치금과 시각을 조회합니다.", [], false),
};
export type Tool = keyof typeof contracts;
