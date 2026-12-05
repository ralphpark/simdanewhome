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

test("내일 방문 DM은 발송 직전 다시 센 건수와 날짜만 담고 0건이면 보내지 않는다",async()=>{
 for(const count of [0,2]){
  const messages:any[]=[];let claimed=false,ready=0;
  const poll=subscriptionNotices({conversations:{open:async()=>({channel:{id:"D123"}})},chat:{postMessage:async(m:unknown)=>{messages.push(m);return {ts:"1"};}}} as any,
    async(path,_method,body)=>{
      if(path.endsWith("/claim")){const notice=claimed?null:{id:n.id,attempt:1,staffId:n.staffId,visitOn:"2026-12-06",user:n.user};claimed=true;return Response.json({notice});}
      if(path.endsWith("/ready")){ready++;return Response.json({count});}
      assert.equal((body as any).state,count?"sent":"pending");return Response.json({ok:true});
    },new Set([n.user]),async()=>({id:n.staffId}),"visit");
  await poll();await poll();assert.equal(ready,1);assert.equal(messages.length,count?1:0);
  if(count){assert.equal(messages[0].text,"내일 방문 2건 · ERP 일정 열기\nhttps://simda.kr/erp/visits?date=2026-12-06");assert.equal(messages[0].unfurl_links,false);}
 }
});

test("방문 DM 전송을 Slack이 거절하면 재시도하고 응답이 유실되면 확인을 기다린다", async () => {
  for (const outcome of ["rejected", "sdk", "internal_error", "fatal_error", "lost", "unlinked"] as const) {
    let result: string | undefined;
    const web = {
      conversations: { open: async () => ({ channel: { id: "D123" } }) },
      chat: {
        postMessage: async () => {
          if (outcome === "lost") throw Error("응답 유실");
          if (outcome === "sdk") {
            throw Object.assign(Error("전송 거절"), {
              code: "slack_webapi_platform_error",
              data: { ok: false, error:"ratelimited" },
            });
          }
          if (outcome === "unlinked") assert.fail("미연결 직원에게 발송");
          return { ok: false, error:outcome==="rejected"?"channel_not_found":outcome };
        },
      },
    } as unknown as WebClient;
    const run = subscriptionNotices(
      web,
      async (path, _, body) => {
        if (path.endsWith("/claim")) return Response.json({ notice: { ...n, visitOn: "2026-12-06" } });
        if (path.endsWith("/ready")) return Response.json({ count: 1 });
        result = (body as { state: string }).state;
        return Response.json({ ok: true });
      },
      new Set([n.user]),
      async () => outcome === "unlinked" ? null : { id: n.staffId },
      "visit",
    );
    if (outcome === "lost") await assert.rejects(run(), /응답 유실/);
    else await run();
    assert.equal(result, ["lost","internal_error","fatal_error"].includes(outcome) ? "review" : outcome === "unlinked" ? "off" : "pending");
  }
});
