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
export function subscriptionNotices(
  web: Pick<WebClient, "chat" | "conversations">,
  request: ReturnType<typeof createErpRequest>,
  allow: ReadonlySet<string>,
  linked: (user: string) => Promise<{ id?: string } | null>,
) {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const result = z.object({ notice: notice.nullable() }).parse(
        await checkedJson(await request("crm/subscription-notices/claim", "POST", {})),
      );
      const n = result.notice;
      if (!n) return;
      let state: "sent" | "review" | "off" | "pending" = "pending";
      try {
        if ((!allow.size || allow.has(n.user)) && (await linked(n.user))?.id === n.staffId) {
          const dm = (await web.conversations.open({ users: n.user })).channel?.id;
          if (dm?.startsWith("D")) {
            const message = {
              channel: dm,
              client_msg_id: n.id,
              text: n.text + "\n" + erpUrl("/erp/contracts/" + n.contractId).href,
              mrkdwn: false,
              unfurl_links: false,
              unfurl_media: false,
            };
            state = "review";
            if ((await web.chat.postMessage(message)).ts) state = "sent";
          }
        } else state = "off";
      } finally {
        await checkedJson(
          await request("crm/subscription-notices/" + n.id + "/result", "POST", { state, attempt: n.attempt }),
        );
      }
    } finally {
      busy = false;
    }
  };
}
