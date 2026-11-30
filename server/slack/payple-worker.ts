import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebClient } from "@slack/web-api";
import { merchant, type Upload, uploadInput } from "../../shared/erp-payple";
import { checkedJson, createErpRequest, ErpApiError } from "./erp-api";
import { createHub } from "./payple-hub";

export function createPaypleWorker(
  env: NodeJS.ProcessEnv,
  web: Pick<WebClient, "chat" | "conversations">,
  fetcher: typeof fetch = fetch,
) {
  const request = createErpRequest(fetcher, {
    baseUrl: env.ERP_BASE_URL || "https://simda.kr",
    token: env.ERP_BOT_TOKEN,
  });
  const hub = createHub(env, fetcher);
  if (!hub.environment) console.warn("[페이플] 설정 오류 · PAYPLE_HUB_ENV를 test 또는 live로 지정해 주세요.");
  const dir = env.PAYPLE_OUTBOX_DIR || ".payple-outbox";
  const file = join(dir, "snapshot.json");
  let polling = false;
  async function post(upload: Upload) {
    try {
      await checkedJson(await request("payple/snapshots", "POST", upload));
    } catch (e) {
      // ERP already has an immutable answer, or the sample clock failed validation.
      // Keep it locally for the operator without blocking the next valid observation.
      if (e instanceof ErpApiError && [409, 422].includes(e.status)) {
        await rename(file, join(dir, "review-" + upload.id + ".json"));
      }
      throw e;
    }
    await unlink(file);
  }
  async function checks() {
    let saved: string | undefined;
    try {
      saved = await readFile(file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (saved) await post(uploadInput.parse(JSON.parse(saved)));
    const scope = { merchant, environment: hub.environment };
    const { id } = await checkedJson(await request("payple/claim", "POST", scope));
    if (!id) return;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const upload = uploadInput.parse({ ...scope, id, result: await hub.read() });
    await writeFile(file + ".tmp", JSON.stringify(upload), { mode: 0o600 });
    await rename(file + ".tmp", file);
    await post(upload);
  }
  async function notifyOwners() {
    if (hub.environment !== "live") return;
    const notices = await checkedJson(await request("payple/alerts", "GET")) as {
      id: string;
      user: string;
      kind: "negative" | "warning" | "recovered" | "review";
      balance: number;
    }[];
    const blocked = new Set<string>();
    for (const n of notices) {
      if (blocked.has(n.user)) continue;
      const receipt = join(dir, "dm-" + n.id + ".json");
      try {
        let acknowledged = false;
        try {
          acknowledged = (await readFile(receipt, "utf8")) === n.id;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
        if (!acknowledged) {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const channel = (await web.conversations.open({ users: n.user })).channel?.id;
          if (!channel?.startsWith("D")) throw Error("대표 DM을 열 수 없습니다.");
          const label =
            { negative: "부족", warning: "주의", recovered: "회복", review: "급락 · 대표 확인 필요" }[n.kind];
          const message = {
            channel,
            client_msg_id: n.id,
            text: `페이플 운영 예치금 ${label} · ${n.balance.toLocaleString("ko-KR")}원` +
              (n.kind === "review"
                ? " · 페이플 관리자에서 대조한 뒤 ERP 예치금 화면에서 확인해 주세요."
                : ""),
          };
          const { ts } = await web.chat.postMessage(message);
          if (!ts) throw Error("대표 DM 송달을 확인할 수 없습니다.");
          await writeFile(receipt + ".tmp", n.id, { mode: 0o600 });
          await rename(receipt + ".tmp", receipt);
        }
        await checkedJson(await request("payple/alerts/" + n.id + "/sent", "POST", {}));
        await unlink(receipt);
      } catch {
        blocked.add(n.user);
      }
    }
    if (blocked.size) throw Error("대표 DM 송달 재시도 대기");
  }
  return async function poll() {
    if (polling || !hub.environment) return;
    polling = true;
    try {
      const results = await Promise.allSettled([checks(), notifyOwners()]);
      if (results.some((r) => r.status === "rejected")) throw Error("페이플 조회 또는 대표 알림 재시도 대기");
    } finally {
      polling = false;
    }
  };
}
