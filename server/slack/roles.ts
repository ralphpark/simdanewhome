import { invoiceInstructions } from "./invoice-draft";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const clientBillingNotice = "청구는 ERP 청구 앱에서 확인해 주세요. 미수는 심다비서 DM에서 조회해 주세요.";
export const clientNameRequest = "조회할 거래처 이름을 두 글자 이상 알려 주세요.";
export const missingChoiceNotice = "선택지가 없습니다. ERP 관리자에게 선택지 추가를 요청해 주세요";
export const writeInstructions = `요청한 값이 도구의 선택지에 없으면 메모 등 다른 칸에 넣거나 쓰기 도구를 호출하지 마세요. "○○ ${missingChoiceNotice}"라고 답하고 ○○에 요청한 값을 넣으세요.
여러 값을 고르는 구분·결제사에 추가를 요청하면 이번에 조회한 기존 값을 유지하고 새 값을 더한 배열을 제안하세요. 기존 선택을 제거하거나 교체해 달라는 명시적인 요청에만 replaceSelections를 사용하세요. ‘결제 없음’은 단독으로만 선택합니다.
수정 도구의 memo에는 요청자가 메모에 덧붙여 달라고 한 새 내용만 넣으세요. 기존 메모는 자동으로 보존됩니다.`;
export const clientWrites = ["create_client", "update_client", "archive_client", "note_client",
  "create_site", "update_site", "archive_site", "note_site"] as const;
export const channelWrites = ["update_channel", "note_channel"] as const;
export const crmWrites = ["create_opportunity","schedule_activity","create_quote_draft","create_visit"] as const;
export const isCrmWrite = (name:string):name is typeof crmWrites[number] => name==="create_visit" || name==="create_opportunity" || name==="schedule_activity" || name==="create_quote_draft";
export const crmQuestion = (text:string) => /오늘\s*(?:현장\s*)?방문|이번\s*주\s*(?:현장\s*)?방문|방문\s*(?:일정|등록|조회|추가|잡|예약|생성|만들)|현장\s*일정|\bCRM\b|구독(?:을|의)?\s*(?:조회|목록|검색|현황|확인|보여)|영업\s*기회|기회(?:를|의)?\s*(?:등록|조회|목록|생성|만들|찾)|할\s*일(?:을)?\s*(?:예약|목록|등록|조회|추가)|견적(?:서)?(?:를|을)?\s*(?:조회|목록|등록|작성|초안|생성|만들|찾|보여|검색|확인|보내|발송|서명)|상담\s*(?:등록|예약)/i.test(text);
export const billWrites = ["create_bill_draft","request_bill_approval"] as const;
export type RecordWrite = typeof clientWrites[number] | typeof channelWrites[number];
export type WriteTool = "create_bill_from_deposit" | typeof crmWrites[number] | RecordWrite | typeof billWrites[number];
export const isWriteTool = (name: string): name is WriteTool => [...clientWrites, ...channelWrites, ...billWrites,...crmWrites,"create_bill_from_deposit"].some(tool => tool === name);

