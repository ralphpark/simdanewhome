import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import { McpAccess } from "./access";
import { type Authorization, digest, proof, randomToken, resource, supported } from "./oauth";

const client = "https://claude.ai/oauth/test",
  redirect = "https://claude.ai/api/mcp/auth_callback",
  verifier = randomToken();
const input: Authorization = {
  response_type: "code",
  client_id: client,
  redirect_uri: redirect,
  scope: supported.join(" "),
  code_challenge: proof(verifier),
  code_challenge_method: "S256",
  state: "fixture",
  resource,
};
const exchangeCode = (code: string) => ({
  grant_type: "authorization_code" as const,
  client_id: client,
  redirect_uri: redirect,
  resource,
  code,
  code_verifier: verifier,
});
const refresh = (value: string) => ({
  grant_type: "refresh_token" as const,
  client_id: client,
  resource,
  refresh_token: value,
});
function fixture() {
  const codes = new Map<string, any>(), tokens = new Map<string, any>(), audit: unknown[][] = [];
  const state = {
    role: "owner",
    active: true,
    revoked: false,
    fresh: true,
    consent: supported,
    subject: "",
    commits: 0,
    cleanup: 0,
    refreshBucket: [] as string[],
    refreshHits: 1,
  };
  const key = (v: Buffer) => v.toString("hex");
  let tail = Promise.resolve();
  async function query(sql: string, args: any[] = []): Promise<{ rows: any[]; rowCount?: number }> {
    const a = args[0], rows = (...rows: any[]) => ({ rows });
    if (sql === "BEGIN" || sql === "ROLLBACK") return rows();
    if (sql === "COMMIT") {
      state.commits++;
      return rows();
    }
    if (sql.startsWith("WITH old_buckets")) {
      state.cleanup++;
      return rows();
    }
    if (sql.includes("INSERT INTO erp_mcp_rate_buckets")) {
      state.refreshBucket.push(a.toString("hex"));
      return rows({ window_kind: "minute", hits: state.refreshHits });
    }
    if (sql.startsWith("SELECT role FROM erp_staff")) return state.active ? rows({ role: state.role }) : rows();
    if (sql.includes("INSERT INTO erp_mcp_connections")) {
      state.consent = args[3];
      return rows({ id: "connection" });
    }
    if (sql.includes("INSERT INTO erp_mcp_codes")) {
      codes.set(key(a), { redirect_uri: args[2], s256_challenge: args[3], fresh: true });
      return rows();
    }
    if (sql.startsWith("SELECT s.id,s.role,g.id")) {
      assert.match(sql, /FOR SHARE OF s/);
      const found = (sql.includes("erp_mcp_codes") ? codes : tokens).has(key(a));
      return state.active && found && args[1] === client
        ? rows({ id: "staff", role: state.role, grant_id: "connection" })
        : rows();
    }
    if (sql.startsWith("SELECT id,scopes,expires_at")) {
      assert.match(sql, /revoked_at IS NULL AND expires_at>clock_timestamp\(\) AND resource=\$2 FOR UPDATE/);
      return !state.revoked && state.fresh
        ? rows({ id: a, scopes: state.consent, expires_at: new Date() })
        : rows();
    }
    if (sql.startsWith("SELECT *, expires_at")) {
      assert.match(sql, /FOR UPDATE/);
      return rows((sql.includes("erp_mcp_codes") ? codes : tokens).get(key(a)));
    }
    if (sql.includes("SET revoked_at=now() WHERE id=$1")) {
      state.revoked = true;
      return rows();
    }
    if (sql.includes(" SET used_at=now()")) {
      codes.get(key(a)).used_at = true;
      return rows();
    }
    if (sql.includes(" SET consumed_at=now()")) {
      tokens.get(key(a)).consumed_at = true;
      return rows();
    }
    if (sql.includes("INSERT INTO erp_mcp_tokens")) {
      assert.match(sql, /least\(now\(\)\+interval '15 minutes'/);
      assert.match(sql, /least\(now\(\)\+interval '30 days'/);
      for (const [kind, h] of [["access", a], ["refresh", args[1]]] as const) {
        tokens.set(key(h), { kind, resource: args[4], scopes: args[3], fresh: true });
      }
      return rows({ kind: "refresh", seconds: 2592000 }, { kind: "access", seconds: 900 });
    }
    if (sql.includes("WHERE t.token_hash=$1")) {
      for (
        const filter of [
          "t.kind='access'",
          "t.resource=$2",
          "g.resource=$2",
          "t.expires_at>now()",
          "g.expires_at>now()",
          "g.revoked_at IS NULL",
          "s.active",
        ]
      ) assert.ok(sql.includes(filter));
      const v = tokens.get(key(a));
      return v?.kind === "access" && v.resource === args[1] && v.fresh && state.fresh && state.active &&
          !state.revoked
        ? rows({
          staffId: "staff",
          role: state.role,
          connectionId: "connection",
          clientId: client,
          consent: state.consent,
          scopes: v.scopes,
          expiry: 2e9,
        })
        : rows();
    }
    if (sql.includes("INSERT INTO erp_activity")) {
      audit.push(args);
      return rows();
    }
    if (sql.includes("SET last_used_at")) return rows();
    throw Error("예상하지 않은 쿼리 " + sql);
  }
  const db = {
    query,
    connect: async () => {
      const prev = tail;
      let done: () => void;
      tail = new Promise<void>((r) => {
        done = r;
      });
      await prev;
      return { query, release: () => done() };
    },
  };
  const api = new McpAccess(db as unknown as Pool, "secret");
  const issue = () => api.issue(input, "staff", supported, randomToken());
  return { api, state, issue, codes, tokens, audit };
}
test("PKCE, 콜백, client, resource, 코드 수명·재사용, 토큰 원문 미저장", async () => {
  const f = fixture(), code = await f.issue(), v = exchangeCode(code);
  for (
    const patch of [{ code_verifier: randomToken() }, { client_id: "other" }, { redirect_uri: "other" }, {
      resource: "other",
    }]
  ) {
    await assert.rejects(f.api.exchange({ ...v, ...patch }));
  }
  assert.equal(f.tokens.size, 0);
  const issued = await f.api.exchange(v);
  assert.equal(issued.expires_in, 900);
  assert.equal(issued.scope, supported.join(" "));
  assert.ok(!f.codes.has(code));
  assert.ok(f.codes.has(digest(code).toString("hex")));
  assert.ok(f.tokens.has(digest(issued.access_token).toString("hex")));
  assert.ok(!f.tokens.has(issued.refresh_token));
  const actor = await f.api.authenticate(issued.access_token);
  assert.ok(actor);
  await f.api.record(actor, "find_customers", 0);
  assert.deepEqual(f.audit, [["staff", "oauth_consent_granted", null], ["staff", "oauth_code_exchanged", null], [
    "staff",
    "find_customers",
    0,
  ]]);
  assert.equal(await f.api.authenticate(issued.refresh_token), undefined);
  const commits = f.state.commits;
  await assert.rejects(
    f.api.exchange({ ...v, code_verifier: randomToken(), redirect_uri: "https://invalid.example/" }),
    /invalid_grant/,
  );
  assert.ok(f.state.revoked);
  assert.deepEqual(f.audit.at(-1), ["staff", "oauth_reuse_revoked", null]);
  assert.equal(f.state.commits, commits + 1);
  assert.equal(await f.api.authenticate(issued.access_token), undefined);
  const expired = fixture(), old = await expired.issue();
  expired.codes.get(digest(old).toString("hex")).fresh = false;
  await assert.rejects(expired.api.exchange(exchangeCode(old)), /invalid_grant/);
  assert.equal(expired.tokens.size, 0);
});
test("갱신은 범위 축소·교체만 허용하며 동시 재사용으로 연결 전체를 폐기한다", async () => {
  const f = fixture(), initial = await f.api.exchange(exchangeCode(await f.issue()));
  const v = refresh(initial.refresh_token);
  await assert.rejects(f.api.exchange({ ...v, resource: "wrong" }), /invalid_target/);
  const next = await f.api.exchange({ ...v, scope: "erp:read" });
  assert.notEqual(next.refresh_token, initial.refresh_token);
  assert.equal(next.scope, "erp:read");
  await assert.rejects(
    f.api.exchange({ ...refresh(next.refresh_token), scope: supported.join(" ") }),
    /invalid_scope/,
  );
  const copies = await Promise.allSettled([
    f.api.exchange(refresh(next.refresh_token)),
    f.api.exchange(refresh(next.refresh_token)),
  ]);
  assert.deepEqual(copies.map((c) => c.status), ["fulfilled", "rejected"]);
  assert.ok(f.state.revoked);
  assert.equal(await f.api.authenticate(next.access_token), undefined);
  await assert.rejects(f.api.exchange(v), /invalid_grant/);
});
test("현재 직원 상태·동의·만료·자원으로 접근과 갱신을 제한한다", async () => {
  const f = fixture(), pair = await f.api.exchange(exchangeCode(await f.issue()));
  const access = f.tokens.get(digest(pair.access_token).toString("hex")),
    rotation = f.tokens.get(digest(pair.refresh_token).toString("hex"));
  f.state.role = "member";
  assert.deepEqual((await f.api.authenticate(pair.access_token))?.scopes, ["erp:read","erp:request","erp:crm:read","erp:quotes:read","erp:subscriptions:read","erp:visits:read"]);
  f.state.active = false;
  assert.equal(await f.api.authenticate(pair.access_token), undefined);
  await assert.rejects(f.api.exchange(refresh(pair.refresh_token)));
  f.state.active = true;
  access.resource = "other";
  assert.equal(await f.api.authenticate(pair.access_token), undefined);
  access.resource = resource;
  access.fresh = false;
  assert.equal(await f.api.authenticate(pair.access_token), undefined);
  rotation.fresh = false;
  await assert.rejects(f.api.exchange(refresh(pair.refresh_token)));
  rotation.fresh = true;
  f.state.fresh = false;
  await assert.rejects(f.api.exchange(refresh(pair.refresh_token)));
});
test("한도 버킷은 직원 전체 연결을 공유하고, 분 10회·하루 100회에서 멈춘다", async () => {
  const counts = new Map<string, number>(), argsSeen: unknown[] = [];
  let minute = 0;
  const api = new McpAccess({
    query: async (sql: string, [hash, staff]: [Buffer, boolean]) => {
      assert.match(sql, /ON CONFLICT.*DO UPDATE/);
      assert.ok(sql.includes("Asia/Seoul"));
      const rows = (staff ? ["minute", "day_kst"] : ["minute"]).map((kind) => {
        const key = hash.toString("hex") + kind + (kind === "minute" ? minute : "");
        const hits = (counts.get(key) ?? 0) + 1;
        counts.set(key, hits);
        return { window_kind: kind, hits };
      });
      argsSeen.push(hash);
      return { rows };
    },
  } as unknown as Pool, "secret");
  for (let i = 0; i < 100; i++) {
    minute = Math.floor(i / 10);
    assert.ok(await api.limit("staff", "employee-a"));
  }
  assert.equal(await api.limit("staff", "employee-a"), false);
  minute++;
  assert.equal(await api.limit("staff", "employee-a"), false);
  assert.ok(await api.limit("staff", "employee-b"));
  for (let i = 0; i < 10; i++) assert.ok(await api.limit("ip", "unknown"));
  assert.equal(await api.limit("ip", "unknown"), false);
  for (let i = 0; i < 10; i++) assert.ok(await api.limit("intake", "unknown"));
  assert.equal(await api.limit("intake", "unknown"), false);
  for (let i = 0; i < 60; i++) assert.ok(await api.limit("protocol", "employee-a"));
  assert.equal(await api.limit("protocol", "employee-a"), false);
  for(let i=0;i<2;i++) assert.ok(await api.limit("preview","employee-a"));
  assert.equal(await api.limit("preview","employee-a"),false);
  assert.ok(argsSeen.every((a) => Buffer.isBuffer(a) && a.length === 32));
});
test("운영 SQL의 역할·두 scope·90일·직원 변경·RLS 및 관리 조회의 소유자 조건", async () => {
  const sql = readFileSync(new URL("../../../docs/erp/PHASE1BP-A.sql", import.meta.url), "utf8");
  assert.match(sql, /current_user <> 'simda_app'/);
  assert.equal((sql.match(/scopes <@ ARRAY\['erp:read','erp:payple:read'\]/g) ?? []).length, 2);
  assert.ok(!sql.includes("erp:request"));
  assert.match(sql, /via IS NULL AND mcp_tool_name IS NULL AND mcp_result_count IS NULL/);
  assert.match(
    sql,
    /\) NOT VALID;\s*ALTER TABLE public.erp_activity VALIDATE CONSTRAINT erp_activity_mcp_fields;/,
  );
  for (const name of ["add_note", "create_bill_draft", "request_bill_approval"]) {
    assert.ok(sql.includes("'" + name + "'"));
  }
  assert.match(sql, /expires_at <= granted_at \+ interval '90 days'/);
  for (
    const gate of [
      "NOT NEW.active",
      "NEW.password_hash IS DISTINCT FROM OLD.password_hash",
      "array_remove(scopes, 'erp:payple:read')",
      "staff_id = NEW.id",
      "has_table_privilege",
      "relrowsecurity",
    ]
  ) assert.ok(sql.includes(gate));
  const statements: string[] = [];
  const query = async (s: string) => {
    if (!["BEGIN", "COMMIT", "ROLLBACK"].includes(s)) statements.push(s);
    return { rows: [], rowCount: 0 };
  };
  const api = new McpAccess({ query, connect: async () => ({ query, release() {} }) } as unknown as Pool, "s");
  assert.deepEqual(await api.list("staff"), []);
  assert.deepEqual(await api.activity("staff"), []);
  await assert.rejects(api.revoke("staff", "other"), /not_found/);
  for (const s of statements) {
    assert.match(s, /actor\.id=\$1 AND actor.active/);
    assert.match(s, /actor.role='owner'/);
    assert.match(s, /staff_id=actor.id|s.id=actor.id/);
  }
});

test("갱신 한도는 회전 전후 같은 연결을 세고, 성공한 갱신에서 만료 행을 정리한다", async () => {
  const f = fixture(), pair = await f.api.exchange(exchangeCode(await f.issue()));
  const next = await f.api.exchange(refresh(pair.refresh_token));
  assert.equal(f.state.cleanup, 1);
  f.state.refreshHits = 11;
  await assert.rejects(f.api.exchange(refresh(next.refresh_token)), /rate_limit_exceeded/);
  assert.equal(f.state.refreshBucket.length, 2);
  assert.equal(f.state.refreshBucket[0], f.state.refreshBucket[1]);
  f.state.refreshHits = 1;
  await f.api.exchange(refresh(next.refresh_token));
  assert.equal(f.state.cleanup, 2);
  await assert.rejects(f.api.exchange(refresh(pair.refresh_token)), /invalid_grant/);
  assert.deepEqual(f.audit.at(-1), ["staff", "oauth_reuse_revoked", null]);
});
test("대표가 다른 직원 연결을 끊으면 폐기와 고정 사건 한 개가 같은 트랜잭션에 들어간다", async () => {
  const calls: string[] = [], events: any[] = [];
  let target = "employee", fail = false;
  const query = async (s: string, args: any[]) => {
    calls.push(s.split(" ")[0]);
    if (s.startsWith("UPDATE")) return { rows: [{ staff_id: target }] };
    if (s.includes("INSERT INTO erp_activity")) {
      if (fail) throw Error("audit");
      events.push(args);
    }
    return { rows: [] };
  };
  const api = new McpAccess({ connect: async () => ({ query, release() {} }) } as unknown as Pool, "key");
  await api.revoke("owner", "connection");
  assert.deepEqual(calls, ["BEGIN", "UPDATE", "INSERT", "COMMIT"]);
  assert.deepEqual(events, [["owner", "oauth_staff_connection_revoked", null]]);
  target = "owner";
  await api.revoke("owner", "self");
  assert.equal(events.length, 1);
  target = "employee";
  fail = true;
  await assert.rejects(api.revoke("owner", "connection"));
  assert.equal(calls.at(-1), "ROLLBACK");
});
