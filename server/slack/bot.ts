import { subscriptionNotices } from "./subscription-notices";
import {crmQuestion} from "./roles";
import { createBankFiles, isBankAction } from "./bank-files";
import type { SlackFile } from "./bank-media";
import { depositsChannel } from "../../shared/erp-slack-bank";
import { ToolError } from "./erp-api";
import { createPaypleWorker } from "./payple-worker";
import { pathToFileURL } from "node:url";
import { LogLevel, SocketModeClient, type Logger } from "@slack/socket-mode";
import { WebAPIPlatformError, WebClient } from "@slack/web-api";
import { answerQuestion, AssistantError, financialQuestion } from "./assistant";
import { createConfirmations, type Interaction } from "./confirmations";
import { createBotWriteApi, createToolExecutor, type TargetRecords } from "./erp-tools";
import { approvalApi, createApprovalBot, isApprovalEvent, type ApprovalEvent } from "./approvals";
import { createErpRequest } from "./erp-api";
import { createModelRouter } from "./model";
import { loadChannelRoles, roles, type ChannelRoles, type RoleName } from "./roles";

const placeholder = "_확인 중…_";
const failure = "지금 답을 만들지 못했습니다. 잠시 뒤 다시 불러 주세요.";
const required = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "ANTHROPIC_API_KEY", "ERP_BOT_TOKEN"] as const;

type SlackEvent = {
  type: string; channel_type?: string; user?: string; bot_id?: string; subtype?: string;
  files?:SlackFile[]; channel?: string; ts?: string; thread_ts?: string; text?: string;
};
type Envelope = { event: SlackEvent; body: { event_id?: string; team_id?:string; is_ext_shared_channel?:boolean }; ack(): Promise<void> };
type Slack = { chat: Pick<WebClient["chat"], "postMessage" | "update">;
  conversations: Pick<WebClient["conversations"], "replies" | "history">; users: Pick<WebClient["users"], "info"> };
type ContextMessage = { thread_ts?:string; files?:unknown[]; blocks?:{block_id?:string}[]; ts?: string; user?: string; username?: string; bot_id?: string; text?: string; subtype?: string };

const financePrefix = "finance_reply:";
function financeMarker(message: ContextMessage) {
  return message.blocks?.find(block => block.block_id?.startsWith(financePrefix) || block.block_id === "bank_file_summary")?.block_id;
}
function taggedText(text: string, source: string) {
  return {
    text,
    blocks: [{ type: "section" as const, block_id: financePrefix + source, text: { type: "plain_text" as const, text } }],
  };
}

export function allowedUsers(value = "") {
  return new Set(value.split(",").map(id => id.trim()).filter(Boolean));
}