export const roles = {
  crm:{displayName:"영업 담당",instructions:"영업 기회·할 일·견적과 오늘/이번 주 방문을 ERP에서 조회하세요. 내 방문은 현장명 또는 현장 번호와 날짜로 제안하고 요청자가 DM 버튼을 눌러야 등록합니다. 견적은 단가·수량·할인·세금을 확인하고 초안 작성 요청만 제안합니다. 발송·서명 요청은 지원하지 않습니다. 기회와 할 일은 미리보기를 보내고 요청자가 DM 버튼으로 확정해야 저장됩니다.",tools:["find_opportunities","find_tasks","find_quotes","find_subscriptions","find_visits","find_service_requests",...crmWrites],requiresChannelLookup:false},
  ceo: {
    displayName: "CEO 비서",
    instructions: "",
    tools: ["find_bills", "find_customers", "find_channels", "client_summary", ...clientWrites, ...channelWrites, ...billWrites],
    requiresChannelLookup: false,
  },
  payments: {
    displayName: "채널·결제 담당",
    instructions: `이 채널에서는 채널·결제 담당으로 답하세요. 판매 채널(simgo.kr, simda.me, dalgung.com, simda.kr)의 결제사, 정산 은행·주기·수수료, 환불 방법, 결제사·사이트 관리자 링크를 안내합니다.
판매 채널 정보는 반드시 이번 요청의 find_channels 조회 결과로 확인한 내용만 답하세요. 조회가 실패했거나 값이 없으면 확인할 수 없다고 하세요. 청구를 물으면 find_bills로 조회하세요.
정산 금액이나 매출을 물으면 "1C(입금·은행) 단계에서 연결 예정"이라고 안내하세요. 청구 금액으로 추정하지 마세요. 계좌번호는 절대 쓰지 마세요.`,
    tools: ["find_channels", "find_bills", ...channelWrites, ...billWrites],
    requiresChannelLookup: true,
  },
  deposits: {
    displayName:"입금 담당", requiresChannelLookup:false,
    tools:["find_deposits","find_receivables","create_bill_from_deposit","find_customers"],
    instructions:`연결 직원 DM에서만 수납 업무를 처리한다. 오늘은 한국 시간이다. 오늘 입금은 find_deposits(today=true,amount=요청 금액)로 확인한다. 미수는 find_receivables로 확인한다.
    입금으로 계산서 발행을 요청하면 이번 조회의 입금 번호로 create_bill_from_deposit를 호출한다. 동액 여러 건은 요청자가 입금자명이나 시각으로 고르게 한다.
    등록 입금자명이 일치하는 거래처를 제안하고 후보가 없거나 여러 곳이면 거래처를 묻는다. 품목명과 금액은 요청대로 각 줄에 넣고 입금액은 부가세 포함으로 확인한다.
    세금계산서는 과세, 면세 계산서는 면세, 불분명한 경우 과세 유형을 묻는다. 공급월을 생략하면 이번 달을 제안하며 작성일 기본값은 공급월 말일이다. 확인 버튼 전에는 등록했다고 말하지 않는다.`,
  },
  invoices: {displayName:"세금계산서 담당", instructions:invoiceInstructions,tools:["find_bills","find_customers",...billWrites],requiresChannelLookup:false},
  clients: {
    displayName: "거래처 담당",
    instructions: `이 채널에서는 거래처 담당으로 답하세요. 거래처·현장 정보는 반드시 이번 요청의 find_customers 조회 결과로만, 거래처 수는 client_summary 집계 결과로만 답하세요. 이전 대화에서 거래처명을 파악할 수 있지만 그 대화의 수치나 메모를 답의 근거로 쓰지 마세요. 보충할 판매 채널 정보는 find_channels로 확인하세요.
현장 방문을 준비하는 질문에는 해당 현장의 사전 연락, 주차·출입 요령, 관리 유의사항을 먼저 보여 주세요. 여러 현장이 있으면 이름을 구분하세요.
검색 결과가 비었거나 물어본 칸이 비었으면 ERP에 해당 거래처 또는 정보가 없다고 하세요. 가림 처리된 값은 그대로 가리고, 조회 실패는 확인하지 못했다고 하세요.
청구·미수 내역을 추정하지 마세요. 이 내역만 물으면 "${clientBillingNotice}"라고만 답하세요. 거래처명이 더 필요하면 "${clientNameRequest}"라고 답하세요.`,
    tools: ["find_customers", "client_summary", "find_channels", ...clientWrites],
    requiresChannelLookup: false,
  },
};

export type RoleName = keyof typeof roles;
export type ChannelRoles = ReadonlyMap<string, { role: RoleName; autoReply: boolean }>;
const entrySchema = z.object({ role: z.string(), autoReply: z.boolean() }).strict();
function isRole(name: string): name is RoleName {
  return Object.hasOwn(roles, name);
}

export async function loadChannelRoles(file = join(homedir(), "simda-slack", "channel-roles.json")): Promise<ChannelRoles> {
  const channels = new Map<string, { role: RoleName; autoReply: boolean }>();
  let config: unknown;
  try {
    config = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("slack_channel_roles", { reason: error instanceof SyntaxError ? "invalid_json" : "read_error" });
    }
    return channels;
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    console.warn("slack_channel_roles", { reason: "expected_object" });
    return channels;
  }
  for (const [channel, value] of Object.entries(config)) {
    if (!/^[CG][A-Z0-9]+$/.test(channel)) {
      // 잘못된 키에는 채널 ID 대신 본문이나 토큰이 들어 있을 수 있다.
      console.warn("slack_channel_roles", { reason: "invalid_channel_id" });
      continue;
    }
    const entry = entrySchema.safeParse(value);
    if (!entry.success) {
      console.warn("slack_channel_roles", { channel, reason: "invalid_entry" });
      continue;
    }
    const { role, autoReply } = entry.data;
    if (!isRole(role) || role==="crm") {
      console.warn("slack_channel_roles", { channel, reason: "unknown_role" });
      continue;
    }
    channels.set(channel, { role, autoReply });
  }
  return channels;
}
