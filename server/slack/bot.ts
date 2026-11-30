import { createPaypleWorker } from "./payple-worker";
import { pathToFileURL } from "node:url";
import { LogLevel, SocketModeClient, type Logger } from "@slack/socket-mode";
import { WebAPIPlatformError, WebClient } from "@slack/web-api";
import { answerQuestion, AssistantError } from "./assistant";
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
  channel?: string; ts?: string; thread_ts?: string; text?: string;
};
type Envelope = { event: SlackEvent; body: { event_id?: string }; ack(): Promise<void> };
type Slack = { chat: Pick<WebClient["chat"], "postMessage" | "update">;
  conversations: Pick<WebClient["conversations"], "replies" | "history">; users: Pick<WebClient["users"], "info"> };
type ContextMessage = { ts?: string; user?: string; username?: string; bot_id?: string; text?: string; subtype?: string };

export function allowedUsers(value = "") {
  return new Set(value.split(",").map(id => id.trim()).filter(Boolean));
}

export function classifyEvent(event: SlackEvent, self: string, allow: ReadonlySet<string>, channelRoles?: ChannelRoles) {
  if (event.bot_id !== undefined || event.subtype !== undefined || event.user === self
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

export function splitReply(text: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  // for…of는 surrogate pair를 보존한다. 각 조각은 UTF-16 길이로도 한도 이하다.
  for (const char of text) {
    if (chunk.length + char.length > 3900) {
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
  answer: (context: string[], question: string, role: RoleName, incoming: Incoming) => Promise<string>, channelRoles?: ChannelRoles) {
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

  async function recentMessages({ target, ts }: Incoming) {
    const window = { channel: target.channel, latest: ts, inclusive: false };
    if (!target.thread_ts) {
      const response = await web.conversations.history({ ...window, limit: 15 });
      return (response.messages ?? []).slice(0, 15).reverse();
    }
    // replies는 오래된 순서다. 마지막 페이지까지 읽되 최근 30개만 보관한다.
    let messages: ContextMessage[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await web.conversations.replies({ ...window, ts: target.thread_ts, limit: 30, cursor });
      messages = messages.concat(page.messages ?? []).slice(-30);
      cursor = page.response_metadata?.next_cursor || undefined;
      if ((page.has_more && !cursor) || (cursor && seen.has(cursor))) throw new AssistantError("InvalidSlackCursor");
      if (cursor) seen.add(cursor);
    } while (cursor);
    return messages;
  }

  async function conversation(incoming: Incoming) {
    let messages: ContextMessage[];
    try {
      messages = await recentMessages(incoming);
    } catch (error) {
      // 일부 채널은 봇 토큰의 스레드 읽기를 제한한다. 현재 요청은 원래 스레드에서 처리한다.
      if (!incoming.target.thread_ts || !(error instanceof WebAPIPlatformError)
        || !["missing_scope", "not_allowed_token_type"].includes(error.data.error ?? "")) throw error;
      logError("conversations.replies", error);
      return ["이 스레드의 이전 대화를 조회할 권한이 없습니다."];
    }
    const lines = [];
    for (const msg of messages) {
      if (!msg.text || msg.ts === incoming.ts || (msg.subtype && msg.subtype !== "bot_message")
        || (msg.user === self && msg.text === placeholder)) continue;
      const author = msg.user ? await userName(msg.user) : msg.username || msg.bot_id || "알 수 없음";
      lines.push(`${author}: ${msg.text}`);
    }
    return lines;
  }

  return async ({ ack, body, event }: Envelope) => {
    await ack();
    const incoming = classifyEvent(event, self, allow, channelRoles);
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

    const { target, role } = incoming;
    const botMention = `<@${self}>`;
    const question = incoming.text.replaceAll(botMention, "").trim();
    if (question === "채널 ID" && (event.type === "app_mention" || incoming.text.includes(botMention))) {
      await web.chat.postMessage({ ...target, text: `이 채널 ID: ${target.channel}\n현재 역할: ${roles[role].displayName} (${role})` });
      return;
    }
    const posted = await web.chat.postMessage({ ...target, text: placeholder });
    if (!posted.ts) throw new AssistantError("MissingPlaceholderTimestamp");
    const edit = { channel: target.channel, ts: posted.ts };
    let chunks: string[];
    try {
      const context = await conversation(incoming);
      const name = await userName(incoming.user);
      chunks = splitReply(await answer(context, `${name}: ${question}`, role, incoming));
      if (!chunks.length) throw new AssistantError("EmptyReply");
    } catch (error) {
      logError("slack_reply", error);
      await web.chat.update({ ...edit, text: failure });
      return;
    }

    await web.chat.update({ ...edit, text: chunks[0] });
    try {
      for (const text of chunks.slice(1)) await web.chat.postMessage({ ...target, text });
    } catch (error) {
      logError("slack_reply_continuation", error);
      await web.chat.postMessage({ ...target, text: "_(답의 나머지를 보내지 못했습니다)_" });
    }
  };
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
  const call = createModelRouter(env);
  const erp = {token:env.ERP_BOT_TOKEN,baseUrl:env.ERP_BASE_URL || "https://simda.kr"};
  const api = createBotWriteApi(runtime?.fetch,erp);
  const confirmations = createConfirmations(web.chat, api);
  const approvals = createApprovalBot(web, team, approvalApi(createErpRequest(runtime?.fetch,erp)), allowedUsers(env.SLACK_ALLOWED_USER_IDS));
  const channelRoles = await loadChannelRoles(env.SLACK_CHANNEL_ROLES_FILE);
  const handle = createEventHandler(web, self, allowedUsers(env.SLACK_ALLOWED_USER_IDS),
    async (context, question, role, { user, target, billingChannel }) => {
      const targets: TargetRecords = new Map();
      const read = createToolExecutor(user, runtime?.fetch, erp, targets);
      const billing = billingChannel && role !== "clients" && !!await api.linkedStaff(user);
      return answerQuestion(context, question, call, read, role, tool => confirmations.propose(user, target, tool, targets), billing);
    }, channelRoles);
  socket.on("interactive", (envelope: ApprovalEvent & Interaction) => {
    const task = isApprovalEvent(envelope.body) ? approvals.interact(envelope) : confirmations.interact(envelope);
    void task.catch(error => logError("slack_interactive", error));
  });
  for (const type of ["app_mention", "message"]) {
    socket.on(type, (envelope: Envelope) => { void handle(envelope).catch(error => logError("slack_event_error", error)); });
  }
  socket.on("error", error => logError("slack_socket", error));
  await socket.start();
  const poll = () => { void approvals.poll().catch(e => logError("slack_approval_poll",e)); };
  const payple = createPaypleWorker(env,web,runtime?.fetch);
  const tick = () => { poll(); void payple().catch(e=>logError("payple_poll",e)); };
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