export function classifyEvent(event: SlackEvent, self: string, allow: ReadonlySet<string>, channelRoles?: ChannelRoles) {
  if(event.files?.length && event.channel===depositsChannel && channelRoles?.get(event.channel)?.role==="deposits"){
    if(event.type!=="message" || event.bot_id!==undefined || event.user===self || !event.user || !event.ts ||
      ["message_changed","message_deleted","bot_message","message_replied"].includes(event.subtype??"") ||
      !["group","channel",""].includes(event.channel_type??"")) return {kind:"ignore"} as const;
    return allow.size && !allow.has(event.user) ? {kind:"denied"} as const : {kind:"file",files:event.files,user:event.user} as const;
  }
  const attachedMention=!!event.files?.length && !!event.text?.includes("<@"+self+">") && ["message","app_mention"].includes(event.type);
  if (event.files?.length && !attachedMention && event.type!=="app_mention") return {kind:"ignore"} as const;
  if (event.bot_id !== undefined || (event.subtype !== undefined && !(event.subtype==="file_share" && attachedMention)) || event.user === self
    || !event.user || !event.channel || !event.ts || !event.text?.trim()) return { kind: "ignore" } as const;
  const dm = event.channel_type === "im";
  const config = dm ? undefined : channelRoles?.get(event.channel);
  const thread = event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
  // app_mention은 C로 시작하는 비공개 채널의 유형을 생략한다. 같은 글의 message.groups /
  // message.channels 이벤트에 담긴 실제 유형을 사용한다 (매니페스트에서 둘 다 구독).
  if (config && event.type === "app_mention" && !event.channel_type && event.channel.startsWith("C"))
    return {kind:"ignore"} as const;
  const channelMention = config && ["group","channel"].includes(event.channel_type ?? "") && event.text.includes("<@"+self+">");
  const autoReply = config?.autoReply && !thread && (event.channel_type === "channel" || event.channel_type === "group");
  if (event.type !== "app_mention" && !(event.type === "message" && (dm || autoReply || channelMention))) return { kind: "ignore" } as const;
  if (allow.size && !allow.has(event.user)) return { kind: "denied" } as const;
  const target = { channel: event.channel, ...(thread && { thread_ts: thread }) };
  const privateChannel = event.channel_type === "group" || (!event.channel_type && event.channel.startsWith("G"));
  const billingChannel = dm || config?.role === "invoices" || (!!config && privateChannel);
  return { kind: "answer", target, user: event.user, ts: event.ts, text: event.text, billingChannel, role: config?.role ?? "ceo" } as const;
}
type Incoming = Extract<ReturnType<typeof classifyEvent>, { kind: "answer" }>;

