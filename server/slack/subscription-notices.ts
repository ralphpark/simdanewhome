import type { WebClient } from "@slack/web-api";
import { checkedJson, createErpRequest, erpUrl } from "./erp-api";
import { z } from "zod";
const notice = z.object({
  attempt: z.number().int().min(1).max(4),
  id: z.string().uuid(),
  staffId: z.string().uuid(),
  contractId: z.string().uuid(),
  user: z.string(),
  text: z.string(),
});
const visitNotice=notice.omit({contractId:true,text:true}).extend({visitOn:z.string().date()});
const retryable = new Set(["channel_not_found","not_in_channel","user_not_found","ratelimited","rate_limited"]);
function rejectedState(error: unknown) {
  return typeof error === "string" && retryable.has(error) ? "pending" : "review";
}
export function subscriptionNotices(
  web: Pick<WebClient, "chat" | "conversations">,
  request: ReturnType<typeof createErpRequest>,
  allow: ReadonlySet<string>,
  linked: (user: string) => Promise<{ id?: string } | null>,
  kind:"subscription"|"visit"="subscription",
) {
  const base="crm/"+kind+"-notices/";
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const raw=await checkedJson(await request(base+"claim","POST",{}));
      const n=kind==="visit"?z.object({notice:visitNotice.nullable()}).parse(raw).notice:z.object({notice:notice.nullable()}).parse(raw).notice;
      if (!n) return;
      let state: "sent" | "review" | "off" | "pending" = kind==="visit"?"review":"pending";
      try {
        if ((!allow.size || allow.has(n.user)) && (await linked(n.user))?.id === n.staffId) {
          const opened = await web.conversations.open({ users: n.user });
          if (kind === "visit" && opened.ok === false) { state = rejectedState(opened.error); return; }
          const dm = opened.channel?.id;
          if (dm?.startsWith("D")) {
            let text:string;
            if("visitOn" in n){
              const {count}=z.object({count:z.number().int().nonnegative().nullable()}).parse(await checkedJson(await request(base+n.id+"/ready","POST",{attempt:n.attempt,user:n.user})));
              if(!count){state=count===0?"pending":"review";return;}
              text="내일 방문 "+count+"건 · ERP 일정 열기\n"+erpUrl("/erp/visits?date="+n.visitOn).href;
            }else text=n.text+"\n"+erpUrl("/erp/contracts/"+n.contractId).href;
            const message = {
              channel: dm,
              client_msg_id: n.id,
              text,
              mrkdwn: false,
              unfurl_links: false,
              unfurl_media: false,
            };
            state = "review";
            try {
              const reply = await web.chat.postMessage(message);
              if (kind === "visit" && reply.ok === false) state = rejectedState(reply.error);
              else if (reply.ts) state = "sent";
            } catch (error) {
              const rejected = z.object({code:z.literal("slack_webapi_platform_error"), data:z.object({ok:z.literal(false),error:z.string().optional()})}).safeParse(error);
              if (kind === "visit" && rejected.success) state = rejectedState(rejected.data.data.error);
              else throw error;
            }
          }
        } else state = "off";
      } catch (error) {
        if (kind === "visit") {
          const detail = error as {code?:string;data?: {error?:string}};
          state = detail?.code==="slack_webapi_rate_limited_error"?"pending":rejectedState(detail?.data?.error);
        }
        throw error;
      } finally {
        await checkedJson(
          await request(base + n.id + "/result", "POST", { state, attempt: n.attempt }),
        );
      }
    } finally {
      busy = false;
    }
  };
}
