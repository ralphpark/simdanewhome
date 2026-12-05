import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import express from "express";
import session from "express-session";
import { z } from "zod";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  McpServer,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { apiLogger } from "../../api-logging";
import { installBodyParsers, isMcpPath } from "../../body-parsers";
import type { ErpStore } from "../store";
import { BillingRuleError, billingReasons, ErpStoreError } from "../error";
import type { WriteCommand } from "./write-input";
import { createErpRouter } from "../workspace-routes";
import { mcpError, mcpRoutes } from "./routes";
import type { Access } from "./access";
import {
  type Authority,
  codeClient,
  configuredClientIds,
  grantScopes,
  issuer,
  proof,
  randomToken,
  resource,
  supported,
  tokenRequest,
  validateAuthorization,
} from "./oauth";

const id = randomUUID(), token = randomToken(), memberToken = randomToken(), codeVerifier = randomToken();
const cloud = "https://claude.ai/oauth/test-metadata", callback = "https://claude.ai/api/mcp/auth_callback";
const auth = {
  response_type: "code",
  client_id: cloud,
  redirect_uri: callback,
  scope: supported.join(" "),
  resource,
  state: "fixture-state",
  code_challenge: proof(codeVerifier),
  code_challenge_method: "S256",
};
const cimd: typeof fetch = async (url, init) => {
  assert.equal(init?.redirect, "error");
  assert.equal(init?.credentials, "omit");
  return Response.json({
    client_id: String(url),
    token_endpoint_auth_method: "none",
    redirect_uris: String(url) === codeClient
      ? ["http://localhost/callback", "http://127.0.0.1/callback"]
      : [callback],
  });
};
const principal: Authority = {
  staffId: id,
  clientId: cloud,
  connectionId: randomUUID(),
  role: "owner",
  scopes: supported,
  expiresAt: 2e9,
};
async function setup(t: TestContext) {
  const app = express(),
    nonces = new Set<string>(),
    issued: unknown[][] = [],
    records: unknown[][] = [],
    hits: { kind: string; subject: string }[] = [];
  const state = {
    role: "owner" as "owner" | "member",
    scope: supported,
    active: true,
    allow: true,
    failAudit: false,
    visitsAvailable: true,
    calls: 0,
    confirmedNotes: 0,
    previewError: undefined as ErpStoreError | undefined,
    waitForRead: false,
    largeResponse: false,
    account: id,
    onRead: () => {},
  };
  const staff = () => ({
    id: state.account,
    role: state.role,
    name: "박직원",
    login: "fixture",
    active: state.active,
  });
  const store = {
    visits: { available: async () => state.visitsAvailable },
    withMcpSnapshot: (read: Function) => read(store),
    withMcpWrite: (work: Function) => work({
      authorize: async () => {},
      inspect: async (_staff: Authority, cmd: WriteCommand) => {
        if (state.previewError) throw state.previewError;
        assert.ok(cmd.tool === "add_note");
        return {detail: {tool: cmd.tool, target: "거래처", targetId: cmd.input.entityId, note: cmd.input.text}, revision: 1};
      },
      alreadySaved: async () => state.confirmedNotes > 0,
      save: async () => { state.confirmedNotes++; return id; },
      finish: async () => {},
    }),
    async authenticate() {
      return staff();
    },
    async getStaff(s: string) {
      return s === state.account ? staff() : undefined;
    },
    async linkedStaff(user: string) {
      return user === "U123456789" ? staff() : undefined;
    },
    async botChannels() {
      return { items: [], hasMore: false };
    },
    async botClientSummary() {
      return { total: 0 };
    },
    async botClients(q: string) {
      state.calls++;
      if (state.waitForRead) await new Promise(() => {});
      return {
        items: Array.from({ length: state.largeResponse ? 20 : 1 }, () => ({
          id,
          name: q,
          status: "진행중",
          categories: state.largeResponse ? Array(180).fill("실내 큐레이션") : [],
          billingMethod: null,
          monthlyFee: 0,
          businessNumber: "PRIVATE",
          url: "https://invalid.example",
        })),
        hasMore: false,
      };
    },
    payple: {
      async summary() {
        state.calls++;
        return {
          status: "연결됨",
          success: { balance: -10, asOf: "2026-07-01T00:00:00Z" },
          last: { checkedAt: "2026-07-01T00:00:00Z" },
          stale: true,
          pending: false,
          review: null,
        };
      },
    },
  } as unknown as ErpStore;
  const access = {
    beginConsent: async (n: string) => {
      nonces.add(n);
    },
    consumeConsent: async (n: string) => nonces.delete(n),
    issue: async (...args: unknown[]) => {
      issued.push(args);
      return randomToken();
    },
    exchange: async () => ({ access_token: token }),
    authenticate: async (b: string) => {
      if (!state.active || (b !== token && b !== memberToken)) return;
      const role = b === memberToken ? "member" : state.role;
      const current = {
        ...principal,
        staffId: b === memberToken ? "member2" : id,
        role,
        scopes: grantScopes(role, state.scope, supported),
      };
      state.onRead();
      return current;
    },
    record: async (...args: unknown[]) => {
      if (state.failAudit) throw Error("private");
      records.push(args);
    },
    limit: async (kind: string, subject: string) => {
      hits.push({ kind, subject });
      return state.allow;
    },
    list: async () => [],
    activity: async () => [],
    revoke: async () => {},
  } as Access;
  const logs: string[] = [];
  app.set("trust proxy", 1);
  installBodyParsers(app);
  app.use(apiLogger((s) => logs.push(s)));
  app.get("/api/test", (_req, res) => res.json({ ok: true }));
  app.use(
    session({
      secret: "integration-test-secret",
      resave: false,
      saveUninitialized: false,
      cookie: { sameSite: "lax" },
    }),
  );
  app.use(mcpRoutes(access, store, "cursor-secret", cimd, [codeClient, cloud]));
  app.use(["/api/mcp", "/api/oauth", "/api/erp/claude-confirm"], mcpError);
  app.use("/api/erp", createErpRouter(store, { ERP_BOT_TOKEN: "bot-test" }));
  app.get("/erp/confirm/:id", (_req, res) => res.type("html").send("<main></main>"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() =>
    new Promise<void>((done) => {
      server.close(() => done());
      server.closeAllConnections();
    })
  );
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const local = "http://127.0.0.1:" + address.port;
  const send = (path: string, options: RequestInit = {}) =>
    fetch(local + path, { ...options, redirect: "manual" });
  async function rpc(
    method: string,
    params: Record<string, unknown> = {},
    b = token,
    modern = false,
    overrides: Record<string, string> = {},
  ) {
    const version = modern ? "2026-07-28" : "2025-11-25";
    return send("/api/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer " + b,
        "MCP-Protocol-Version": version,
        ...(modern && { "Mcp-Method": method, ...(params.name && { "Mcp-Name": String(params.name) }) }),
        ...overrides,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          ...(modern &&
            {
              _meta: {
                [PROTOCOL_VERSION_META_KEY]: version,
                [CLIENT_INFO_META_KEY]: { name: "fixture", version: "1" },
                [CLIENT_CAPABILITIES_META_KEY]: {},
              },
            }),
        },
      }),
    });
  }
  return { send, rpc, state, issued, records, hits, nonces, logs };
}
test("인가 요청의 CIMD 출처, 전체 콜백, PKCE, resource와 메타데이터를 검증한다", async () => {
  for (
    const [client_id, redirect_uri] of [[cloud, callback], [codeClient, "http://127.0.0.1:53001/callback"], [
      codeClient,
      "http://localhost:49000/callback",
    ]]
  ) {
    assert.equal(
      (await validateAuthorization({ ...auth, client_id, redirect_uri }, cimd, [codeClient, cloud])).redirect_uri,
      redirect_uri,
    );
  }
  for (
    const patch of [
      { redirect_uri: "https://unknown.example/callback" },
      { redirect_uri: callback + "?x=1" },
      { client_id: "https://claude.ai.example/" },
      { client_id: "https://person@claude.ai/path" },
      { client_id: codeClient, redirect_uri: "http://localhost:1212/other" },
      { code_challenge_method: "plain" },
      { code_challenge: undefined },
      { resource: issuer + "/" },
      { scope: "erp:read erp:issue" },
    ]
  ) {
    await assert.rejects(validateAuthorization({ ...auth, ...patch }, cimd, [codeClient, cloud]));
  }
  for (
    const meta of [{ client_id: cloud, redirect_uris: [callback] }, {
      client_id: cloud,
      token_endpoint_auth_method: "none",
      redirect_uris: [],
    }, { client_id: "https://claude.ai/other", token_endpoint_auth_method: "none", redirect_uris: [callback] }]
  ) {
    await assert.rejects(validateAuthorization(auth, async () => Response.json(meta), [cloud]));
  }
});
test("로그인 회전 후 동의 POST는 서버 세션의 주소·PKCE·직원만 사용하고 한 번만 발급한다", async (t) => {
  const { send, issued, nonces } = await setup(t);
  const start = await send("/api/oauth/authorize?" + new URLSearchParams(auth));
  assert.equal(start.status, 303);
  const location = start.headers.get("location")!;
  assert.match(location, /^\/erp\/oauth\/[\w-]{43}$/);
  const firstCookie = start.headers.get("set-cookie")!;
  assert.match(firstCookie, /SameSite=Lax/i);
  const login = await send("/api/erp/login", {
    method: "POST",
    headers: { Cookie: firstCookie.split(";")[0], "content-type": "application/json" },
    body: JSON.stringify({ login: "fixture", password: "test-passphrase" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  assert.notEqual(cookie, firstCookie.split(";")[0]);
  const flow = location.split("/").pop()!;
  const consent = await send("/api/oauth/authorize?flow=" + flow, { headers: { Cookie: cookie } });
  assert.equal(consent.headers.get("referrer-policy"), "strict-origin");
  assert.match(consent.headers.get("content-security-policy")!, /form-action 'self' https:\/\/claude\.ai;/);
  const html = await consent.text();
  assert.match(html, /다른 사람이 보낸 링크라면 거절하세요/);
  assert.match(html, /페이플 예치금/);
  const nonce = html.match(/name="nonce" value="([^"]+)"/)![1];
  const form = {
    flow,
    nonce,
    decision: "allow",
    payple: "yes",
    request:"yes", crm:"yes",quotes:"yes",subscriptions:"yes",visits:"yes",
    redirect_uri: "https://unknown.example",
    client_id: "bogus",
    state: "bogus",
    resource: "bogus",
    code_challenge: "bogus",
  };
  const submit = (data: object, origin = issuer, session = cookie) =>
    send("/api/oauth/authorize", {
      method: "POST",
      headers: { Cookie: session, Origin: origin },
      body: new URLSearchParams(data as any),
    });
  assert.equal((await submit(form, "https://example.invalid")).status, 403);
  assert.equal((await submit({ ...form, nonce: "other" })).status, 400);
  assert.equal((await submit(form, issuer, "")).status, 401);
  const okay = await submit(form);
  assert.equal(okay.status, 303);
  const result = new URL(okay.headers.get("location")!);
  assert.equal(result.origin + result.pathname, callback);
  assert.deepEqual([...result.searchParams.keys()].sort(), ["code", "iss", "state"]);
  assert.equal(result.searchParams.get("state"), auth.state);
  assert.deepEqual(issued, [[auth, id, supported, nonce]]);
  assert.equal(nonces.size, 0);
  assert.equal((await submit(form)).status, 400);
  assert.equal(issued.length, 1);
});
test("공개 메타데이터·401 challenge·405·입력 본문 크기·전달 헤더와 한도를 검사한다", async (t) => {
  const { send, rpc, state, hits } = await setup(t);
  for (
    const discovery of [
      "/.well-known/oauth-protected-resource/api/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
    ]
  ) {
    const meta = await (await send(discovery)).json();
    assert.deepEqual(meta.scopes_supported, supported);
    assert.ok(!meta.registration_endpoint);
    if (meta.issuer) {
      assert.equal(meta.client_id_metadata_document_supported, true);
      assert.deepEqual(meta.token_endpoint_auth_methods_supported, ["none"]);
    }
  }
  for (const method of ["GET", "DELETE", "PUT", "HEAD"]) {
    const denied = await send("/api/mcp", { method });
    assert.equal(denied.status, 405);
    assert.equal(denied.headers.get("allow"), "POST");
  }
  const no = await send("/api/mcp", {
    method: "POST",
    headers: { "X-ERP-Slack-User-Id": "U123456789", "X-Forwarded-For": "192.0.2.1" },
  });
  assert.equal(no.status, 401);
  assert.match(no.headers.get("www-authenticate")!, /oauth-protected-resource\/api\/mcp/);
  assert.equal(
    (await send("/api/mcp", {
      method: "POST",
      headers: { "X-Forwarded-For": "198.51.100.42, 192.0.2.2", "X-Real-IP": "192.0.2.3" },
    })).status,
    401,
  );
  assert.deepEqual(hits.slice(0, 2).map((h) => h.subject), ["192.0.2.1", "192.0.2.2"]);
  assert.equal((await rpc("tools/list", {}, token, false, { origin: "https://other.invalid" })).status, 403);
  assert.equal((await send("/api/mcp?access_token=not-a-token", { method: "POST" })).status, 400);
  const huge = await send("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(33000) }),
  });
  assert.equal(huge.status, 413);
  state.allow = false;
  const blocked = await rpc("tools/call", { name: "find_customers", arguments: { name: "심다" } });
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get("retry-after"));
  assert.equal(state.calls, 0);
  for (const path of ["/api/mcp", "/api/oauth/token", "/API/OAUTH/authorize?state=hidden"]) {
    assert.ok(isMcpPath(path));
  }
});
test("SDK 두 전송 세대와 요청별 직원 문맥·도구 목록·감사·예치금 재검사를 확인한다", async (t) => {
  const { rpc, state, records } = await setup(t);
  const legacy = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    clientInfo: { name: "test", version: "1" },
    capabilities: {},
  });
  assert.equal((await legacy.json()).result.protocolVersion, "2025-11-25");
  const modern = await rpc("server/discover", {}, token, true);
  assert.ok((await modern.json()).result.supportedVersions.includes("2026-07-28"));
  const [a, b] = await Promise.all([rpc("tools/list", {}, token, true), rpc("tools/list", {}, memberToken, true)]);
  const owner = (await a.json()).result, member = (await b.json()).result;
  assert.deepEqual(owner.tools.map((tool: {name: string}) => tool.name).sort(), [
    "find_customers", "find_sites", "find_channels", "find_bills", "find_deposits", "find_receivables",
    "find_receivable_bills", "get_today_summary", "get_payple_balance",
    "find_opportunities","find_tasks","create_opportunity","schedule_activity","find_quotes","find_subscriptions","create_quote_draft","find_visits","find_service_requests","create_visit",
    "add_note", "create_bill_draft", "request_bill_approval",
  ].sort());
  assert.equal(member.tools.length, 21);
  assert.equal(member.cacheScope, "private");
  assert.equal(owner.ttlMs, 0);
  assert.ok(!member.tools.some((x: any) => x.name === "get_payple_balance"));
  assert.ok(!owner.tools.some((x: any) => x.outputSchema));
  const call = (name: string, args: object = {}, b = token) => rpc("tools/call", { name, arguments: args }, b);
  assert.equal((await call("get_payple_balance", {}, memberToken)).status, 403);
  state.scope = ["erp:read"];
  for (const identity of [token, memberToken]) {
    const old = (await (await rpc("tools/list",{},identity)).json()).result.tools.map((v:any)=>v.name);
    assert.ok(!old.includes("find_service_requests")&&!old.includes("find_visits")&&!old.includes("create_visit"));
    for(const name of ["add_note","create_bill_draft","request_bill_approval"]) {
      assert.ok(!old.includes(name));
      const denied=await call(name,{},identity);
      assert.equal(denied.status,403);
      assert.match(denied.headers.get("www-authenticate")!,/scope="erp:read erp:request"/);
    }
  }
  const challenge = await call("get_payple_balance");
  assert.equal(challenge.status, 403);
  assert.match(challenge.headers.get("www-authenticate")!, /scope="erp:read erp:payple:read"/);
  state.scope = supported;
  const balance = (await (await call("get_payple_balance")).json()).result;
  assert.equal(balance.structuredContent.balanceWon, -10);
  assert.deepEqual(JSON.parse(balance.content[0].text), balance.structuredContent);
  state.onRead = () => {
    state.role = "member";
  };
  const denied = await (await call("get_payple_balance")).json();
  assert.ok(denied.result.isError);
  assert.equal(state.calls, 1);
  state.onRead = () => {};
  const read = await (await call("find_customers", { name: "자료조회" })).json();
  assert.ok(read.result.structuredContent);
  assert.ok(!JSON.stringify(read).includes("PRIVATE"));
  assert.ok(!JSON.stringify(records.map((r) => r.slice(1))).includes("자료조회"));
  assert.deepEqual(records.at(-1)?.slice(1), ["find_customers", 1]);
  for (
    const [name, input] of [["request_bill_approval", {}], ["find_customers", {
      name: "가",
      role: "owner",
    }]] as const
  ) {
    const result = await (await call(name, input)).json();
    assert.ok(result.error || result.result.isError);
  }
  await rpc("tools/call", { name: "untrusted-name", arguments: {} });
  assert.equal(records.at(-1)?.[1], "unknown_tool");
  state.failAudit = true;
  const failed = await call("find_customers", { name: "자료조회" });
  assert.ok(failed.status >= 500);
  assert.ok(!(await failed.text()).includes("자료조회"));
});
test("설치된 SDK에서 기존 zod 3 스키마 직접 등록과 도구 목록 광고를 구분한다", async () => {
  const sdk = createMcpHandler(() => {
    const server = new McpServer({ name: "fixture", version: "1" });
    server.registerTool(
      "sample",
      { inputSchema: z.object({ x: z.string() }) as any },
      async () => ({ content: [] }),
    );
    return server;
  }, { responseMode: "json" });
  const r = await sdk.fetch(
    new Request(resource, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const wire = await r.text();
  const msg = JSON.parse(
    wire.startsWith("event:") ? wire.split("\n").find((line) => line.startsWith("data:"))!.slice(5) : wire,
  );
  assert.equal(msg.error.code, -32603);
  assert.match(msg.error.message, /zod 3/);
  await sdk.close();
});

test("토큰은 폼 POST 응답으로만 발급하며 요청·응답 로그와 주소에 남지 않는다", async (t) => {
  const { send, logs } = await setup(t);
  const form = {
    grant_type: "authorization_code",
    code: randomToken(),
    code_verifier: codeVerifier,
    client_id: cloud,
    redirect_uri: callback,
    resource,
  };
  const path = "/api/oauth/token";
  const wrong = await send(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(form),
  });
  assert.equal(wrong.status, 400);
  const issued = await send(path, { method: "POST", body: new URLSearchParams(form) });
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get("cache-control"), "no-store");
  assert.equal(issued.headers.get("location"), null);
  assert.equal((await issued.json()).access_token, token);
  await send("/api/mcp", { method: "POST" });
  await send("/api/test");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /api\/test/);
  for (const secret of [form.code, codeVerifier, token]) {
    assert.ok(!logs.join("").includes(secret));
    assert.ok(!issued.url.includes(secret));
  }
});
test("동의 창 두 개는 독립적이고, 거절·직원 변경·만료 후에는 코드가 없다", async (t) => {
  const { send, state, issued, nonces } = await setup(t);
  state.role = "member";
  const login = await send("/api/erp/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: "fixture", password: "test-passphrase" }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  async function begin(s: string) {
    const first = await send(
      "/api/oauth/authorize?" +
        new URLSearchParams({
          ...auth,
          state: s,
          client_id: codeClient,
          redirect_uri: "http://localhost:49120/callback",
        }),
      { headers: { cookie } },
    );
    const flow = first.headers.get("location")!.split("/").pop()!;
    const html = await (await send("/api/oauth/authorize?flow=" + flow, { headers: { cookie } })).text();
    assert.match(html, /Claude Code/);
    assert.match(html, /이 기기의 루프백 localhost:49120/);
    assert.ok(!html.includes('name="payple"'));
    return { flow, nonce: html.match(/name="nonce" value="([^"]+)"/)![1] };
  }
  const a = await begin("A"), b = await begin("B");
  assert.notEqual(a.nonce, b.nonce);
  const post = (entry: typeof a, decision: string) =>
    send("/api/oauth/authorize", {
      method: "POST",
      headers: { cookie, origin: issuer },
      body: new URLSearchParams({ ...entry, decision, payple: "yes" }),
    });
  const denied = await post(a, "deny");
  const target = new URL(denied.headers.get("location")!);
  assert.equal(target.searchParams.get("state"), "A");
  assert.equal(target.searchParams.get("error"), "access_denied");
  assert.equal((await post(a, "allow")).status, 400);
  nonces.delete(b.nonce);
  assert.equal((await post(b, "allow")).status, 400);
  const c = await begin("C");
  assert.equal((await post(c, "switch")).headers.get("location"), "/erp/login");
  assert.equal((await post(c, "allow")).status, 401);
  assert.equal(issued.length, 0);
});

