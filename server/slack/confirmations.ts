import { randomUUID } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import { ZodError } from "zod";
import {crmProposal, prepareWrite, ToolError, type TargetRecords, type WriteProposal, type createBotWriteApi } from "./erp-tools";
import { isCrmWrite, isWriteTool, missingChoiceNotice } from "./roles";

type Chat = Pick<WebClient["chat"], "postMessage" | "postEphemeral" | "update">;
type Target = { channel: string; thread_ts?: string };
export type Interaction = { ack(): Promise<void>; body: {
  type: string; team?:{id:string}; user?: { id: string }; channel?: { id: string }; message?: { ts: string };
  state?:{values?:Record<string,Record<string,{selected_date?:string|null}>>};
  actions?: { action_id: string; value?: string }[];
} };
const ttl = 10 * 60_000;
const confirm = "erp_register", cancel = "erp_cancel";
const expired = "만료된 요청입니다. 다시 요청해 주세요.";

function proposalError(error: unknown) {
  if (error instanceof ToolError) return error.message;
  if (error instanceof ZodError) {
    if (error.issues.some(issue => issue.code === "invalid_enum_value")) {
      return "요청한 " + missingChoiceNotice + ".";
    }
    const issue = error.issues.find(issue => /[가-힣]/.test(issue.message) && issue.code === "custom");
    return issue?.message ?? "입력한 항목과 값을 확인해 주세요.";
  }
  return "등록 제안을 준비하지 못했습니다.";
}

export function createConfirmations(chat: Chat, api: ReturnType<typeof createBotWriteApi>, now = Date.now, team?:string) {
  // ponytail: 한 봇 프로세스의 메모리만 사용한다. 재시작하면 이전 확인 버튼은 만료된다.
  const pending = new Map<string, { user: string; channel: string; proposal: WriteProposal; expires: number }>();
  // Slack 메시지 갱신만 실패한 경우에도 다음 클릭으로 같은 결과를 다시 표시할 수 있다.
  const locations = new Map<string,{channel:string;ts:string;crm:boolean}>();
  const outcomes = new Map<string, Promise<string>>();

  async function propose(user: string, target: Target, tool: { name: string; input: unknown }, targets: TargetRecords) {
    if(isCrmWrite(tool.name) && (!team || !target.channel.startsWith("D"))) return "이 등록 요청은 요청자 DM에서 확인해 주세요.";
    if(tool.name==="create_bill_from_deposit" && !target.channel.startsWith("D")) return "입금 연결은 요청자 DM에서 확인해 주세요.";
    if (!isWriteTool(tool.name)) return "지원하지 않는 변경입니다.";
    let proposal: WriteProposal;
    let staff;
    try {
      staff = await api.linkedStaff(user,isCrmWrite(tool.name));
      if (!staff) return "ERP 직원 연결이 필요합니다. 설정 › 직원에서 슬랙 사용자 ID를 연결해 주세요.";
      proposal = tool.name==="create_visit"?await api.visitProposal(user,tool.input,staff.id):tool.name==="create_quote_draft"?await api.quoteProposal(user,tool.input,targets,staff.id):isCrmWrite(tool.name) ? crmProposal(tool.name,tool.input,targets) : tool.name === "create_bill_draft" || tool.name === "request_bill_approval" || tool.name==="create_bill_from_deposit"
        ? await api.billProposal(user, tool.name, tool.input, targets) : prepareWrite(tool.name, tool.input, targets);
      if(isCrmWrite(tool.name)) {
        if(!staff.id) return "ERP 직원 연결을 다시 확인해 주세요.";
        proposal.body={...proposal.body,expectedStaffId:staff.id};
      }
    } catch (error) { return proposalError(error); }

    const id = user + "." + randomUUID();
    pending.set(id, { user, channel: target.channel, proposal, expires: now() + ttl });
    setTimeout(() => pending.delete(id), ttl).unref();
    const summary = staff.name + "님의 등록 요청\n" + proposal.summary;
    // plain_text로 표시해 메모 속 링크·멘션·서식이 확인 화면의 의미를 바꾸지 않게 한다.
    const chunks = [];
    const characters = Array.from(summary);
    for (let start = 0; start < characters.length; start += 2800) chunks.push(characters.slice(start, start + 2800).join(""));
    try {
      const posted=await chat.postMessage({ ...target, text: "ERP 등록 요청 · " + proposal.summary.split("\n")[0],
        blocks: [...chunks.map((text,i) => ({ type: "section" as const,...(isCrmWrite(tool.name) && {block_id:"crm_reply:confirm"+i}),...(tool.name==="create_bill_from_deposit" && {block_id:"finance_reply:bill"+i}), text: { type: "plain_text" as const, text, emoji: false } })),
          { type: "actions", elements: [
            { type: "button", action_id: confirm, value: id, style: "primary", text: { type: "plain_text", text: tool.name==="create_bill_from_deposit"?"등록하고 승인 요청":"등록" } },
            { type: "button", action_id: cancel, value: id, text: { type: "plain_text", text: "취소" } },
          ] }] });
      if(tool.name==="create_bill_from_deposit" || isCrmWrite(tool.name)){
        if(!posted.ts || !target.channel.startsWith("D")) throw new ToolError("DM 확인 메시지를 다시 요청해 주세요.");
        locations.set(id,{channel:target.channel,ts:posted.ts,crm:isCrmWrite(tool.name)});
        setTimeout(()=>locations.delete(id),ttl*2).unref();
      }
    } catch (error) {
      pending.delete(id);
      throw error;
    }
    return "요청 내용을 확인하고 10분 안에 등록 또는 취소를 눌러 주세요.";
  }

  async function save(user: string, proposal: WriteProposal) {
    try {
      await api.save(user, proposal);
      return "저장됨";
    } catch (error) {
      return error instanceof ToolError ? error.message : "오류 · ERP 저장 결과를 확인하지 못했습니다.";
    }
  }

  async function interact({ ack, body }: Interaction) {
    await ack();
    const action = body.actions?.[0], id = action?.value;
    const user = body.user?.id, channel = body.channel?.id, ts = body.message?.ts;
    if (body.type !== "block_actions" || !action || ![confirm, cancel].includes(action.action_id)
      || !id || !user || !channel || !ts) return;
    const job = pending.get(id);
    const loc=locations.get(id);
    if ((job?.proposal.body.deposit || job?.proposal.path.startsWith("crm/")) && !loc) return;
    if (loc && (loc.channel!==channel || loc.ts!==ts || team && body.team?.id!==team)) return;
    if (id.split(".")[0] !== user || (job && (job.user !== user || job.channel !== channel))) {
      await chat.postEphemeral({ channel, user, text: "요청한 사람만 이 버튼을 누를 수 있습니다." });
      return;
    }
    pending.delete(id);
    let outcome = outcomes.get(id);
    if (!outcome && job && now() < job.expires) {
      outcome = action.action_id === cancel ? Promise.resolve("취소됨") : save(job.user, job.proposal);
      outcomes.set(id, outcome);
      setTimeout(() => outcomes.delete(id), ttl).unref();
    }
    const text=outcome ? await outcome : expired;
    await chat.update({channel,ts,text,blocks:loc ? [{type:"section",block_id:loc.crm?"crm_reply:confirm":"finance_reply:bill",text:{type:"plain_text",text}}] : []});
  }
  return { propose, interact };
}