export function splitReply(text: string, limit=3900): string[] {
  const chunks: string[] = [];
  let chunk = "";
  // for…of는 surrogate pair를 보존한다. 각 조각은 UTF-16 길이로도 한도 이하다.
  for (const char of text) {
    if (chunk.length + char.length > limit) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function logError(stage: string, error: unknown) {
  console.error(stage, { kind: error instanceof Error ? error.name : "UnknownError" });
}

export function createEventHandler(web: Slack, self: string, allow: ReadonlySet<string>,
  answer: (context: string[], question: string, role: RoleName, incoming: Incoming) => Promise<string>, channelRoles?: ChannelRoles, finance?:{
    team:string; dm:(user:string)=>Promise<string|undefined>;linked:(user:string)=>Promise<unknown>;privateChannel:()=>Promise<boolean>;
    file:(user:string,dm:string,file:SlackFile)=>Promise<void>;
  }) {
  const financeDms=new Map<string,{expires:number;lines:string[]}>();
  const recent = new Map<string, string>();
  const eventIds = new Set<string>();
  const names = new Map<string, string>([[self, "심다비서"]]);
  async function userName(user: string) {
    const cached = names.get(user);
    if (cached) return cached;
    try {
      const { user: profile } = await web.users.info({ user });
      const name = profile?.profile?.display_name || profile?.real_name || profile?.name || user;
      names.set(user, name);
      return name;
    } catch (error) {
      logError("users.info", error);
      return user;
    }
  }

  async function recentMessages({ target, ts }: Incoming): Promise<{ messages: ContextMessage[]; financeThread: boolean }> {
    const window = { channel: target.channel, latest: ts, inclusive: false };
    if (!target.thread_ts) {
      const response = await web.conversations.history({ ...window, limit: 15 });
      return { messages: (response.messages ?? []).slice(0, 15).reverse(), financeThread: false };
    }
    // replies는 오래된 순서다. 마지막 페이지까지 읽되 최근 30개만 보관한다.
    let messages: ContextMessage[] = [];
    let financeThread = false;
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await web.conversations.replies({ ...window, ts: target.thread_ts, limit: 30, cursor });
      const pageMessages = page.messages ?? [];
      financeThread ||= pageMessages.some(message => financeMarker(message) || (message.text && financialQuestion(message.text)));
      messages = messages.concat(pageMessages).slice(-30);
      cursor = page.response_metadata?.next_cursor || undefined;
      if ((page.has_more && !cursor) || (cursor && seen.has(cursor))) throw new AssistantError("InvalidSlackCursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { messages, financeThread: financeThread && target.channel.startsWith("D") };
  }

  async function conversation(incoming: Incoming, loaded?: ContextMessage[]) {
    let messages: ContextMessage[];
    try {
      if (loaded) messages = loaded;
      else {
        const recent = await recentMessages(incoming);
        if (recent.financeThread) return [];
        messages = recent.messages;
      }
    } catch (error) {
      // 일부 채널은 봇 토큰의 스레드 읽기를 제한한다. 현재 요청은 원래 스레드에서 처리한다.
      if (!incoming.target.thread_ts || !(error instanceof WebAPIPlatformError)
        || !["missing_scope", "not_allowed_token_type"].includes(error.data.error ?? "")) throw error;
      logError("conversations.replies", error);
      return ["이 스레드의 이전 대화를 조회할 권한이 없습니다."];
    }
    // The reply marker identifies the originating user turn even when its text contains no financial terms.
    const direct = incoming.target.channel.startsWith("D");
    const hidden = new Set<string>();
    for (const msg of messages) {
      const crmMarker=msg.blocks?.find(b=>b.block_id?.startsWith("crm_reply:"))?.block_id;
      if(crmMarker) hidden.add(crmMarker.slice("crm_reply:".length));
      const marker = financeMarker(msg) || crmMarker;
      if (!marker && !(msg.text && (financialQuestion(msg.text) || (direct && crmQuestion(msg.text))))) continue;
      if (msg.ts) hidden.add(msg.ts);
      if (msg.thread_ts) hidden.add(msg.thread_ts);
      if (marker?.startsWith(financePrefix)) hidden.add(marker.slice(financePrefix.length));
    }
    let afterFinance = false;
    const lines = [];
    for (const msg of messages) {
      if (financeMarker(msg) || (msg.ts && hidden.has(msg.ts)) || (msg.thread_ts && hidden.has(msg.thread_ts))) {
        afterFinance = true;
        continue;
      }
      // The parent of a thread reply may be outside the DM history window.
      if (direct && !incoming.target.thread_ts && msg.thread_ts && msg.thread_ts !== msg.ts) continue;
      if (afterFinance && direct && msg.user !== self) continue;
      if (msg.user === self && msg.text !== placeholder) afterFinance = false;
      if (msg.files?.length || !msg.text || financialQuestion(msg.text) || msg.ts === incoming.ts ||
          (msg.subtype && msg.subtype !== "bot_message") || (msg.user === self && msg.text === placeholder)) continue;
      const author = msg.user ? await userName(msg.user) : msg.username || msg.bot_id || "알 수 없음";
      lines.push(`${author}: ${msg.text}`);
    }
    return lines;
  }

  return async ({ ack, body, event }: Envelope) => {
    await ack();
    let incoming = classifyEvent(event, self, allow, channelRoles);
    if (incoming.kind === "ignore" || !body.event_id) return;
    // Slack은 한 글을 message와 app_mention으로 각각 다른 event_id로 보낼 수 있다.
    const messageKey = `${event.channel}:${event.ts}`;
    if (recent.has(messageKey) || eventIds.has(body.event_id)) return;
    recent.set(messageKey, body.event_id);
    eventIds.add(body.event_id);
    if (recent.size > 500) {
      const [oldMessage, oldEvent] = recent.entries().next().value!;
      recent.delete(oldMessage);
      eventIds.delete(oldEvent);
    }
    console.info("slack_event", { type: event.type, user: event.user, decision: incoming.kind });
    if (incoming.kind === "denied") return;

    if (incoming.kind === "file") {
      if (
        !finance || body.team_id !== finance.team || body.is_ext_shared_channel || !await finance.linked(incoming.user)
      ) return;
      const dm = await finance.dm(incoming.user);
      if (!dm?.startsWith("D")) return;
      try {
        if(!await finance.privateChannel()) {
          await web.chat.postMessage({channel:dm,text:"외부 공유가 없는 지정 비공개 입금 채널에서만 파일을 받을 수 있습니다."});
          return;
        }
      } catch(error) {
        const missing=(error as {data?:{error?:string}})?.data?.error==="missing_scope";
        await web.chat.postMessage({channel:dm,text:missing?"입금 채널 확인 권한(groups:read)이 필요합니다. 관리자에게 앱 재설치를 요청해 주세요.":"입금 채널의 비공개 여부를 확인하지 못했습니다. 봇 초대와 채널 접근 권한을 확인한 뒤 다시 공유해 주세요."});
        return;
      }
      for (const f of incoming.files) {
        try {
          await finance.file(incoming.user, dm, f);
        } catch (e) {
          await web.chat.postMessage({
            channel: dm,
            text: e instanceof ToolError
              ? e.message
              : "거래표를 처리하지 못했습니다. 원본 형식과 권한을 확인해 주세요.",
          });
        }
      }
      return;
    }
    const botMention = `<@${self}>`;
    const question = incoming.text.replaceAll(botMention, "").trim();
    if (question === "채널 ID" && (event.type === "app_mention" || incoming.text.includes(botMention))) {
      await web.chat.postMessage({
        ...incoming.target,
        text: `이 채널 ID: ${incoming.target.channel}\n현재 역할: ${
          roles[incoming.role].displayName
        } (${incoming.role})`,
      });
      return;
    }
    const isDM = event.channel_type === "im", dmKey = incoming.user + "/" + incoming.target.channel;
    let financial = incoming.role === "deposits" ||
      (incoming.role === "invoices" || isDM) && financialQuestion(incoming.text) ||
      isDM && (financeDms.get(dmKey)?.expires ?? 0) > Date.now();
    let loadedThread: ContextMessage[] | undefined;
    if (!financial && isDM && incoming.target.thread_ts && finance) {
      // A Slack thread outlives the in-memory ten minute continuation window.
      try {
        const thread = await recentMessages(incoming);
        loadedThread = thread.messages;
        financial = thread.financeThread;
      } catch {
        await web.chat.postMessage({...incoming.target,text:"스레드 원문을 확인할 수 없습니다. 새 DM으로 요청해 주세요."});
        return;
      }
    }
    const crm = isDM && !financial && (crmQuestion(question) || loadedThread?.some(m=>m.blocks?.some(b=>b.block_id?.startsWith("crm_reply:"))));
    if(crm) {
      if(!finance || body.team_id!==finance.team || body.is_ext_shared_channel || !await finance.linked(incoming.user)) {
        await web.chat.postMessage({...incoming.target,text:"영업 기회와 할 일은 연결된 직원의 DM에서 이용해 주세요."});return;
      }
      incoming={...incoming,role:"crm"};
    }
    if (financial) {
      if (
        !finance || body.team_id !== finance.team || body.is_ext_shared_channel ||
        !await finance.linked(incoming.user)
      ) {
        await web.chat.postMessage({
          ...incoming.target,
          text: "입금 업무는 연결된 ERP 직원의 DM에서 이용해 주세요.",
        });
        return;
      }
      const dm = isDM ? incoming.target.channel : await finance.dm(incoming.user);
      if (!dm?.startsWith("D")) return;
      if (!isDM) {
        await web.chat.postMessage({
          channel: dm,
          text: "입금 업무 요청",
          blocks: taggedText(incoming.text.slice(0,2800),incoming.ts).blocks,
        });
        await web.chat.postMessage({ ...incoming.target, text: "입금 확인을 요청자 DM으로 보냈습니다." });
      }
      const key = incoming.user + "/" + dm;
      const previous = financeDms.get(key);
      financeDms.set(key, { expires: Date.now() + 600000, lines: isDM && previous && previous.expires > Date.now() ? previous.lines : [] });
      setTimeout(() => {
        if ((financeDms.get(key)?.expires ?? 0) <= Date.now()) financeDms.delete(key);
      }, 600001).unref();
      incoming = {
        ...incoming,
        target: isDM ? incoming.target : { channel: dm },
        role: "deposits",
        billingChannel: true,
      };
    }
    const { target, role } = incoming;
    const protectReply=role==="crm" || role==="deposits" || financialQuestion(question);
    const replyText=(text:string)=>role==="crm"?{text,blocks:[{type:"section" as const,block_id:"crm_reply:"+incoming.ts,text:{type:"plain_text" as const,text}}]}:protectReply ? taggedText(text,incoming.ts) : {text};
    const posted = await web.chat.postMessage({ ...target, ...replyText(placeholder) });
    if (!posted.ts) throw new AssistantError("MissingPlaceholderTimestamp");
    const edit = { channel: target.channel, ts: posted.ts };
    let chunks: string[];
    try {
      const privateHistory=role==="deposits" ? financeDms.get(incoming.user+"/"+target.channel) : undefined;
      const context = role==="crm" ? [] : privateHistory?.lines ?? await conversation(incoming, loadedThread);
      const name = await userName(incoming.user);
      chunks = splitReply(await answer(context, `${name}: ${question}`, role, incoming),protectReply?2800:3900);
      if(privateHistory) privateHistory.lines=[...privateHistory.lines,question,...chunks].slice(-12);
      if (!chunks.length) throw new AssistantError("EmptyReply");
    } catch (error) {
      logError("slack_reply", error);
      await web.chat.update({ ...edit, ...replyText(failure) });
      return;
    }

    await web.chat.update({ ...edit, ...replyText(chunks[0]) });
    try {
      for (const text of chunks.slice(1)) await web.chat.postMessage({ ...target, ...replyText(text) });
    } catch (error) {
      logError("slack_reply_continuation", error);
      await web.chat.postMessage({ ...target, ...replyText("_(답의 나머지를 보내지 못했습니다)_") });
    }
  };
}

export async function notifyBankReviewer(
  web: Pick<WebClient, "chat" | "conversations">,
  allow: ReadonlySet<string>,
  linked: (user: string) => Promise<{ role: string } | null>,
  recipient: string,
  reviewId: string,
) {
  if ((allow.size && !allow.has(recipient)) || (await linked(recipient))?.role !== "owner") {
    throw new ToolError("대표 연결을 확인해 주세요.");
  }
  const dm = (await web.conversations.open({ users: recipient })).channel?.id;
  if (!dm?.startsWith("D")) throw new ToolError("대표 DM을 열 수 없습니다.");
  const notice = {
    channel: dm, client_msg_id: reviewId,
    ...taggedText("은행 자료 검수 요청이 있습니다. ERP 입금 앱의 검수 대기 목록에서 원본과 대조해 주세요.", "review"),
  };
  await web.chat.postMessage(notice);
}

export function missingBotSettings(env:NodeJS.ProcessEnv) { return required.filter(key=>!env[key]?.trim()); }
export async function startBot(env: NodeJS.ProcessEnv, runtime?:{web:WebClient;socket:Pick<SocketModeClient,"on"|"start">;fetch:typeof fetch}) {
  const missing = missingBotSettings(env);
  if (missing.length) {
    console.error(missing.join("\n"));
    process.exitCode = 1;
    return;
  }
  // SDK 자체 로그에는 수신 envelope 또는 HTTP 본문이 들어갈 수 있다.
  const logger: Logger = { getLevel: () => LogLevel.ERROR, setLevel() {}, setName() {},
    debug() {}, info() {}, warn() {}, error() {} };
  const web = runtime?.web ?? new WebClient(env.SLACK_BOT_TOKEN, { logger });
  const socket = runtime?.socket ?? new SocketModeClient({ appToken: env.SLACK_APP_TOKEN!, logger });
  const { user_id: self, team_id: team } = await web.auth.test();
  if (!self || !team) throw new AssistantError("MissingBotUserId");
  const call = createModelRouter(env,Date.now,runtime?.fetch);
  const erp = {team,token:env.ERP_BOT_TOKEN,baseUrl:env.ERP_BASE_URL || "https://simda.kr"};
  const api = createBotWriteApi(runtime?.fetch,erp);
  const confirmations = createConfirmations(web.chat, api,Date.now,team);
  const approvals = createApprovalBot(web, team, approvalApi(createErpRequest(runtime?.fetch,erp)), allowedUsers(env.SLACK_ALLOWED_USER_IDS));
  const channelRoles = await loadChannelRoles(env.SLACK_CHANNEL_ROLES_FILE);
  const allow=allowedUsers(env.SLACK_ALLOWED_USER_IDS);
  const bankFiles=createBankFiles({chat:web.chat,team,token:env.SLACK_BOT_TOKEN!,fetch:runtime?.fetch??fetch,call,
    vision:env.SLACK_BANK_VISION_ENABLED==="true",api:createErpRequest(runtime?.fetch,erp),linked:api.linkedStaff,
    fileInfo:async id=>{
      try {
        const file=(await web.files.info({file:id})).file;
        if(!file || file.id!==id) throw new ToolError("원본 파일 정보를 확인할 수 없습니다.");
        return {...file};
      } catch(error) {
        if((error as {data?:{error?:string}})?.data?.error==="missing_scope") throw new ToolError("파일 읽기 권한(files:read)을 추가하고 앱을 재설치해 주세요.");
        throw error;
      }
    },
    notifyOwner: (recipient, reviewId) => notifyBankReviewer(web, allow, api.linkedStaff, recipient, reviewId),
  });
  const handle = createEventHandler(web, self, allowedUsers(env.SLACK_ALLOWED_USER_IDS),
    async (context, question, role, { user, target, billingChannel }) => {
      const targets: TargetRecords = new Map();
      const read = createToolExecutor(user, runtime?.fetch, erp, targets,question.replace(/^[^:]*: /,""),role==="deposits",role==="invoices");
      const billing = billingChannel && role !== "clients" && !!await api.linkedStaff(user);
      return answerQuestion(context, question, call, read, role, tool => confirmations.propose(user, target, tool, targets), billing);
    }, channelRoles,{team,dm:async users=>(await web.conversations.open({users})).channel?.id,
      linked:api.linkedStaff,privateChannel:async()=>{
        const {channel}=await web.conversations.info({channel:depositsChannel});
        return channel?.id===depositsChannel && channel.is_private===true && channel.is_ext_shared===false && !channel.is_pending_ext_shared && !channel.is_shared;
      },file:bankFiles.receive});
  socket.on("interactive", (envelope: ApprovalEvent & Interaction) => {
    const task = isBankAction(envelope.body) ? bankFiles.interact(envelope) : isApprovalEvent(envelope.body) ? approvals.interact(envelope) : confirmations.interact(envelope);
    void task.catch(error => logError("slack_interactive", error));
  });
  for (const type of ["app_mention", "message"]) {
    socket.on(type, (envelope: Envelope) => { void handle(envelope).catch(error => logError("slack_event_error", error)); });
  }
  socket.on("error", error => logError("slack_socket", error));
  await socket.start();
  const poll = () => { void approvals.poll().catch(e => logError("slack_approval_poll",e)); };
  const payple = createPaypleWorker(env,web,runtime?.fetch);
  const subscriptions = subscriptionNotices(web,createErpRequest(runtime?.fetch,erp),allow,user=>api.linkedStaff(user,true));
  const visitDm=subscriptionNotices(web,createErpRequest(runtime?.fetch,erp),allow,user=>api.linkedStaff(user,true),"visit");
  const tick = () => { poll(); void visitDm().catch(e=>logError("visit_notice",e)); void subscriptions().catch(e=>logError("subscription_notice",e)); void payple().catch(e=>logError("payple_poll",e)); };
  poll();
  const timer = setInterval(tick,15_000).unref();
  return () => clearInterval(timer);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startBot(process.env).catch(error => {
    logError("slack_start", error);
    process.exitCode = 1;
  });
}