test("최신 버전 호출·불일치 헤더·202 빈 알림·시간 초과를 검증한다", async (t) => {
  const { send, rpc, state, records } = await setup(t);
  const params = { name: "find_customers", arguments: { name: "정원" } };
  const read = await (await rpc("tools/call", params, token, true)).json();
  assert.deepEqual(JSON.parse(read.result.content[0].text), read.result.structuredContent);
  const bad = await rpc("tools/call", params, token, true, { "Mcp-Name": "different" });
  assert.equal(bad.status, 400);
  assert.equal(state.calls, 1);
  const notification = await send("/api/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");
  state.waitForRead = true;
  const result = await (await rpc("tools/call", params)).json();
  assert.equal(result.result.isError, true);
  assert.equal(result.result.structuredContent.reason, "timeout");
  assert.deepEqual(records.at(-1)?.slice(1), ["find_customers", null]);
});
test("로그인 직원 교체와 5분 지난 동의 화면 재전송은 발급되지 않는다", async (t) => {
  const { send, state, issued } = await setup(t);
  const login = (cookie = "") =>
    send("/api/erp/login", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ login: "fixture", password: "test-passphrase" }),
    });
  const cookie = (await login()).headers.get("set-cookie")!.split(";")[0];
  const start = await send("/api/oauth/authorize?" + new URLSearchParams(auth), { headers: { cookie } });
  const flow = start.headers.get("location")!.split("/").pop()!;
  const html = await (await send("/api/oauth/authorize?flow=" + flow, { headers: { cookie } })).text();
  const body = new URLSearchParams({
    flow,
    nonce: html.match(/name="nonce" value="([^"]+)"/)![1],
    decision: "allow",
  });
  const post = (c: string) =>
    send("/api/oauth/authorize", { method: "POST", headers: { cookie: c, origin: issuer }, body });
  const future = Date.now() + 301000;
  const clock = t.mock.method(Date, "now", () => future);
  try {
    assert.equal((await post(cookie)).status, 400);
  } finally {
    clock.mock.restore();
  }
  state.account = randomUUID();
  const other = (await login(cookie)).headers.get("set-cookie")!.split(";")[0];
  assert.equal((await post(other)).status, 400);
  assert.equal(issued.length, 0);
});

