import type { BillSummary } from "./erp-slack-billing";

export const confirmationWarning = "이 요청은 Claude 대화에서 만들어졌습니다. 내용이 맞는지 확인하세요.";
export const confirmActions = {
  create_visit:"내 방문 일정 등록",
  add_note: "메모 저장",
  create_bill_draft: "초안 저장",
  request_bill_approval: "승인 요청 보내기",
  create_quote_draft:"견적 초안 저장",
  create_opportunity: "기회 저장", schedule_activity: "할 일 예약",
} as const;
export type WriteTool = keyof typeof confirmActions;
export type ConfirmDetail = {
  tool: WriteTool;
  target: string;
  targetId: string;
  entity?: "client" | "site" | "channel" | "bill";
  billNo?: string | null;
  version?: number;
  title?: string | null;
  note?: string;
  site?: string | null;
  industry?: string | null;
  summary?: BillSummary;
  duplicates?: string[];
  approver?: string;
  quote?:{lines: {name:string;quantity:number;unit:string;unitSupply:number;discount:number;supplyAmount:number}[];supply:number;tax:number|null;total:number;validUntil:string;serviceKind:string};
  dueOn?:string; source?:string; expectedWon?:number|null;
};
