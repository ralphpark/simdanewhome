import { withdrawalText, type WithdrawalSnapshot } from "../../shared/erp-payple";
import type { WebClient } from "@slack/web-api";
import { z } from "zod";
import type { deliveryInput, DeliveryNotice } from "../erp/slack-billing";
import type { BillSummary, DmLocation, SlackInteraction } from "../../shared/erp-slack-billing";
import { interactionInput, summaryText } from "../../shared/erp-slack-billing";
import { safeNote } from "../../shared/erp-validation";
import { checkedJson, createErpRequest, ErpApiError, erpUrl } from "./erp-api";

type Decision = "approve" | "reject";
const ticket = z.object({ id: z.string().uuid(), version: z.number().int().positive(), self: z.boolean() })
  .strict();
const metadata = interactionInput.extend({ id: ticket.shape.id, decision: z.enum(["approve", "reject"]) })
  .strict();
type Ticket = z.infer<typeof ticket>;
type Meta = z.infer<typeof metadata>;
type Mark = z.infer<typeof deliveryInput>;
type Web = {
  chat: Pick<WebClient["chat"], "postMessage" | "postEphemeral" | "update">;
  conversations: Pick<WebClient["conversations"], "open">;
  views: Pick<WebClient["views"], "open" | "update">;
};
export type ApprovalEvent = {
  ack(payload?: object): Promise<void>;
  body: {
    type: string;
    team?: { id: string };
    user?: { id: string; team_id?: string };
    channel?: { id: string };
    message?: { ts: string };
    trigger_id?: string;
    actions?: { action_id: string; value?: string }[];
    view?: {
      id: string;
      team_id?: string;
      callback_id: string;
      private_metadata: string;
      state?: { values?: { reason?: { text?: { value?: string | null } } } };
    };
  };
};
export function approvalApi(request = createErpRequest()) {
  return {
    async queue(after: string | null): Promise<{ ids: string[]; after: string | null }> {
      return checkedJson(await request("approval-notices", "GET", undefined, after ? { after } : undefined));
    },
    async notice(id: string): Promise<DeliveryNotice> {
      return checkedJson(await request("approval-notices/" + id, "GET"));
    },
    async record(id: string, data: Mark) {
      await checkedJson(await request("approval-notices/" + id, "POST", data));
    },
    async inspect(id: string, click: SlackInteraction): Promise<{ self: boolean; summary?: BillSummary; quote?:string; withdrawal?:WithdrawalSnapshot }> {
      return checkedJson(await request("approvals/" + id + "/interaction", "POST", click));
    },
    async decide(id: string, decision: Decision, click: SlackInteraction, reason?: string) {
      await checkedJson(
        await request("approvals/" + id + "/" + decision, "POST", {
          ...click,
          ...(reason && { reason, reconfirmed: true }),
        }),
      );
    },
  };
}
const plain = (text: string) => ({ type: "plain_text" as const, text, emoji: false });
const section = (text: string) => ({ type: "section" as const, text: plain(text) });
function sections(text: string) {
  const parts = Array.from(text), blocks = [];
  for (let i = 0; i < parts.length; i += 1400) blocks.push(section(parts.slice(i, i + 1400).join("")));
  return blocks;
}
const modal = (text: string) => ({
  type: "modal" as const,
  title: plain("ERP 결재"),
  close: plain("닫기"),
  blocks: [section(text)],
});
const prefix = "erp_bill_";
const callback = "erp_bill_reason";
export const isApprovalEvent = (body: ApprovalEvent["body"]) =>
  body.view?.callback_id === callback ||
  [prefix + "approve", prefix + "reject"].includes(body.actions?.[0]?.action_id ?? "");
function readJson<S extends z.ZodTypeAny>(schema: S, value?: string): z.infer<S> | undefined {
  try {
    return schema.parse(JSON.parse(value ?? ""));
  } catch {
    return undefined;
  }
}
function location(n: NonNullable<DeliveryNotice["location"]>): DmLocation {
  return { team: n.team, channel: n.channel, ts: n.ts };
}
const reasonField = z.string().trim().min(1, "사유를 입력해 주세요.").max(
  500,
  "사유는 500자 이내로 입력해 주세요.",
).pipe(safeNote);