test("거래처·현장 정보와 채널은 새 Slack 계약에서 활성 직원을 요구하고 구 봇 계약은 거부한다", async (t) => {
  const { send } = await setup(t);
  for (const endpoint of ["clients?q=정원", "channels", "clients/summary"]) {
    const path = "/api/erp/bot/" + endpoint, auth = { authorization: "Bearer bot-test" };
    assert.equal((await send(path, { headers: auth })).status, 403);
    const current = { ...auth, "X-ERP-Read-Version": "staff-v1" };
    assert.equal((await send(path, { headers: current })).status, 403);
    assert.equal((await send(path, { headers: { ...current, "X-ERP-Slack-User-Id": "U123456789" } })).status, 200);
  }
});

test("OAuth 추가 매개변수는 버리고 정확히 허용된 CIMD만 가져온다", async () => {
  assert.deepEqual(configuredClientIds(""), [codeClient]);
  const configured = configuredClientIds(" " + cloud + " "), input = { ...auth, optional_extension: "ignored" };
  let fetched = 0;
  const mock: typeof fetch = async (...args) => {
    fetched++;
    return cimd(...args);
  };
  await assert.rejects(validateAuthorization({ ...input, client_id: cloud + "/other" }, mock, configured));
  assert.equal(fetched, 0);
  const accepted = await validateAuthorization(input, mock, configured);
  assert.deepEqual(accepted, auth);
  assert.equal(fetched, 1);
  for (
    const body of [{ grant_type: "refresh_token", refresh_token: token }, {
      grant_type: "authorization_code",
      code: token,
      redirect_uri: callback,
      code_verifier: codeVerifier,
    }]
  ) {
    const known = { ...body, client_id: cloud, resource };
    assert.deepEqual(tokenRequest.parse({ ...known, extension: "ignored" }), known);
    assert.equal(tokenRequest.safeParse({ ...known, resource: 17 }).success, false);
  }
});

