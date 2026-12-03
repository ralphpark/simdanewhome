import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import { subscriptionNotices } from "./subscription-notices";
const n = {
  attempt: 2,
  id: randomUUID(),
  staffId: randomUUID(),
  contractId: randomUUID(),
  user: "U12345678",
  text: "구독 만료 7일 전 알림",
};
test("구독 알림은 연결된 담당자 DM에만 한 번 전송하고 접수 불명은 재전송하지 않는다", async () => {
  for (const scenario of ["sent", "wrong", "disallowed", "before", "after"]) {
    const states: string[] = [], posts: Record<string, string>[] = [];
    const web = {
      conversations: {
        open: async () => {
          if (scenario === "before") throw Error("열기 실패");
          return { channel: { id: "D123456" } };
        },
      },
      chat: {
        postMessage: async (body: Record<string, string>) => {
          posts.push(body);
          if (scenario === "after") throw Error("접수 불명");
          return { ts: "42" };
        },
      },
    } as unknown as WebClient;
    const run = subscriptionNotices(
      web,
      async (path, _method, body) => {
        if (path.endsWith("/claim")) return Response.json({ notice: states.length ? null : n });
        assert.equal((body as { attempt: number }).attempt, n.attempt);
        states.push((body as { state: string }).state);
        return Response.json({ ok: true });
      },
      new Set([scenario === "disallowed" ? "U_OTHER" : n.user]),
      async () => ({ id: scenario === "wrong" ? randomUUID() : n.staffId }),
    );
    if (["before", "after"].includes(scenario)) await assert.rejects(run());
    else await run();
    await run();
    assert.deepEqual(states, [
      ({ sent: "sent", wrong: "off", disallowed: "off", before: "pending", after: "review" })[scenario],
    ]);
    assert.equal(posts.length, ["sent", "after"].includes(scenario) ? 1 : 0);
    if (posts.length) {
      assert.equal(posts[0].channel, "D123456");
      assert.equal(posts[0].client_msg_id, n.id);
      assert.match(posts[0].text, /구독 만료 7일 전/);
    }
  }
});
