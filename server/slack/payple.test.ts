import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createHub } from "./payple-hub";
import { createPaypleWorker } from "./payple-worker";

const env = { PAYPLE_HUB_ENV: "test", PAYPLE_HUB_CST_ID: "fixture", PAYPLE_HUB_CUST_KEY: "dummy" };
const t0 = Date.parse("2026-11-30T01:12:13.456Z");
const token = { result: "T0000", token_type: "Bearer", expires_in: "60", access_token: "dummy-token" };
const good = {
  result: "A0000",
  remain_amt: "-3",
  total_account_amt: "100",
  total_transfer_amt: "103",
  api_tran_dtm: "20261130101213456",
};

test("지연된 발급 응답 시각부터 50초 경계에서 토큰을 갱신하고 조회 성공의 누적·음수·밀리초를 보존한다", async () => {
  let at = t0, tokens = 0;
  const codes: string[] = [];
  const hub = createHub(env, async (url, opts) => {
    assert.equal(new URL(String(url)).hostname, "demohub.payple.kr");
    assert.equal(opts?.method, "POST");
    const body = JSON.parse(String(opts!.body));
    assert.equal(body.cst_id, "fixture");
    assert.equal(body.custKey, "dummy");
    if (String(url).endsWith("/oauth/token")) {
      assert.match(body.code, /^[A-Za-z0-9]{10}$/);
      codes.push(body.code);
      tokens++;
      at += 7000;
      return Response.json({ ...token, access_token: "token" + tokens });
    }
    assert.equal(new URL(String(url)).pathname, "/account/remain");
    assert.equal(new Headers(opts?.headers).get("Authorization"), "Bearer token" + tokens);
    return Response.json(good);
  }, () => at);
  const r = await hub.read();
  assert.ok(r.ok);
  assert.deepEqual([r.balance, r.settled, r.transferred, r.asOf], [-3, 100, 103, new Date(t0).toISOString()]);
  at += 49999;
  await hub.read();
  assert.equal(tokens, 1);
  at++;
  await hub.read();
  assert.equal(tokens, 2);
  assert.notEqual(codes[0], codes[1]);
});
test("자격 미설정은 호출 없이 미연결이며 인증·사업 오류·빈 금액은 잔액 없는 실패다", async () => {
  const offline = await createHub({ PAYPLE_HUB_ENV: "live" }, async () => assert.fail("호출 금지")).read();
  assert.equal(offline.code, "NOT_CONNECTED");
  for (
    const [responses, code] of [
      [[{ result: "T1004" }], "T1004"],
      [[token, { result: "A1001", remain_amt: 0 }], "A1001"],
      [[token, { ...good, remain_amt: "" }], "INVALID_RESPONSE"],
      [[token, { ...good, remain_amt: null }], "INVALID_RESPONSE"],
    ] as const
  ) {
    let i = 0;
    const r = await createHub(env, async () => Response.json(responses[i++])).read();
    assert.equal(r.ok, false);
    assert.equal(r.code, code);
    assert.ok(!("balance" in r));
  }
});
test("99 서버 재시작 후 ERP 전송 실패 스냅숏을 같은 키·같은 내용으로 재송신한다", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payple-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID(), bodies: unknown[] = [];
  let claims = 0, reads = 0;
  const fetcher: typeof fetch = async (url, opts) => {
    const path = new URL(String(url)).pathname;
    if (path === "/oauth/token") return Response.json(token);
    if (path === "/account/remain") {
      reads++;
      return Response.json(good);
    }
    assert.equal(new Headers(opts?.headers).get("authorization"), "Bearer erp-test");
    if (path.endsWith("/alerts")) return Response.json([]);
    if (path.endsWith("/claim")) return Response.json({ id: claims++ === 0 ? id : null });
    assert.ok(path.endsWith("/snapshots"));
    bodies.push(JSON.parse(String(opts?.body)));
    return Response.json({}, { status: bodies.length === 1 ? 503 : 200 });
  };
  const options = {
    ...env,
    ERP_BOT_TOKEN: "erp-test",
    ERP_BASE_URL: "https://example.invalid",
    PAYPLE_OUTBOX_DIR: dir,
  };
  await assert.rejects(createPaypleWorker(options, {} as never, fetcher)());
  assert.doesNotMatch(await readFile(join(dir, "snapshot.json"), "utf8"), /dummy|token|custKey/);
  await createPaypleWorker(options, {} as never, fetcher)();
  assert.equal(reads, 1);
  assert.deepEqual(bodies[0], bodies[1]);
});