test("조회·프로토콜·갱신의 한도는 분리되고 임의 알림은 빈 202, 미지원 요청은 원래 id를 받는다", async (t) => {
  const { send, rpc, hits, state } = await setup(t);
  await rpc("ping");
  await rpc("tools/list");
  await rpc("tools/call", { name: "find_sites", arguments: {} });
  assert.deepEqual(hits.map((h) => h.kind), ["protocol", "protocol", "staff"]);
  const before = hits.length;
  const grant = await send("/api/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: cloud, resource }),
  });
  assert.equal(grant.status, 200);
  assert.equal(hits.length, before);
  const json = (body: object) =>
    send("/api/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
  const notification = await json({ jsonrpc: "2.0", method: "notifications/test", params: {} });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), "");
  const error = await (await json({ jsonrpc: "2.0", id: "fixture-41", method: "not-a-method", params: {} }))
    .json();
  assert.equal(error.id, "fixture-41");
  assert.equal(error.error.code, -32601);
  state.largeResponse = true;
  const longId = "a".repeat(25000);
  const oversized = await (await json({
    jsonrpc: "2.0", id: longId, method: "tools/call", params: { name: "find_customers", arguments: { name: "정원" } },
  })).json();
  assert.equal(oversized.id, longId);
  assert.equal(oversized.error?.code, -32603);
  assert.match(oversized.error.message, /크기/);
  state.allow = false;
  const rejected = await (await rpc("tools/call", { name: "find_sites", arguments: {} })).json();
  assert.equal(rejected.result.structuredContent.reason, "rate_limited");
});