export function createApprovalBot(
  web: Web,
  team: string,
  api = approvalApi(),
  allowed: ReadonlySet<string> = new Set(),
) {
  const running = new Map<string, Promise<void>>();
  async function openDm(user: string) {
    const channel = (await web.conversations.open({ users: user })).channel?.id;
    if (!channel?.startsWith("D")) throw Error("승인자 DM을 열 수 없습니다.");
    return channel;
  }
  const linkBlock = (n: DeliveryNotice) => ({
    type: "section" as const,
    text: { type: "mrkdwn" as const, text: "<" + erpUrl((n.report ? "/erp/report-approvals/" : n.quote ? "/erp/quote-approvals/" : n.withdrawal ? "/erp/payple/" : "/erp/approvals/") + n.id).href + "|ERP 결재 상세 열기>" },
  });
  async function updateOriginal(n: DeliveryNotice, force: boolean) {
    const id = n.id;
    let dm = n.location;
    if (dm && dm.team !== team) return;
    if (dm && dm.user !== n.user) {
      await web.chat.update({
        channel: dm.channel,
        ts: dm.ts,
        text: "승인자 연결이 변경되었습니다. ERP 승인함을 확인해 주세요.",
        blocks: [],
      });
      await api.record(id, { action: "release", ...location(dm) });
      dm = null;
    }
    if (!n.user) return;
    if (!dm && n.pending) {
      const channel = await openDm(n.user);
      const { ts } = await web.chat.postMessage({
        channel,
        text: n.report ? "방문 보고서 발송 결재" : n.quote ? "견적 발송 승인 요청" : n.withdrawal ? "꺼내기 승인 요청을 확인하고 있습니다." : "청구 승인 요청을 확인하고 있습니다.",
        blocks: [],
      });
      if (!ts) throw Error("메시지 위치가 없습니다.");
      await api.record(id, { action: "bind", user: n.user, version: n.version, team, channel, ts });
      n = await api.notice(id);
      dm = n.location;
      if (!dm || dm.team !== team || dm.user !== n.user || dm.ts !== ts || dm.channel !== channel) return;
    }
    if (!dm || (!force && n.rendered === n.key)) return;
    if(n.report){
      await web.chat.update({channel:dm.channel,ts:dm.ts,text:"방문 보고서 발송 · "+n.state,blocks:[linkBlock(n)]});
      await api.record(id,{action:"render",key:n.key,...location(dm)});return;
    }
    const content = [
      n.state + " · " + (n.quote ? "견적 발송" : n.withdrawal ? "페이플 꺼내기" : n.billNo ?? "청구번호 미상"),
      "요청자 · " + n.requester,
      n.quote ?? (n.withdrawal ? withdrawalText(n.withdrawal) : summaryText(n.summary!)),
      n.quote ? "승인한 판과 수신처에만 전달합니다." : n.withdrawal ? "승인 후 대표가 페이플 관리자에서 직접 꺼냅니다." : n.pending ? "승인하면 즉시 발행을 시도합니다." : "현재 청구 상태 · " + n.issueStatus,
    ].join("\n");
    const value = JSON.stringify({ id, version: n.version, self: n.self } satisfies Ticket);
    await web.chat.update({
      channel: dm.channel,
      ts: dm.ts,
      text: n.state + (n.quote ? " · 견적 발송 결재" : n.withdrawal ? " · 페이플 꺼내기 결재" : " · ERP 청구 결재"),
      blocks: [
        ...sections(content),
        linkBlock(n),
        ...(n.pending
          ? [{
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                action_id: prefix + "approve",
                value,
                style: "primary" as const,
                text: plain("승인"),
              },
              { type: "button" as const, action_id: prefix + "reject", value, text: plain("반려") },
            ],
          }]
          : []),
      ],
    });
    await api.record(id, { action: "render", key: n.key, ...location(dm) });
  }
  async function sendReceipt(n: DeliveryNotice) {
    if (!n.receiptNeeded || !n.receiptUser) return;
    const channel = await openDm(n.receiptUser);
    const at = n.decidedAt && new Date(n.decidedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
    const text = [
      n.quote ? "견적 발송 승인 확인" : n.withdrawal ? "페이플 꺼내기 승인 확인" : "청구 승인 확인 · " + (n.billNo ?? "청구번호 미상"),
      "승인자 · " + n.owner + " / " + at + " (한국시간) / " + n.via,
      n.self ? "자기승인" : "지정 대표 승인",
      n.quote ?? (n.withdrawal ? withdrawalText(n.withdrawal) : summaryText(n.summary!)),
      (n.quote ? "견적 결재 상태 · " : n.withdrawal ? "꺼내기 상태 · " : "발행 상태 · ") + n.issueStatus,
    ].join("\n");
    const receipt = {
      channel,
      client_msg_id: n.id,
      text: n.quote ? "견적 발송 승인 확인" : n.withdrawal ? "꺼내기 승인 확인" : "청구 승인 확인",
      blocks: [...sections(text), linkBlock(n)],
    };
    const { ts } = await web.chat.postMessage(receipt);
    if (!ts) throw Error("확인 DM 위치가 없습니다.");
    await api.record(n.id, { action: "receipt", user: n.receiptUser, ts });
  }
  async function deliver(id: string, force: boolean) {
    const n = await api.notice(id);
    const update = updateOriginal(n, force).catch(async (error: unknown) => {
      const gone = z.object({ data: z.object({ error: z.enum(["message_not_found", "channel_not_found"]) }) })
        .safeParse(error);
      if (!gone.success || !n.location || n.location.team !== team) throw error;
      // 삭제된 DM의 버튼은 더 이상 유효하지 않다. 대기 중이면 다음 조회에서 새 위치를 등록한다.
      await api.record(id, { action: "release", ...location(n.location) });
    });
    const outcomes = await Promise.allSettled([update, sendReceipt(n)]);
    for (const result of outcomes) if (result.status === "rejected") throw result.reason;
  }
  // 폴링과 클릭 응답이 같은 DM을 역순으로 갱신하지 않게 최신 원장을 다시 읽는다.
  function refresh(id: string, force = false) {
    const previous = running.get(id);
    if (previous && !force) return previous;
    const job = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => deliver(id, force)).catch(
      async (error) => {
        await api.record(id, { action: "failed" }).catch(() => {});
        throw error;
      },
    );
    running.set(id, job);
    void job.finally(() => {
      if (running.get(id) === job) running.delete(id);
    }).catch(() => {});
    return job;
  }
  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      let after: string | null = null;
      do {
        const page = await api.queue(after);
        for (const id of page.ids) await refresh(id).catch(() => {});
        after = page.after;
      } while (after);
    } finally {
      polling = false;
    }
  }
  async function interact({ ack, body }: ApprovalEvent) {
    const user = body.user?.id;
    const trusted = user && body.team?.id === team && (!body.user?.team_id || body.user.team_id === team) &&
      (!allowed.size || allowed.has(user));
    if (body.type === "view_submission") {
      const view = body.view;
      const info = readJson(metadata, view?.private_metadata);
      if (
        !trusted || !view || view.callback_id !== callback || !info || info.team !== team ||
        info.slackUserId !== user ||
        (view.team_id && view.team_id !== team)
      ) {
        await ack({ response_action: "update", view: modal("이 결재를 처리할 수 없습니다.") });
        return;
      }
      const parsed = reasonField.safeParse(view.state?.values?.reason?.text?.value ?? "");
      if (!parsed.success) {
        await ack({ response_action: "errors", errors: { reason: parsed.error.issues[0].message } });
        return;
      }
      await ack({ response_action: "update", view: modal("결재 결과 확인 중") });
      const { id, decision, ...click } = info;
      let text = "결재를 기록했습니다.";
      try {
        await api.decide(id, decision, click, parsed.data);
      } catch (error) {
        text = error instanceof ErpApiError ? error.message : "결과 확인 중 · ERP 승인함을 확인해 주세요.";
      }
      await Promise.allSettled([refresh(id, true), web.views.update({ view_id: view.id, view: modal(text) })]);
      return;
    }
    await ack();
    const action = body.actions?.[0];
    const ticketData = readJson(ticket, action?.value);
    const pos = interactionInput.safeParse({
      slackUserId: user,
      team: body.team?.id,
      channel: body.channel?.id,
      ts: body.message?.ts,
      expectedVersion: ticketData?.version,
    });
    if (body.type !== "block_actions" || !action || !ticketData || !pos.success) return;
    const click = pos.data, { id, self } = ticketData;
    const ephemeral = (text: string) =>
      web.chat.postEphemeral({ channel: click.channel, user: click.slackUserId, text });
    if (!trusted) {
      await ephemeral("이 결재를 처리할 수 없습니다.");
      return;
    }
    const decision = action.action_id === prefix + "approve" ? "approve" : "reject";
    let viewId: string | undefined;
    try {
      if (decision === "reject" || self) {
        if (!body.trigger_id) {
          await ephemeral("버튼을 다시 눌러 주세요.");
          return;
        }
        viewId = (await web.views.open({ trigger_id: body.trigger_id, view: modal("확인 중") })).view?.id;
        if (!viewId) return;
        const checked = await api.inspect(id, click);
        const label = decision === "reject" ? "반려" : "내용 확인 후 자기승인";
        await web.views.update({
          view_id: viewId,
          view: {
            ...modal("확인 중"),
            callback_id: callback,
            private_metadata: JSON.stringify({ ...click, id, decision } satisfies Meta),
            submit: plain(label),
            blocks: [...sections(checked.quote ?? (checked.withdrawal ? withdrawalText(checked.withdrawal) : summaryText(checked.summary!))), {
              type: "input",
              block_id: "reason",
              label: plain(label + " 사유"),
              element: { type: "plain_text_input", action_id: "text", multiline: true, max_length: 500 },
            }],
          },
        });
        return;
      }
      await api.decide(id, decision, click);
      await refresh(id, true);
    } catch (error) {
      const text = error instanceof ErpApiError ? error.message : "결과 확인 중 · ERP 승인함을 확인해 주세요.";
      if (viewId) await web.views.update({ view_id: viewId, view: modal(text) });
      else await ephemeral(text);
      // 원본 위치는 ERP에서만 읽는다. 클릭 메시지의 좌표로 다른 DM을 수정하지 않는다.
      if (!(error instanceof ErpApiError && error.status === 403)) await refresh(id, true);
    }
  }
  return { poll, interact };
}