test("운영 부족 DM 전송 후 ERP 확인에 실패해도 재시작 뒤 한 번만 게시하며 테스트 봇은 운영 알림을 읽지 않는다", async (t) => {
  const id = randomUUID(), dir = await mkdtemp(join(tmpdir(), "payple-dm-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let count = 0, acks = 0, lists = 0;
  const fetcher: typeof fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/claim")) return Response.json({ id: null });
    if (path.endsWith("/alerts")) {
      lists++;
      return Response.json([{ id, user: "U12345678", kind: "negative", balance: -5 }]);
    }
    assert.ok(path.endsWith(id + "/sent"));
    return Response.json({}, { status: ++acks === 1 ? 503 : 200 });
  };
  const web = {
    conversations: { open: async () => ({ channel: { id: "D123" } }) },
    chat: {
      postMessage: async (message: { text: string; client_msg_id: string }) => {
        count++;
        assert.equal(message.client_msg_id, id);
        assert.match(message.text, /부족 · -5원/);
        return { ts: "1.2" };
      },
    },
  } as never;
  const options = {
    ...env,
    ERP_BOT_TOKEN: "erp-test",
    ERP_BASE_URL: "https://example.invalid",
    PAYPLE_OUTBOX_DIR: dir,
  };
  await createPaypleWorker(options, web, fetcher)();
  assert.equal(lists, 0);
  const live = { ...options, PAYPLE_HUB_ENV: "live" };
  await assert.rejects(createPaypleWorker(live, web, fetcher)());
  await createPaypleWorker(live, web, fetcher)();
  assert.equal(count, 1);
  assert.equal(acks, 2);
});

test("명시한 test·live만 해당 Hub를 사용하며 잘못된 환경은 조회·알림을 중단한다", async () => {
  for (const value of [undefined, "", "LIVE", " live", "prod"]) {
    const settings = { ...env, PAYPLE_HUB_ENV: value };
    const noCalls = async () => assert.fail("설정 오류에서 외부 호출");
    const hub = createHub(settings, noCalls);
    assert.equal(hub.environment, null);
    assert.equal((await hub.read()).code, "CONFIG_ERROR");
    await createPaypleWorker(settings, {} as never, noCalls)();
  }
  for (const [value, host] of [["test", "demohub.payple.kr"], ["live", "hub.payple.kr"]]) {
    const hub = createHub({ ...env, PAYPLE_HUB_ENV: value }, async (url) => {
      assert.equal(new URL(String(url)).host, host);
      return Response.json(String(url).endsWith("/oauth/token") ? token : good);
    });
    assert.equal((await hub.read()).ok, true);
  }
});

test("조회 도중 토큰 만료는 한 번 재발급하고 두 번째 인증 오류는 금액 없이 기록한다", async () => {
  for (const recover of [true, false]) {
    let tokens = 0, reads = 0;
    const hub = createHub(env, async (url, opts) => {
      if (String(url).endsWith("/oauth/token")) {
        return Response.json({ ...token, access_token: "token" + ++tokens });
      }
      assert.equal(new Headers(opts?.headers).get("Authorization"), "Bearer token" + tokens);
      if (++reads === 2 && recover) return Response.json(good);
      return Response.json({ result: "A1004" }, { status: 401 });
    });
    const result = await hub.read();
    assert.equal(result.ok, recover);
    assert.equal(result.code, recover ? "A0000" : "A1004");
    assert.equal("balance" in result, recover);
    assert.deepEqual([reads, tokens], [2, 2]);
  }
});

test("급락 알림은 대표 확인을 요청하며 부족 경고로 쓰지 않는다", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "payple-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = randomUUID(), messages: string[] = [];
  const web = {
    conversations: { open: async () => ({ channel: { id: "D123" } }) },
    chat: {
      postMessage: async ({ text }: { text: string }) => {
        messages.push(text);
        return { ts: "1.2" };
      },
    },
  };
  await createPaypleWorker(
    { ...env, PAYPLE_HUB_ENV: "live", ERP_BOT_TOKEN: "fixture", PAYPLE_OUTBOX_DIR: dir },
    web as never,
    async (url) => {
      const path = new URL(String(url)).pathname;
      return Response.json(
        path.endsWith("/claim")
          ? { id: null }
          : path.endsWith("/alerts")
          ? [{ id, kind: "review", user: "U12345678", balance: -10000 }]
          : { id },
      );
    },
  )();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /대표 확인/);
  assert.doesNotMatch(messages[0], /부족/);
});