test("도구 오류는 권한·입력·조회 기간과 자료 오류를 고정된 사유로 구분한다", async (t) => {
  const { rpc, state } = await setup(t);
  const call = async (name: string, args: object) =>
    (await (await rpc("tools/call", { name, arguments: args })).json()).result;
  for (
    const [tool, args, reason] of [["find_sites", {}, "invalid_input"], ["find_deposits", {
      from: "2024-01-01",
      to: "2025-01-01",
    }, "range"]] as const
  ) {
    assert.equal((await call(tool, args)).structuredContent.reason, reason);
  }
  assert.equal((await call("get_today_summary", {})).structuredContent.reason, "unavailable");
  state.onRead = () => {
    state.role = "member";
  };
  assert.equal((await call("get_payple_balance", {})).structuredContent.reason, "denied");
});

test("MCP 응답에는 가린 미리보기가 담기고 ERP 세션의 명시적인 확정만 저장한다", async (t) => {
  const {rpc,send,state,logs,records}=await setup(t);
  const personal="invoice@example.invalid";
  const reply=await (await rpc("tools/call",{name:"add_note",arguments:{entity:"client",entityId:id,text:personal,requestKey:randomUUID()}})).json();
  assert.ok(!reply.result.isError);
  const {preview,confirmUrl}=reply.result.structuredContent;
  assert.match(preview.note,/이메일 가림/);
  assert.ok(!JSON.stringify(reply).includes(personal));
  assert.deepEqual(JSON.parse(reply.result.content[0].text),reply.result.structuredContent);
  const link=new URL(confirmUrl);
  const data={id:link.pathname.split("/").at(-1),ticket:link.hash.slice(1)};
  const shell=await send(link.pathname);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get("content-security-policy"),"frame-ancestors 'none'");
  assert.equal(shell.headers.get("referrer-policy"),"no-referrer");
  const login=await send("/api/erp/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({login:"fixture",password:"test-passphrase"})});
  const cookie=login.headers.get("set-cookie")!.split(";")[0];
  const post=(step:string,form:object,overrides:Record<string,string>={})=>send("/api/erp/claude-confirm/"+step,{
    method:"POST",headers:{"content-type":"application/json",origin:issuer,cookie,...overrides},body:JSON.stringify(form)});
  assert.equal((await post("review",data,{cookie:"",authorization:"Bearer "+token})).status,401);
  assert.equal((await post("review",data,{authorization:"Bearer "+token})).status,403);
  assert.equal((await post("review",data,{origin:"https://invalid.example"})).status,403);
  const review=await post("review",data);
  assert.equal(review.status,200);
  assert.equal(review.headers.get("cache-control"),"no-store");
  const {detail,csrf}=await review.json();
  assert.equal(detail.note,personal);
  assert.equal((await post("commit",data)).status,400);
  assert.equal((await post("commit",{...data,csrf,change:personal})).status,400);
  assert.equal(state.confirmedNotes,0);
  assert.equal((await post("commit",{...data,csrf})).status,200);
  assert.deepEqual(await (await post("commit",{...data,csrf})).json(), { saved: true, already: true });
  assert.equal(state.confirmedNotes,1);
  assert.deepEqual(records.at(-1)?.slice(1),["add_note",1]);
  assert.ok(!logs.join("\n").includes(data.ticket) && !logs.join("\n").includes(personal));
});

