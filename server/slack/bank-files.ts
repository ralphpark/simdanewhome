import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { WebClient } from "@slack/web-api";
import { depositsChannel, capturePeriod, type CapturePeriod } from "../../shared/erp-slack-bank";
import { bankFile, checkFileSharing, downloadBank, extractCapture, type SlackFile } from "./bank-media";
import { checkedJson, type createErpRequest, ErpApiError, ToolError } from "./erp-api";
import { isCreditError,type ModelCall } from "./model";
import type { Interaction } from "./confirmations";

const previewSchema = z.object({
  period: z.array(z.string()),
  count: z.number(),
  counts: z.object({ new: z.number(), duplicate: z.number(), conflict: z.number() }),
  incoming: z.number(),
  outgoing: z.number().optional(),
  sheetExcluded: z.number(),
  review: z.boolean(),
  capture: z.boolean(),
  issues: z.array(z.string()),
  ticket: z.string().optional(),
  rows: z.array(
    z.object({
      day: z.string(),
      time: z.string().nullable(),
      direction: z.enum(["in", "out"]),
      party: z.string().nullable(),
      amount: z.number(),
      balance: z.number().nullable().optional(),
      status: z.enum(["new", "duplicate", "conflict"]),
    }),
  ),
});
type Preview = z.infer<typeof previewSchema>;
type Chat = Pick<WebClient["chat"], "postMessage" | "postEphemeral" | "update">;
type Job = {
  fileId: string;
  user: string;
  channel: string;
  ts: string;
  expires: number;
  page: number;
  started?: boolean;
  preview?: Preview;
  extract?: (period?:CapturePeriod) => Promise<void>;
  outcome?: Promise<string>;
};
const ttl = 600000, pageSize = 7, won = (n: number) => n.toLocaleString("ko-KR") + "원";
const status = { new: "신규", duplicate: "중복", conflict: "충돌" };
export const isBankAction = (body: Interaction["body"]) => !!body.actions?.[0]?.action_id.startsWith("bank_file_");
const button = (id: string, value: string, text: string) => ({
  type: "button" as const,
  action_id: "bank_file_" + id,
  value,
  text: { type: "plain_text" as const, text },
});
function blocks(id: string, job: Job) {
  const p = job.preview;
  const lines = p
    ? [
      p.capture ? "국민은행 캡처 추출 결과" : "국민은행 거래표 미리보기",
      (p.period.join(" ~ ") || "거래일 없음") + " · 조회 가능 " + p.count + "건",
      "입금 " + won(p.incoming) + (p.outgoing !== undefined ? " · 출금 " + won(p.outgoing) : ""),
      "신규 " + p.counts.new + " · 중복 " + p.counts.duplicate + " · 충돌 " + p.counts.conflict +
      (p.capture ? " · 엑셀 구간 제외 " + p.sheetExcluded : ""),
      ...p.rows.slice(job.page * pageSize, (job.page + 1) * pageSize).map((r) =>
        [
          r.day,
          r.time,
          r.direction === "in" ? "입금" : "출금",
          won(r.amount),
          r.party,
          r.balance != null ? "잔액 " + won(r.balance) : null,
          status[r.status],
        ].filter(Boolean).join(" · ")
      ),
      ...p.issues.slice(0, 6),
      ...(!p.ticket && !p.capture && p.issues.length ? ["ERP 입금 앱에서 같은 파일을 열어 머리글과 거래 행을 확인해 주세요."] : []),
      ...(p.capture ? ["날짜와 입금자명은 잔액 검산만으로 확인되지 않습니다. 원본과 비교해 주세요."] : []),
      ...(p.review ? ["대표가 ERP 입금 앱에서 원본과 대조한 뒤 확정합니다."] : []),
    ]
    : [
      "캡처에서 거래 표만 남기고 계좌번호와 불필요한 개인정보를 모두 가렸는지 확인해 주세요. 확인하면 표 이미지를 Claude로 보내 행을 추출합니다. 가릴 내용이 있으면 취소 후 수정본을 올려 주세요. 원본의 첫 거래일과 마지막 거래일을 선택하면 ERP가 날짜도 대조합니다. 생략하면 대표가 원본을 대조합니다.",
    ];
  const actions = [];
  if (p && job.page > 0) actions.push(button("prev", id, "이전 행"));
  if (p && (job.page + 1) * pageSize < p.rows.length) actions.push(button("next", id, "다음 행"));
  else if (job.extract || p?.ticket) {
    actions.push(
      button("confirm", id, job.extract ? "가림 확인·추출" : p?.review ? "대표 검수 요청" : "확인하고 가져오기"),
    );
  }
  if (!job.started) actions.push(button("cancel", id, "취소"));
  return [{
    type: "section" as const,
    block_id: "bank_file_summary",
    text: { type: "plain_text" as const, text: ["원본 파일 " + job.fileId, ...lines].join("\n").slice(0, 2900) },
  }, { type: "actions" as const, elements: actions }, ...(job.extract ? [{
    type:"actions" as const,block_id:"bank_file_dates",elements:["from","to"].map((key,i)=>({
      type:"datepicker" as const,action_id:"bank_file_"+key,placeholder:{type:"plain_text" as const,text:i?"마지막 거래일":"첫 거래일"}
    }))
  }] : [])];
}
export function createBankFiles(
  o: {
    chat: Chat;
    team: string;
    token: string;
    fetch: typeof fetch;
    call: ModelCall;
    vision: boolean;
    api: ReturnType<typeof createErpRequest>;
    linked: (user: string) => Promise<unknown>;
    fileInfo?:(id:string)=>Promise<SlackFile>;
    notifyOwner?:(recipient:string,reviewId:string)=>Promise<void>;
    now?: () => number;
  },
) {
  const jobs = new Map<string, Job>(), now = o.now ?? Date.now;
  async function offer(user: string, channel: string, fileId: string, details: Pick<Job, "preview" | "extract">) {
    const id = randomUUID(), job = { fileId, user, channel, ts: "", expires: now() + ttl, page: 0, ...details };
    const msg = await o.chat.postMessage({ channel, text: "은행 자료 확인", blocks: blocks(id, job) });
    if (!msg.ts || msg.channel && msg.channel !== channel) {
      throw new ToolError("DM 확인 메시지를 다시 요청해 주세요.");
    }
    job.ts = msg.ts;
    jobs.set(id, job);
    setTimeout(() => jobs.delete(id), ttl).unref();
  }
  async function receive(user: string, channel: string, file: SlackFile) {
    if (!channel.startsWith("D") || !await o.linked(user)) throw new ToolError("활성 ERP 직원 연결이 필요합니다.");
    if(!file.id || !/^F[A-Z0-9]+$/.test(file.id)) throw new ToolError("슬랙 파일 번호를 확인해 주세요.");
    checkFileSharing(file);
    const fileId=file.id;
    const currentFile=async()=>{
      const current=o.fileInfo ? await o.fileInfo(fileId) : file;
      if(current.id!==fileId) throw new ToolError("슬랙 원본 파일을 다시 확인해 주세요.");
      return bankFile(current);
    };
    const meta=await currentFile();
    const prepare = async (expectedPeriod?:CapturePeriod) => {
      if (!await o.linked(user)) throw new ToolError("활성 ERP 직원 연결이 필요합니다.");
      const original=meta.kind==="image"?await currentFile():meta;
      if(original.kind!==meta.kind || original.mime!==meta.mime) throw new ToolError("원본 파일 형식이 바뀌었습니다. 파일을 다시 공유해 주세요.");
      const bytes=await downloadBank(original,o.token,o.fetch);
      const source = {
        team: o.team,
        channel: depositsChannel,
        fileId,
        kind: meta.kind,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      const payload = meta.kind === "image"
        ? { capture: await extractCapture(bytes, meta.mime, o.call) }
        : { content: bytes.toString("base64") };
      const preview = previewSchema.parse(
        await checkedJson(
          await o.api("bank/imports/preview", "POST", {
            requestKey: randomUUID(),
            slackUserId: user,
            source,
            ...(expectedPeriod && {expectedPeriod}),
            ...payload,
          }),
        ),
      );
      await offer(user, channel, fileId, { preview });
    };
    if (meta.kind === "image") {
      if (!o.vision) throw new ToolError("캡처 처리가 준비되기 전에는 CSV 또는 XLSX 거래표를 올려 주세요.");
      await offer(user, channel, fileId, { extract: prepare });
    } else await prepare();
  }
  async function interact({ ack, body }: Interaction) {
    await ack();
    const a = body.actions?.[0], user = body.user?.id, channel = body.channel?.id, ts = body.message?.ts;
    if (
      body.type !== "block_actions" || body.team?.id !== o.team || !channel?.startsWith("D") || !user || !ts ||
      !a?.value
    ) return;
    const job = jobs.get(a.value);
    if (!job || job.expires <= now() || job.channel !== channel || job.ts !== ts || job.user !== user) {
      await o.chat.postEphemeral({
        channel,
        user,
        text: "요청한 직원만 10분 안에 원래 DM에서 확인할 수 있습니다.",
      });
      return;
    }
    const action = a.action_id;
    if (!job.outcome) {
      if (job.started && action !== "bank_file_confirm") return;
      if (action === "bank_file_next" || action === "bank_file_prev") {
        const last = Math.max(0, Math.ceil((job.preview?.rows.length ?? 0) / pageSize) - 1);
        job.page = Math.max(0, Math.min(last, job.page + (action === "bank_file_next" ? 1 : -1)));
        await o.chat.update({ channel, ts, text: "은행 자료 확인", blocks: blocks(a.value, job) });
        return;
      }
      if (action === "bank_file_cancel") job.outcome = Promise.resolve("취소됨");
      else if (
        action === "bank_file_confirm" &&
        (job.extract || job.preview?.ticket && (job.page + 1) * pageSize >= job.preview.rows.length)
      ) {
        const dates=body.state?.values?.bank_file_dates;
        const from=dates?.bank_file_from?.selected_date,to=dates?.bank_file_to?.selected_date;
        const period=capturePeriod.safeParse({from,to});
        if(job.extract && (from || to) && !period.success){
          await o.chat.postEphemeral({channel,user,text:"첫 거래일과 마지막 거래일을 원본 순서대로 모두 선택해 주세요."});
          return;
        }
        job.started = true;
        job.outcome = (async () => {
          if (job.extract) {
            await job.extract(period.success?period.data:undefined);
            return "추출 결과를 새 미리보기에서 확인해 주세요.";
          }
          const response = await checkedJson(
            await o.api("bank/imports/confirm", "POST", { slackUserId: user, ticket: job.preview!.ticket }),
          );
          if (response.success !== true) throw new ToolError("가져오기 결과를 확인해 주세요.");
          if(response.status==="pending"){
            if(!response.reviewOwner || !o.notifyOwner) return "ERP 검수 대기열에 등록했습니다. 알림을 받을 대표의 슬랙 연결을 확인해 주세요.";
            try {
              await o.notifyOwner(response.reviewOwner,response.id);
              return "검수 대기열에 등록하고 대표에게 DM을 보냈습니다.";
            } catch {
              throw new ErpApiError(503,"검수 요청은 등록됐습니다. 대표 DM 송달을 다시 확인해 주세요.");
            }
          }
          return (job.preview!.review ? "이미 처리된 검수 요청입니다. ERP 기록에서 확인해 주세요." : "거래표를 가져왔습니다.") +
            (response.warning ? " " + response.warning : "");
        })();
      } else return;
    }
    let text: string;
    try {
      text = await job.outcome;
    } catch (error) {
      if (job.preview?.ticket && (!(error instanceof ErpApiError) || error.status >= 500)) {
        delete job.outcome;
        await o.chat.update({
          channel,
          ts,
          text: "처리 결과를 다시 확인해 주세요.",
          blocks: [
            {
              type: "section",
              block_id: "bank_file_summary",
              text: {
                type: "plain_text",
                text: error instanceof ErpApiError && error.status===503 ? error.message : "ERP 응답을 확인하지 못했습니다. 같은 요청의 처리 결과를 다시 확인해 주세요.",
              },
            },
            { type: "actions", elements: [button("confirm", a.value, "결과 다시 확인")] },
          ],
        });
        return;
      }
      text = isCreditError(error) ? "캡처 추출 모델을 지금 이용할 수 없습니다. 잠시 뒤 다시 요청해 주세요." : error instanceof ToolError
        ? error.message
        : "처리하지 못했습니다. 원본 형식을 확인하고 다시 올려 주세요.";
      job.outcome = Promise.resolve(text);
    }
    delete job.preview;
    delete job.extract;
    await o.chat.update({channel,ts,text,blocks:[{type:"section",block_id:"bank_file_summary",text:{type:"plain_text",text}}]});
  }
  return { receive, interact };
}