test("직원 작성 권한은 요청에 포함되고 동의 상자를 선택한 경우에만 발급한다", async t=>{
  const {send,state,issued}=await setup(t);
  state.role="member";
  const login=await send("/api/erp/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({login:"fixture",password:"test-passphrase"})});
  const cookie=login.headers.get("set-cookie")!.split(";")[0];
  for(const [scope,check,expected] of [
    ["erp:read",true,["erp:read"]],
    ["erp:read erp:request",false,["erp:read"]],
    ["erp:read erp:request",true,["erp:read","erp:request"]],
  ] as const){
    const first=await send("/api/oauth/authorize?"+new URLSearchParams({...auth,scope}),{headers:{cookie}});
    const flow=first.headers.get("location")!.split("/").pop()!;
    const html=await (await send("/api/oauth/authorize?flow="+flow,{headers:{cookie}})).text();
    assert.equal(html.includes('name="request"'),scope.includes("erp:request"));
    assert.ok(!/name="request"[^>]*checked/.test(html));
    const nonce=html.match(/name="nonce" value="([^"]+)"/)![1];
    const reply=await send("/api/oauth/authorize",{method:"POST",headers:{cookie,origin:issuer},
      body:new URLSearchParams({flow,nonce,decision:"allow",...(check && {request:"yes"})})});
    assert.equal(reply.status,303);
    assert.deepEqual(issued.at(-1)?.[2],expected);
  }
});

test("SDK가 반환하는 쓰기 도구의 힌트·요청 키 설명과 입력·업무 오류 사유", async (t) => {
  const { rpc, state } = await setup(t);
  const { result: { tools } } = await (await rpc("tools/list")).json();
  const writeNames = ["create_visit", "add_note", "create_bill_draft", "request_bill_approval","create_opportunity","schedule_activity","create_quote_draft"];
  for (const tool of tools) {
    if (writeNames.includes(tool.name)) {
      assert.equal(tool.annotations.readOnlyHint, false);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.match(
        tool.inputSchema.properties.requestKey.description,
        /작업마다 새 UUID, 재시도 때만 같은 값/,
      );
    } else assert.equal(tool.annotations.readOnlyHint, true);
  }
  const privateInput = "비공개 품목";
  const invoice = {
    clientId: id,
    requestKey: randomUUID(),
    supplyMonth: "2026-11-01",
    amountBasis: "supply",
    taxType: "TAXABLE",
    items: [{ name: privateInput, amount: 55 }],
  };
  for (const modern of [false, true]) {
    for (const reason of Object.keys(billingReasons) as (keyof typeof billingReasons)[]) {
      state.previewError = new BillingRuleError(reason);
      const args = reason === "too_many_lines"
        ? { ...invoice, items: Array(17).fill(invoice.items[0]) }
        : invoice;
      const reply =
        await (await rpc("tools/call", { name: "create_bill_draft", arguments: args }, token, modern)).json();
      assert.deepEqual(reply.result?.structuredContent, { reason });
      assert.equal(reply.result.isError, true);
      assert.equal(reply.result.content[0].text, billingReasons[reason]);
      assert.ok(!JSON.stringify(reply).includes(privateInput));
    }
    state.previewError = new ErpStoreError(422, "내부 사유", { visitHandoff: "true" });
    const overlap = await (await rpc("tools/call", {name:"create_visit", arguments:{siteId:id,dueOn:"2027-01-03",requestKey:randomUUID()}},token,modern)).json();
    assert.equal(overlap.result.structuredContent.reason, "visit_overlap");
    assert.match(overlap.result.content[0].text, /ERP에서 확정해 주세요.*https:\/\/simda.kr\/erp\/visits\/new/);
    state.previewError = undefined;
    const reply =
      await (await rpc(
        "tools/call",
        { name: "create_bill_draft", arguments: { ...invoice, items: [{ name: privateInput, amount: 0 }] } },
        token,
        modern,
      )).json();
    assert.deepEqual(reply.result?.structuredContent, { reason: "amount_out_of_range" });
  }
});

test("방문 표가 준비되기 전에는 방문 범위를 제안하거나 발급하지 않는다", async (t) => {
  const { send, state, issued } = await setup(t);
  const login = await send("/api/erp/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ login: "fixture", password: "test-passphrase" }),
  });
  const cookie = login.headers.get("set-cookie")!.split(";")[0];
  for (const readyAtDisplay of [false, true]) {
    state.visitsAvailable = readyAtDisplay;
    const start = await send("/api/oauth/authorize?" + new URLSearchParams(auth), { headers: { cookie } });
    const flow = start.headers.get("location")!.split("/").pop()!;
    const html = await (await send("/api/oauth/authorize?flow=" + flow, { headers: { cookie } })).text();
    assert.equal(html.includes('name="visits"'), readyAtDisplay);
    assert.ok(html.includes('name="subscriptions"'));
    state.visitsAvailable = !readyAtDisplay;
    const nonce = html.match(/name="nonce" value="([^"]+)"/)![1];
    const reply = await send("/api/oauth/authorize", {
      method: "POST",
      headers: { cookie, origin: issuer },
      body: new URLSearchParams({ flow, nonce, decision: "allow", visits: "yes", subscriptions: "yes" }),
    });
    assert.equal(reply.status, 303);
    assert.deepEqual(issued.at(-1)?.[2], ["erp:read", "erp:subscriptions:read"]);
  }
});
