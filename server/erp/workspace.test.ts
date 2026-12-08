import {PaymentService} from "./payment-ledger";
import {fixtureDatabase} from "./test-helpers/billing-fixture";
import { BankStore } from "./bank-store";
import test from "node:test";
import { once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import express from "express";
import session from "express-session";
import assert from "node:assert/strict";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableColumns } from "drizzle-orm";
import { erpStaff, erpActivity, erpChannels, erpBankReviews,erpBills,erpBillBankMatches,erpClients,erpPaymentSettings } from "../../shared/erp-schema";
import * as appSchema from "../../shared/schema";
import { PgDialect } from "drizzle-orm/pg-core";
import { hashPassword, verifyPassword, failedLoginState, temporarilyLocked, matchesBotToken, regenerateForAdminLogin } from "./auth";
import { activityDiff, clientsQuery, clientConditions, channelsQuery, channelConditions, DrizzleErpStore, ErpStoreError, type ErpStore } from "./store";
import { createErpRouter, workspaceError, loginIp } from "./workspace-routes";
import type { ErpStaff } from "../../shared/erp-schema";
import type { NextFunction, Request, Response, Router } from "express";

test("scrypt uses a fresh 16-byte salt, verifies a 64-byte digest, and rejects malformed hashes", async () => {
  const p = "a-fixture-passphrase";
  const one = await hashPassword(p);
  const two = await hashPassword(p);
  assert.notEqual(one, two);
  assert.match(one, /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.equal(await verifyPassword(p, one), true);
  assert.equal(await verifyPassword(p + "!", one), false);
  assert.equal(await verifyPassword(p, "invalid"), false);
  await assert.rejects(hashPassword("short"));
});

test("five failures start a single 15 minute lock, then the counter restarts", () => {
  const start = new Date("2026-01-01T00:00:00Z");
  let state: { failedLogins: number; lockedUntil: string | null } = { failedLogins: 0, lockedUntil: null };
  for (let i = 1; i <= 5; i++) {
    state = failedLoginState(state.failedLogins, state.lockedUntil, start);
    assert.equal(state.failedLogins, i);
    assert.equal(temporarilyLocked(state.lockedUntil, start), i === 5);
  }
  assert.equal(state.lockedUntil, "2026-01-01T00:15:00.000Z");
  assert.deepEqual(failedLoginState(5, state.lockedUntil, new Date(start.getTime() + 60_000)), state);
  assert.deepEqual(failedLoginState(5, state.lockedUntil, new Date(start.getTime() + 15 * 60_000)), { failedLogins: 1, lockedUntil: null });
});

test("activity diff shows only changed user fields and masks account-like values and credentials", () => {
  assert.deepEqual(activityDiff({ name: "정원", monthlyFee: 300000, phone: null, categories: ["정원"] }, {
    name: "정원", monthlyFee: 350000, phone: "000-0000-0000", updatedAt: "now", passwordHash: "private",
    currentPassword: "private", categories: ["정원"], memo: "비밀번호: private",
    url: "https://fixture.invalid/?password=private", contactPerson: "password: private",
  }), { monthlyFee: [300000, 350000], phone: [null, "000-0000-0000"], memo: [null, "가림"],
    url: [null, "가림"], contactPerson: [null, "가림"] });
});

test("활동 diff는 자유 입력의 계좌번호를 가리고 연락처·ID·금액·선택지를 유지한다", () => {
  const original = {
    memo: "입금 123456789012", payerNames: "입금 123456789012", fee: "정산 123456789012",
    settlementAccountAlias: "010-1234-5678", pgSupport: "010-1234-5678",
    businessNumber: "2208162517", phone: "01012345678", ownerStaffId: "00000000-0000-4000-8000-000000000001",
    clientId: "00000000-0000-4000-8000-000000000002", monthlyFee: 2000000000,
    status: "진행중", categories: ["기타"], invoiceEmail: "123456789012@example.invalid",
    pgAdminUrl: "https://example.invalid/123456789012",
  };
  const next = Object.fromEntries(Object.keys(original).map(key => [key, null]));
  const diff = activityDiff(original, { ...next, memo: "2026-11-29 10시 방문" });
  for (const key of ["memo", "payerNames", "fee", "settlementAccountAlias"]) assert.equal(diff[key][0], "가림");
  assert.equal(diff.memo[1], "2026-11-29 10시 방문");
  for (const key of ["pgSupport", "phone", "ownerStaffId", "clientId", "monthlyFee",
    "status", "categories", "pgAdminUrl"] as const) {
    assert.deepEqual(diff[key], [original[key], null], key);
  }
});

test("list predicates preserve wildcard characters as literals and combine filters with the correct archive scope", () => {
  const dialect = new PgDialect();
  const s = dialect.sqlToQuery(clientConditions(clientsQuery.parse({ q: "A%_1", status: "진행중", category: "정원" }))!);
  assert.match(s.sql, /"archived_at" is null/);
  for (const col of ["legal_name", "payer_names", "contact_person", "business_number"]) assert.ok(s.sql.includes('"' + col + '"'));
  assert.ok(s.sql.includes('"erp_staff"."name"'));
  assert.ok(s.params.includes("%A\\%\\_1%"));
  assert.ok(s.params.includes("진행중"));
  assert.match(s.sql, /@>/);
  const c = dialect.sqlToQuery(channelConditions(channelsQuery.parse({ archived: "true", purpose: "쇼핑몰", pg: "결제 없음" }))!);
  assert.match(c.sql, /"archived_at" is not null/);
  assert.match(c.sql, /"pg" @>/);
  assert.deepEqual(c.params, ["쇼핑몰", '{"결제 없음"}']);
  const search = dialect.sqlToQuery(channelConditions(channelsQuery.parse({ q: "Dodo%_" }))!);
  assert.match(search.sql, /unnest\("erp_channels"."pg"\).*provider.name ilike/);
  assert.ok(search.params.includes("%Dodo\\%\\_%"));
  assert.equal(clientsQuery.safeParse({ sort: "danger" }).success, false);
});

const member: ErpStaff = { id: "00000000-0000-4000-8000-000000000001", name: "직원", login: "member", role: "member", active: true, lastLoginAt: null, slackUserId: null };
const owner = { ...member, role: "owner" as const };
function fixtureStore(partial: Partial<ErpStore> = {}) {
  // Unexpected method calls fail the request instead of silently answering.
  return { async getStaff(id) { assert.equal(id, member.id); return member; }, ...partial } as ErpStore;
}
type Input = { path: string; method?: string; body?: unknown; type?: string; session?: Record<string, unknown>; header?: string; expectedStaff?: string; slackUser?: string; readVersion?:string; team?:string };
type Result = { status: number; body: any; headers: Record<string, string> };
function request(router: Router, { path, method = "GET", body = {}, type = "application/json", session = {}, header, expectedStaff, slackUser, readVersion, team }: Input): Promise<Result> {
  const url = new URL(path, "http://fixture.invalid");
  const req = { method, url: path, query: Object.fromEntries(url.searchParams), body, session, sessionID: "fixture-session", ip: "127.0.0.1",
    get: (key: string) => key === "X-ERP-Read-Version" ? readVersion : key === "X-ERP-Slack-Team-Id" ? team : key === "Authorization" ? header : key === "X-ERP-Staff-Id" ? expectedStaff : key === "X-ERP-Slack-User-Id" ? slackUser : undefined, is: (mime: string) => type === mime } as unknown as Request;
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    const res = { statusCode: 200, locals: {}, set(key: string, value: string) { headers[key] = value; return this; },
      status(n: number) { this.statusCode = n; return this; },
      type(value:string){headers["Content-Type"]=value;return this;},
      send(value:unknown){resolve({status:this.statusCode,body:value,headers});return this;},
      json(value: unknown) { resolve({ status: this.statusCode, body: value, headers }); return this; } };
    (router as unknown as (req: Request, res: Response, next: NextFunction) => void)(req, res as unknown as Response,
      err => reject(err ?? Error("route did not answer")));
  });
}
const signedIn = () => ({ erpStaffId: member.id, erpAt: Date.now() });

test("ERP routes recheck staff activity, reject admin-only sessions and restrict staff and auth activity to owners", async () => {
  const router = createErpRouter(fixtureStore());
  assert.equal((await request(router, { path: "/clients", session: { isAdmin: true } })).status, 401);
  const inactive = createErpRouter(fixtureStore({ async getStaff() { return { ...member, active: false }; } }));
  const session = signedIn();
  assert.equal((await request(inactive, { path: "/me", session })).status, 401);
  assert.equal(session.erpStaffId, undefined);
  for (const path of ["/staff", "/activity?entity=staff&id=" + member.id, "/activity?entity=auth&id=" + member.id]) {
    assert.equal((await request(router, { path, session: signedIn() })).status, 403);
  }
  assert.deepEqual((await request(router, { path: "/me", session: signedIn() })).body, member);
  const directory = createErpRouter(fixtureStore({ async staffOptions() { return [{ id: member.id, name: member.name }]; } }));
  assert.deepEqual((await request(directory, { path: "/staff/options", session: signedIn() })).body, [{ id: member.id, name: member.name }]);
});

test("ERP writes require JSON, validate writable fields and pass only the authenticated actor to the store", async () => {
  let writes = 0;
  const router = createErpRouter(fixtureStore({ async createRecord(input, actor) {
    writes++;
    assert.deepEqual(input, { entity: "client", data: { name: "조경" } });
    assert.equal(actor, member.id);
    return { id: member.id, ...input.data } as any;
  } }));
  const send = (path: string, body: unknown, type?: string) => request(router, { path, body, type, method: "POST", session: signedIn() });
  assert.equal((await send("/clients", { name: "조경" }, "text/plain")).status, 415);
  assert.equal((await send("/clients", { name: "조경", staffId: member.id })).status, 400);
  const bad = await send("/channels", { site: "상점", settlementAccountAlias: "0000 0000 0000" });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.settlementAccountAlias);
  assert.doesNotMatch(JSON.stringify(bad.body), /0000/);
  const badNote = await send("/activity/note", { entity: "client", id: member.id, note: "00000000000" });
  assert.equal(badNote.status, 400);
  const ok = await send("/clients", { name: " 조경 " });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["Cache-Control"], "no-store");
  assert.equal(writes, 1);
});

test("login rotates the session without removing homepage administrator status and logout removes only ERP access", async () => {
  const calls: string[] = [];
  const session = { isAdmin: true, erpStaffId: undefined as string | undefined, erpAt: undefined as number | undefined,
    regenerate(cb: () => void) { this.isAdmin = false; this.erpStaffId = undefined; this.erpAt = undefined; calls.push("rotate"); cb(); },
    save(cb: () => void) { calls.push("save"); cb(); } };
  const router = createErpRouter(fixtureStore({ async authenticate(login, password, ip) {
    assert.equal(login, "member"); assert.ok(password); assert.equal(ip, "127.0.0.1");
    return member;
  } }));
  const login = await request(router, { path: "/login", session, method: "POST", body: { login: "member", password: "pretend-test-input" } });
  assert.equal(login.status, 200);
  assert.deepEqual(calls, ["rotate", "save"]);
  assert.equal(session.erpStaffId, member.id);
  assert.ok(session.erpAt && Math.abs(session.erpAt - Date.now()) < 10000);
  assert.equal(session.isAdmin, true);
  const logout = await request(router, { path: "/logout", method: "POST", session });
  assert.equal(logout.status, 200);
  assert.equal(session.erpStaffId, undefined);
  assert.equal(session.isAdmin, true);
});

test("bot routes require the configured bearer even with a session and keep web writes session-only", async () => {
  const token = "fixture-token";
  assert.equal(matchesBotToken("Bearer fixture-token", undefined), false);
  assert.equal(matchesBotToken("Basic fixture-token", token), false);
  assert.equal(matchesBotToken("Bearer different", token), false);
  assert.equal(matchesBotToken("bearer fixture-token", token), true);
  const router = createErpRouter(fixtureStore({linkedStaff:async()=>member, async botClients(q) {
    assert.equal(q, "정원"); return { items: [], hasMore: false };
  } }), { ERP_BOT_TOKEN: token });
  for (const path of ["/bot/clients?q=정원", "/bot/clients/summary"]) {
    assert.equal((await request(router, { path, session: signedIn() })).status, 401);
    assert.equal((await request(createErpRouter(fixtureStore(), {}), { path, header: "Bearer " + token })).status, 401);
  }
  assert.deepEqual((await request(router, { path: "/bot/clients?q=정원", header: "Bearer " + token,slackUser:"U12345678",readVersion:"staff-v1" })).body, { items: [], hasMore: false });
  assert.equal((await request(router, { path: "/clients", method: "POST", header: "Bearer " + token, body: { name: "정원" } })).status, 401);
});

test("owner receives a reset password once; only the hash reaches the store", async () => {
  let hash: string | undefined;
  const router = createErpRouter(fixtureStore({ async getStaff() { return owner; },
    async resetPassword(id, value, actor) { assert.equal(id, member.id); assert.equal(actor, owner.id); hash = value; return member; },
    async listStaff() { return [member]; },
  }));
  const result = await request(router, { method: "POST", path: "/staff/" + member.id + "/reset-password", session: signedIn() });
  assert.equal(result.status, 200);
  assert.equal(await verifyPassword(result.body.temporaryPassword, hash!), true);
  assert.deepEqual((await request(router, { path: "/staff", session: signedIn() })).body, [member]);
});

test("unexpected database and parser errors do not echo the body", async t => {
  const logged = t.mock.method(console, "error", () => {});
  const router = createErpRouter(fixtureStore({ async listClients() { throw Object.assign(new Error("password=fixture"), { code: "08006" }); } }));
  const res = await request(router, { path: "/clients", session: signedIn() });
  assert.equal(res.status, 500);
  assert.doesNotMatch(JSON.stringify(res.body), /fixture/);
  const reply = { statusCode: 0, body: null as unknown, status(code: number) { this.statusCode = code; return this; },
    json(value: unknown) { this.body = value; return this; } };
  workspaceError(Object.assign(Error("fixture"), { status: 400, body: "password=fixture" }), {} as Request,
    reply as unknown as Response, assert.fail);
  assert.equal(reply.statusCode, 400);
  assert.doesNotMatch(JSON.stringify(reply.body), /fixture/);
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [["[erp]", "Error", "08006"]]);
});

type QueryLog = { sql: string; params: unknown[] };
function recordingStore(answer: (sql: string, params: unknown[]) => unknown[][] | Promise<unknown[][]>, checkPassword?: typeof verifyPassword) {
  const calls: QueryLog[] = [];
  // Drizzle executes its ordinary transaction and generates SQL against a recording PG client.
  const pg = { async query(config: { text: string }, params: unknown[]) {
    calls.push({ sql: config.text, params });
    return { rows: await answer(config.text, params) };
  } };
  const db = drizzle({ client: pg as unknown as import("pg").Pool, schema: appSchema });
  return { db, store: new DrizzleErpStore(db, checkPassword), calls };
}

test("슬랙 수정은 행 잠금 아래에서 현재 값을 대조하고 메모 덮어쓰기와 오래된 결제사 제안을 거부한다", async () => {
  const old: Record<string, unknown> = { id: member.id, memo: "  원래 메모 ", pg: ["페이플"] };
  const row = Object.keys(getTableColumns(erpChannels)).map(key => old[key] ?? null);
  const { store, calls } = recordingStore(sql => {
    if (sql.endsWith("for share")) return [[member.id]];
    if (sql.endsWith("for update") || sql.startsWith('update "erp_channels"')) return [row];
    return [];
  });
  const router = createErpRouter(fixtureStore({ linkedStaff: async () => member, updateRecord: store.updateRecord.bind(store) }), { ERP_BOT_TOKEN: "fixture" });
  const patch = (data: object) => request(router, { path: "/bot/channels/" + member.id, header: "Bearer fixture", method: "PATCH",
    body: { ...data, slackUserId: "U12345678" } });
  assert.equal((await patch({ memo: "덮어쓰기" })).status, 400);
  assert.equal((await patch({ memo: "덮어쓰기", expected: { memo: old.memo } })).status, 400);
  assert.equal((await patch({ memo: "이전 메모\n추가", expected: { memo: "이전 메모" } })).status, 409);
  assert.equal((await patch({ pg: ["Dodo Payments"], expected: { pg: [] } })).status, 409);
  assert.ok(calls.every(call => !/^(update|insert)/.test(call.sql)));
  const appended = "  원래 메모 \n추가";
  assert.equal((await patch({ memo: appended, expected: { memo: old.memo } })).status, 200);
  assert.ok(calls.some(call => call.sql.startsWith('update "erp_channels"') && call.params.includes(appended)));
});

test("봇 거래처 검색은 보관 제외·거래처 단위 한도를 적용하고 허용한 현장 칸과 직원 이름만 반환한다", async () => {
  const client = { name: "정원", legalName: "정원상사", businessNumber: "2208162517", representative: "김대표",
    businessType: "서비스", businessItem: "조경", invoiceEmail: null, status: "진행중", categories: ["정기관리"],
    billingMethod: "월 정액", monthlyFee: 0, payerNames: "정원상사", contactPerson: "김담당", phone: "01012345678",
    email: "garden@example.invalid", address: "정원로", ownerStaffName: "박담당", memo: "입금 123456789012", ownerStaffId: member.id };
  const site = { id: "site-1", name: "본관", address: "정원로 1", visitCycle: "월 1회", preContact: "방문 전 010-1234-5678로 전화",
    accessNotes: "비번: fixture", careNotes: "입금 123456789012", contactPerson: "이소장", phone: "0212345678" };
  const row = (id: number, fields: unknown[]) => [String(id), ...Object.values(client), ...fields];
  const noSite = Object.values(site).map(() => null);
  const rows = [row(1, Object.values(site)), row(1, Object.values({ ...site, name: "별관", accessNotes: "후문 주차" })),
    ...Array.from({ length: 19 }, (_, i) => row(i + 2, noSite))];
  const { store, calls } = recordingStore(() => rows);
  store.linkedStaff = async()=>member;
  const router = createErpRouter(store, { ERP_BOT_TOKEN: "fixture" });
  const search = () => request(router, { path: "/bot/clients?q=정원", header: "Bearer fixture",slackUser:"U12345678",readVersion:"staff-v1" });
  const first = await search();
  assert.equal(first.status, 200);
  assert.equal(first.body.hasMore, false);
  assert.equal(first.body.items.length, 20);
  assert.deepEqual(first.body.items[0], { id: "1", ...client, memo: "가림", sites: [
    { ...site, preContact: "가림", accessNotes: "가림", careNotes: "가림" }, { ...site, name: "별관", preContact: "가림", accessNotes: "후문 주차", careNotes: "가림" },
  ] });
  assert.deepEqual(first.body.items[1].sites, []);
  rows.push(row(21, noSite));
  const more = await search();
  assert.deepEqual(more.body, { items: first.body.items, hasMore: true });
  rows.length = 0;
  assert.deepEqual((await search()).body, { items: [], hasMore: false });
  const [{ sql, params }] = calls;
  assert.match(sql, /left join "erp_sites" on .*"erp_sites"."archived_at" is null/);
  assert.match(sql, /in \(select "id" from "erp_clients" where \("erp_clients"."archived_at" is null and .* ilike \$1\).*limit \$2\)/);
  assert.deepEqual(params, ["%정원%", 21]);
  assert.doesNotMatch(sql, /password_hash|"login"|last_login_at|erp_activity|"ip"/);
});

test("봇 summary는 검색 한도 없이 거래처별로 상태·복수 구분·서로 다른 현장 주기를 집계한다", async () => {
  const { store, calls } = recordingStore(() => [
    ["진행중", ["정기관리", "정원", "정원"], ["주 1회", "월 2회", null]],
    ["종료", [], [null]],
    ...Array.from({ length: 20 }, () => ["진행중", ["정기관리"], ["주 1회"]]),
  ]);
  store.linkedStaff = async()=>member;
  const router = createErpRouter(store, { ERP_BOT_TOKEN: "fixture" });
  const result = await request(router, { path: "/bot/clients/summary", header: "Bearer fixture",slackUser:"U12345678",readVersion:"staff-v1" });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { total: 22, byStatus: { 진행중: 21, 일시중지: 0, 종료: 1 },
    byCategory: { 정기관리: 21, 정원: 1, "실내 큐레이션": 0, 교육: 0, 납품: 0, 기타: 0 },
    byVisitCycle: { "주 1회": 21, "월 2회": 1, "월 1회": 0, 비정기: 0 } });
  assert.match(calls[0].sql, /json_agg\(distinct "erp_sites"."visit_cycle"\)/);
  assert.match(calls[0].sql, /left join "erp_sites" on .*"erp_sites"."archived_at" is null\) where "erp_clients"."archived_at" is null group by "erp_clients"."id"/);
  assert.doesNotMatch(calls[0].sql, /limit|erp_staff|erp_activity/);
});

test("IP 실패 20회에서 429, 추가 계정 조회·해시 계산·감사 쓰기 없이 거절", async () => {
  let failures = 19;
  let passwordChecks = 0;
  const attempts = recordingStore((sql, params) => {
    if (sql.startsWith("select count(")) return [[failures]];
    if (sql.startsWith('insert into "erp_activity"')) {
      failures++;
      assert.ok(params.includes("127.0.0.1"));
      assert.ok(params.includes("login_failed"));
      assert.ok(!params.includes("unknown-staff"));
    }
    return [];
  }, async () => { passwordChecks++; return false; });
  const router = createErpRouter(attempts.store);
  const send = () => request(router, { method: "POST", path: "/login", body: { login: "unknown-staff", password: "fixture" } });
  assert.equal((await send()).status, 401);
  assert.equal(failures, 20);
  assert.equal(passwordChecks, 1);
  const before = attempts.calls.length;
  const response = await send();
  assert.equal(response.status, 429);
  assert.equal(response.body.message, "잠시 뒤 다시 시도해 주세요");
  const [begin, lock, count, rollback] = attempts.calls.slice(before);
  assert.equal(begin.sql, "begin isolation level read committed");
  assert.equal(passwordChecks, 1);
  assert.match(lock.sql, /pg_advisory_xact_lock/);
  assert.deepEqual(lock.params, ["127.0.0.1"]);
  assert.match(count.sql, /"ip" = \$1.*"action" = \$2.*"created_at" > statement_timestamp\(\) - interval '15 minutes'/);
  assert.deepEqual(count.params, ["127.0.0.1", "login_failed"]);
  assert.equal(rollback.sql, "rollback");
  assert.equal(attempts.calls.length - before, 4);
  assert.equal(loginIp("::ffff:127.0.0.1"), loginIp("127.0.0.1"));
  assert.equal(loginIp("2001:0db8:0000:0000:0000:0000:0000:0001"), loginIp("2001:db8::1"));
  assert.equal(loginIp("invalid"), null);
});

test("계정 잠금 해제와 시스템 감사는 같은 트랜잭션으로 실행", async () => {
  const attempts = recordingStore(sql => sql.startsWith('update "erp_staff"') ? [[member.id]] : []);
  assert.equal(await attempts.store.unlockStaff("member"), true);
  const [begin, update, audit, commit] = attempts.calls;
  assert.equal(begin.sql, "begin");
  assert.match(update.sql, /"failed_logins" = \$\d+, "locked_until" = \$\d+/);
  assert.ok(update.params.includes(0));
  assert.ok(update.params.includes(null));
  assert.ok(update.params.includes("member"));
  assert.ok(audit.params.includes("unlock") && audit.params.includes(member.id));
  assert.equal(commit.sql, "commit");
  const missing = recordingStore(() => []);
  assert.equal(await missing.store.unlockStaff("missing"), false);
  assert.ok(missing.calls.every(q => !q.sql.includes('insert into "erp_activity"')));
});

test("ERP 세션은 로그인 12시간 뒤 절대 만료하며 관리자 권한을 유지한다", async () => {
  let reads = 0;
  const router = createErpRouter(fixtureStore({ async getStaff() { reads++; return member; } }));
  for (const erpAt of [undefined, Date.now() - 12 * 60 * 60_000, NaN]) {
    const session = { erpStaffId: member.id, erpAt, isAdmin: true };
    assert.equal((await request(router, { path: "/me", session })).status, 401);
    assert.equal(session.erpStaffId, undefined);
    assert.equal(session.erpAt, undefined);
    assert.equal(session.isAdmin, true);
  }
  assert.equal(reads, 0);
  const valid = { erpStaffId: member.id, erpAt: Date.now() - 11 * 60 * 60_000 };
  const originalAt = valid.erpAt;
  assert.equal((await request(router, { path: "/me", session: valid })).status, 200);
  assert.equal(valid.erpAt, originalAt);
});

test("홈 관리자 로그인은 세션 ID만 교체하고 기존 ERP 로그인 시각은 유지한다", async () => {
  const original = { erpStaffId: member.id, erpAt: Date.now() - 40000 };
  const req = { session: { ...original, regenerate(done: () => void) { Object.assign(req, { session: {} }); done(); } } };
  await new Promise<void>((resolve, reject) => regenerateForAdminLogin(req as unknown as Request, err => err ? reject(err) : resolve()));
  assert.deepEqual(req.session, { ...original, isAdmin: true });
});

test("복구 요청 직원이 바뀌면 저장소 수정 전에 409", async () => {
  let writes = 0;
  const router = createErpRouter(fixtureStore({ async updateRecord() { writes++; return {} as any; } }));
  function patch(expectedStaff?: string) {
    return request(router, { method: "PATCH", path: "/clients/" + member.id, body: { name: "새 이름" }, session: signedIn(), expectedStaff });
  }
  assert.equal((await patch("other")).status, 409);
  assert.equal(writes, 0);
  assert.equal((await patch(member.id)).status, 200);
  assert.equal((await patch()).status, 200);
  assert.equal(writes, 2);
});

test("현장 PATCH에서 상위 거래처를 지정할 수 없고 보관 항목은 잠금 후 409", async () => {
  const row = [member.id, "2026-11-01", "2026-11-01", "2026-11-02", ...Array(30).fill(null)];
  const records = recordingStore(sql => sql.endsWith("for update") ? [row] : []);
  const router = createErpRouter(fixtureStore({ updateRecord: records.store.updateRecord.bind(records.store) }));
  const patch = (path: string, body: unknown) => request(router, { path, body, method: "PATCH", session: signedIn() });
  assert.equal((await patch("/sites/" + member.id, { clientId: member.id })).status, 400);
  assert.equal(records.calls.length, 0);
  for (const [path, data] of [["clients", { name: "거래처" }], ["sites", { name: "현장" }], ["channels", { site: "채널" }]] as const) {
    const result = await patch("/" + path + "/" + member.id, data);
    assert.equal(result.status, 409);
    assert.equal(result.body.message, "보관된 항목입니다. 먼저 되살려 주세요");
  }
  assert.ok(records.calls.every(call => !/^(update|insert)/.test(call.sql)));
});

test("19회 누적한 IP의 두 동시 요청 중 하나만 추가 실패를 기록한다", async () => {
  let failures = 19;
  let pending = Promise.resolve();
  let checks = 0;
  function attempt() {
    let release: (() => void) | undefined;
    const { store } = recordingStore(async sql => {
      if (sql.includes("pg_advisory_xact_lock")) {
        const previous = pending;
        pending = new Promise<void>(resolve => { release = resolve; });
        await previous;
      }
      if (sql.startsWith("select count(")) return [[failures]];
      if (sql.startsWith('insert into "erp_activity"')) failures++;
      if (sql === "commit" || sql === "rollback") release?.();
      return [];
    }, async () => { checks++; return false; });
    return request(createErpRouter(store), { method: "POST", path: "/login", body: { login: "member", password: "fixture" } });
  }
  const responses = await Promise.all([attempt(), attempt()]);
  assert.deepEqual(responses.map(res => res.status).sort(), [401, 429]);
  assert.equal(checks, 1);
  assert.equal(failures, 20);
});

test("기존 쿠키가 있는 429는 express-session의 touch·set·destroy를 호출하지 않는다", async t => {
  const memory = new session.MemoryStore();
  const touch = t.mock.method(memory, "touch");
  const set = t.mock.method(memory, "set");
  const destroy = t.mock.method(memory, "destroy");
  const app = express();
  app.use(express.json());
  app.use(session({ store: memory, secret: "test-session-signing-value", resave: false, saveUninitialized: false, unset: "keep" }));
  app.get("/seed", (req, res) => { req.session.isAdmin = true; res.end(); });
  app.get("/still-admin", (req, res) => res.status(req.session.isAdmin ? 200 : 401).end());
  app.use("/api/erp", createErpRouter(fixtureStore({ async authenticate() { throw new ErpStoreError(429, "잠시 뒤 다시 시도해 주세요"); } })));

  async function inMemoryRequest(path: string, cookie?: string) {
    const socket = new Duplex({ read() {}, write(_chunk, _enc, done) { done(); } }) as Socket;
    const req = new IncomingMessage(socket);
    req.url = path;
    req.method = path === "/api/erp/login" ? "POST" : "GET";
    const body = req.method === "POST" ? JSON.stringify({ login: "member", password: "fixture" }) : "";
    req.headers = { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...(cookie && { cookie }) };
    req.complete = true;
    req.push(Buffer.from(body));
    req.push(null);
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const done = once(res, "finish");
    app(req, res);
    await done;
    socket.destroy();
    return res;
  }
  const seed = await inMemoryRequest("/seed");
  const cookie = String(seed.getHeader("Set-Cookie")).split(";")[0];
  assert.ok(cookie.startsWith("connect.sid="));
  assert.equal(set.mock.callCount(), 1);
  const limit = await inMemoryRequest("/api/erp/login", cookie);
  assert.equal(limit.statusCode, 429);
  assert.equal(limit.getHeader("Set-Cookie"), undefined);
  assert.equal(touch.mock.callCount(), 0);
  assert.equal(set.mock.callCount(), 1);
  assert.equal(destroy.mock.callCount(), 0);
  assert.equal((await inMemoryRequest("/still-admin", cookie)).statusCode, 200);
  assert.equal(touch.mock.callCount(), 1);
});

test("봇 쓰기는 토큰과 연결된 직원을 확인한 뒤 웹 검사와 보관 경로만 사용한다", async () => {
  const user = "U12345678", header = "Bearer fixture";
  const archives: unknown[] = [];
  const router = createErpRouter(fixtureStore({
    async linkedStaff(id) { return id === user ? member : undefined; },
    async archiveRecord(...args) { archives.push(args); return {} as any; },
  }), { ERP_BOT_TOKEN: "fixture" });
  const send = (method: string, path: string, body: object) => request(router, { method, path: "/bot/" + path, header, body });
  assert.deepEqual((await send("GET", "staff/by-slack/" + user, {})).body, { name: member.name, role: "member" });
  assert.equal((await send("GET", "staff/by-slack/U00000000", {})).status, 404);
  for (const slackUserId of [undefined, "U00000000", "invalid"]) {
    assert.equal((await send("POST", "clients", { name: "정원", slackUserId })).status, 403);
  }
  assert.equal((await request(router, { path: "/bot/clients", method: "POST", session: signedIn(), body: { slackUserId: user, name: "정원" } })).status, 401);
  for (const [method, path, body] of [
    ["POST", "clients", { memo: "123456789012", name: "정원" }],
    ["PATCH", "sites/" + member.id, { careNotes: "123456789012" }],
    ["PATCH", "channels/" + member.id, { settlementAccountAlias: "123456789012" }],
    ["POST", "activity/note", { entity: "site", id: member.id, note: "123456789012" }],
  ] as const) {
    const result = await send(method, path, { ...body, slackUserId: user });
    assert.equal(result.status, 400);
    assert.match(JSON.stringify(result.body.fields), /계좌번호/);
    assert.doesNotMatch(JSON.stringify(result.body), /123456789012/);
  }
  for (const entity of ["client", "site"]) {
    const path = entity + "s/" + member.id;
    assert.equal((await send("DELETE", path, { slackUserId: user })).status, 404);
    assert.equal((await send("POST", path + "/restore", { slackUserId: user })).status, 404);
    assert.equal((await send("POST", path + "/archive", { slackUserId: user })).status, 200);
  }
  assert.deepEqual(archives, ["client", "site"].map(entity => [entity, member.id, true, { staffId: member.id, slackUserId: user }]));
  assert.equal((await send("POST", "channels", { slackUserId: user, site: "몰" })).status, 404);
  assert.equal((await send("POST", "channels/" + member.id + "/archive", { slackUserId: user })).status, 404);
  assert.equal((await send("POST", "activity/note", { slackUserId: user, entity: "staff", id: member.id, note: "메모" })).status, 403);
});

test("직원 연결을 대표만 설정·해제하고 중복 ID는 필드 오류로 표시한다", async () => {
  const path = "/staff/" + member.id;
  const user = "U12345678";
  const patches: unknown[] = [];
  const router = createErpRouter(fixtureStore({ async getStaff() { return owner; },
    async updateStaff(_id, patch) {
      patches.push(patch);
      if (patch.slackUserId === "U00000000") throw Object.assign(Error(), { code: "23505", constraint: "erp_staff_slack_user_id_idx" });
      return { ...member, ...patch };
    },
  }));
  const edit = (slackUserId: string | null, api = router) => request(api, { method: "PATCH", path, body: { slackUserId }, session: signedIn() });
  assert.equal((await edit(user, createErpRouter(fixtureStore()))).status, 403);
  assert.equal((await edit("U123")).status, 400);
  assert.equal((await edit(user)).body.slackUserId, user);
  assert.equal((await edit(null)).body.slackUserId, null);
  const duplicate = await edit("U00000000");
  assert.equal(duplicate.status, 409);
  assert.ok(duplicate.body.fields.slackUserId);
  assert.deepEqual(patches, [{ slackUserId: user }, { slackUserId: null }, { slackUserId: "U00000000" }]);
});

test("슬랙 메모는 저장 시 연결·활성·잠금을 재확인하고 같은 트랜잭션에 작성자와 경유 표시를 기록한다", async () => {
  const actor = { staffId: member.id, slackUserId: "U12345678" };
  const { store, calls } = recordingStore(sql => sql.startsWith("select") ? [[member.id]] : []);
  await store.note("site", member.id, "후문 방문", actor);
  const [begin, staff, site, activity, commit] = calls;
  assert.equal(begin.sql, "begin");
  assert.match(staff.sql, /"slack_user_id" = .*"active" = .*"locked_until" is null or .*"locked_until" <= statement_timestamp\(\).*for share/);
  assert.deepEqual(staff.params, [member.id, actor.slackUserId, true]);
  assert.match(site.sql, /"erp_sites".*for key share/);
  assert.match(activity.sql, /insert into "erp_activity"/);
  for (const value of ["site", "note", actor.staffId, "via: slack\n후문 방문"]) assert.ok(activity.params.includes(value));
  assert.equal(commit.sql, "commit");
  const denied = recordingStore(() => []);
  await assert.rejects(denied.store.note("site", member.id, "메모", actor), { status: 403 });
  assert.ok(denied.calls.every(q => !q.sql.startsWith("insert")));
});

test("청구 웹·봇 경계는 세션 401, 봇 토큰 401, 미연결 403을 구별하며 연결 직원만 읽는다", async () => {
  const { store } = recordingStore(() => []);
  const router = createErpRouter(fixtureStore({
    async linkedStaff(id) { return id === "U12345678" ? member : undefined; },
    botBills: store.botBills.bind(store), listBills: store.listBills.bind(store), billDetail: store.billDetail.bind(store)
  }), { ERP_BOT_TOKEN: "fixture" });
  assert.equal((await request(router, { path: "/bills" })).status, 401);
  assert.equal((await request(router, { path: "/bills", session: signedIn() })).status, 200);
  assert.equal((await request(router, { path: "/bills/" + member.id, session: signedIn() })).status, 404);
  const path = "/bot/bills", header = "Bearer fixture";
  assert.equal((await request(router, { path })).status, 401);
  assert.equal((await request(router, { path, header })).status, 403);
  assert.equal((await request(router, { path, header, slackUser: "U00000000" })).status, 403);
  assert.equal((await request(router, { path, header, slackUser: "U12345678" })).status, 200);
  for (const query of ["limit=51", "from=2026-11-30&to=2026-11-01", "customer=", "snapshot=true"]) {
    assert.equal((await request(router, { path: path + "?" + query, header, slackUser: "U12345678" })).status, 400);
  }
  assert.equal((await request(router, { path: "/bills", method: "POST", session: signedIn() })).status, 400);
});

test("청구 목록은 월·거래처·상태·검색을 SQL에서 적용하고 페이지와 묶음을 반환한다", async () => {
  const row = [member.id, "ERP-1", "청구", null, null, "식물", null, null, null, 100, null, null, "review"];
  const { store, calls } = recordingStore(() => [row, row]);
  const result = await store.listBills({ q: "A%_", status: "review", month: "2026-11", clientId: member.id, group: "month", sort: "date_desc", page: 2, pageSize: 1 });
  const [{ sql, params }] = calls;
  for (const p of ["%A\\%\\_%", "2026-11-01", member.id, "review", 2, 1]) assert.ok(params.includes(p));
  assert.match(sql, /interval '1 month'/);
  assert.match(sql, /order by .*DESC NULLS LAST.*limit .*offset/i);
  assert.equal(result.hasMore, true);
  assert.deepEqual(result.groups, [{ key: null, label: "날짜 없음", ids: [member.id] }]);
});
test("봇 청구는 양 끝 날짜와 미발행·미결 필터를 먼저 적용하며 키·승인번호·스냅숏을 내보내지 않는다", async () => {
  const row = ["ERP-1", ["거래처", null], "한 품목", 10005, "2026-11-30", "TAX_FREE", null, 10005, "draft", false, member.id, 1, null, null];
  const { store, calls } = recordingStore(() => [row, row]);
  const result = await store.botBills({ customer: "거래", from: "2026-11-01", to: "2026-11-30", status: "미요청", workflowStatus: "draft", unissued: "true", limit: 1 });
  const [{ sql, params }] = calls;
  assert.match(sql, /lower\(replace\(client.source_id, '-', ''\)\) = replace\(r.source_id::text, '-', ''\)/);
  assert.match(sql, /HAVING count\(\*\) = 1/);
  assert.match(sql, /not exists.*erp_bill_issue_attempts/is);
  assert.match(sql, /written_on" >=.*written_on" <=/s);
  assert.match(sql, /nts_transaction_id" IS NOT NULL/);
  assert.doesNotMatch(sql, /snapshot|bolta_key|issuance_key|bolta_reference/i);
  for (const p of ["%거래%", "2026-11-01", "2026-11-30", "draft", "requested", "approved", "failed", "pending", "review", 2]) assert.ok(params.includes(p));
  assert.deepEqual(result, {
    hasMore: true, items: [{
      billNo: "ERP-1", customerNames: ["거래처", null], itemName: "한 품목", supplyAmount: 10005,
      writtenOn: "2026-11-30", taxType: "TAX_FREE", taxAmount: null, totalAmount: 10005, workflowStatus: "draft", id:member.id, contentVersion:1,lastApprovalState:null,lineItems:null,hasApprovalNumber: false, status: "미요청"
    }]
  });
});
test("청구 상세는 같은 읽기 트랜잭션에서 현장·세 금액·최근 결재·현재 발행 시도만 가져온다", async () => {
  const { store, calls } = recordingStore(sql => {
    if (sql.includes('from "erp_bills"')) return [[member.id, "ERP-1", "정기 관리", member.id, "거래처", "관리",
      "2026-11-30", "2026-11-01", "TAXABLE", "10005", "1001", "11006", "issued", null, "청구 메모", ["거래처"], member.id, "본 현장", "정기 식물관리",
      1, true, "발행 완료", true, "NTS-1", null, true, null, null]];
    if (sql.includes('from "erp_approvals"')) return [[member.id, "consumed", member.id, "2026-11-28", member.id, member.id, "2026-11-29", "확인", null, null]];
    if (sql.includes('from "erp_bill_issue_attempts"')) return [["completed", "erp", "2026-11-29", "2026-11-30"]];
    return [];
  });
  const detail = await store.billDetail(member.id);
  assert.equal(detail.clientName, "거래처");
  assert.equal(detail.siteName, "본 현장");
  assert.deepEqual([detail.supplyAmount, detail.taxAmount, detail.totalAmount], [10005, 1001, 11006]);
  assert.equal(detail.latestApproval?.state, "consumed");
  assert.equal(detail.currentAttempt?.state, "completed");
  assert.match(calls[0].sql, /repeatable read.*read only/);
  assert.match(calls.find(c => c.sql.includes('from "erp_approvals"'))!.sql, /order by .*desc.*limit/i);
  assert.match(calls.find(c => c.sql.includes('from "erp_bill_issue_attempts"'))!.sql, /"bolta_reference" = "erp_bill_issue_attempts"."reference"/);
  assert.equal(calls.at(-1)?.sql, "commit");
});

test("웹 청구의 인증·지정 대표 경로와 서버 생성 필드 보호", async () => {
  const api=createErpRouter(fixtureStore({billing: { patch() { assert.fail("잘못된 요청이 저장소에 도달했습니다"); } } as unknown as ErpStore["billing"]}));
  for (const suffix of ["approve","reject"]) {
    const input={path:"/approvals/"+member.id+"/"+suffix,method:"POST",body:{expectedVersion:1}};
    assert.equal((await request(api,input)).status,401);
    assert.equal((await request(api,{...input,session:signedIn()})).status,403);
  }
  for (const suffix of ["resolve-review","reconcile","retry-now"]) {
    assert.equal((await request(api,{path:"/bills/"+member.id+"/"+suffix,method:"POST",session:signedIn()})).status,403);
  }
  assert.equal((await request(api,{path:"/approvals",session:signedIn()})).status,403);
  for (const data of [{status:"approved"},{snapshot:{}},{taxAmount:0},{boltaReference:"지정"},{title:"송금 123456789012"}]) {
    assert.equal((await request(api,{path:"/bills/"+member.id,method:"PATCH",session:signedIn(),
      body:{...data,expectedVersion:1,expectedStatus:"draft"}})).status,400);
  }
});

test("대표 승인함은 지정 건·대기 우선 요청순 및 미결 대조 건수를 조회한다", async () => {
  const {store,calls}=recordingStore(sql=>{
    if (sql.endsWith("for share")) return [[owner.id,"owner"]];
    if (sql.includes('from "erp_approvals"')) return [["결재","tax_invoice_issue","청구","ERP-9","pending","2026-11-30","직원",100,"승인 DM 송달","월 청구","거래처","2026-11-30"]];
    if (sql.includes("count(*) filter")) return [[2,3,1]];
    return [];
  });
  const result=await store.billing.approvals(owner.id);
  assert.equal(result.pending,1);
  assert.deepEqual(result.recovery,{ready:2,tracking:3,older:1});
  const inbox=calls.find(c=>c.sql.includes('from "erp_approvals"'))!;
  assert.match(inbox.sql,/"assigned_to" = .*order by case when .*pending.*"requested_at" asc/);
  assert.deepEqual(inbox.params,[owner.id]);
});

test("거래처 사업자번호·계산서 이메일은 추가·변경·삭제와 과거 활동 조회 모두 변경 표시만 남긴다",async()=>{
  const before={businessNumber:"2208162517",invoiceEmail:"old@example.invalid"};
  const after={businessNumber:"5748802211",invoiceEmail:"new@example.invalid"};
  const masked={businessNumber:[null,"변경됨"],invoiceEmail:[null,"변경됨"]};
  for(const [old,next] of [[{},before],[before,after],[after,{businessNumber:null,invoiceEmail:null}]])
    assert.deepEqual(activityDiff(old,next),masked);
  assert.deepEqual(activityDiff(before,before),{});
  const record:Record<string,unknown>={id:member.id,entity:"client",entityId:member.id,action:"update",
    changes:{businessNumber:[before.businessNumber,after.businessNumber],invoiceEmail:[before.invoiceEmail,after.invoiceEmail]},createdAt:new Date().toISOString()};
  const {store}=recordingStore(sql=>sql.includes('from "erp_activity"')
    ? [[...Object.keys(getTableColumns(erpActivity)).map(k=>record[k]??null),null]]:[[member.id]]);
  const [row]=await store.activity("client",member.id);
  assert.deepEqual(row.changes,masked);
});

test("대조·재시도 웹 경로는 대표 요청에도 임의 참조번호나 키를 받지 않는다",async()=>{
  const api=createErpRouter(fixtureStore({async getStaff(){return owner;},billing:{
    retry(){assert.fail("요청 본문의 식별자가 대조 함수로 전달됐습니다.");},
  } as unknown as ErpStore["billing"]}));
  for(const suffix of ["reconcile","retry-now"]) {
    for(const fields of [{reference:"다른-청구"},{issuanceKey:"다른-키"}]){
      const result=await request(api,{path:"/bills/"+member.id+"/"+suffix,method:"POST",session:signedIn(),
        body:{expectedVersion:1,...fields}});
      assert.equal(result.status,400);
    }
  }
});

test("봇 결재 HTTP 경로에서 미연결·member를 403으로 거절하고 운영자용 발행 경로를 열지 않는다",async()=>{
  const api=createErpRouter(fixtureStore({async linkedStaff(user){return user==="U12345678"?member:undefined;}}),{ERP_BOT_TOKEN:"fixture"});
  const post=(path:string,slackUserId:string,header="Bearer fixture")=>request(api,{path,method:"POST",header,body:{slackUserId}});
  for(const op of ["interaction","approve","reject"]) {
    const path="/bot/approvals/"+owner.id+"/"+op;
    for(const user of ["U12345678","U00000000"]) assert.equal((await post(path,user)).status,403);
    assert.equal((await post(path,"U12345678","Bearer 다른토큰")).status,401);
  }
  for (const op of ["retry-now","reconcile","resolve-review"]) assert.equal((await post("/bot/bills/"+member.id+"/"+op,"U12345678")).status,404);
});

test("ERP 송달 조회는 웹에서 닫힌 결재의 실제 상태와 원 DM을 복구하고 민감한 스냅숏은 제외한다",async()=>{
  const {erpApprovals}=await import("../../shared/erp-schema");
  const snapshot={clientName:"정원",supplyMonth:"2026-11-01",supplyAmount:10005,taxAmount:1001,totalAmount:11006,
    invoice:{date:"2026-11-30",taxType:"TAXABLE",items:[{name:"관리"}],supplied:{organizationName:"정원상회",
      identificationNumber:"민감한 사업자번호",managers:[{email:"bill@example.invalid"}]}}};
  const approval:Record<string,unknown>={id:member.id,state:"closed",targetVersion:1,snapshot,assignedTo:owner.id,
    requestedBy:member.id,closedReason:"거래처 발행정보 변경",slackTeamId:"T123",slackDmChannel:"D123",slackDmTs:"123.456",slackRecipientId:"U12345678"};
  const {store,calls}=recordingStore(sql=>{
    if(sql.includes("order by")) return Array.from({length:51},()=>[member.id]);
    return [[...Object.keys(getTableColumns(erpApprovals)).map(key=>approval[key]??null),"ERP-1","draft",2,null,null,
      "대표","U12345678",true,true,"closed/draft/2","직원"]];
  });
  const {ids,after}=await store.billing.delivery.queue();
  assert.equal(ids.length,50);assert.equal(after,member.id);
  assert.match(calls[0].sql,/"slack_rendered_state" is distinct from/);
  assert.match(calls[0].sql,/"slack_receipt_ts" is null/);
  const n=await store.billing.delivery.read(member.id);
  assert.equal(n.pending,false);assert.equal(n.state,"내용 변경됨");
  assert.deepEqual(n.location,{team:"T123",channel:"D123",ts:"123.456",user:"U12345678"});
  assert.equal(n.requester,"직원");assert.equal(n.receiptNeeded,false);
  assert.doesNotMatch(JSON.stringify(n),/민감한 사업자번호|identificationNumber|snapshot/);
});

test("은행 원장 API는 직원의 출금 필터를 DB 조회 전에 403으로 거절한다", async () => {
  const bank = new DrizzleErpStore({} as ConstructorParameters<typeof DrizzleErpStore>[0]).bank;
  const router = createErpRouter(fixtureStore({ bank }));
  const response = await request(router, { path: "/bank/transactions?direction=out", session: signedIn() });
  assert.equal(response.status, 403);
  assert.match(response.body.message, /대표/);
});

test("은행 조회 SQL은 직원에게 입금만 투영하고 본인 입금 전용 묶음만 조회한다", async () => {
  const { store, calls } = recordingStore(() => []);
  const router = createErpRouter(fixtureStore({ bank: store.bank }));
  for (const path of ["/bank/transactions?from=2099-01-01&to=2099-02-02&alias=" + encodeURIComponent("주거래"), "/bank/imports"]) {
    assert.equal((await request(router, { path, session: signedIn() })).status, 200);
  }
  assert.match(calls[0].sql, /"direction" = \$/);
  assert.ok(["in", "2099-01-01", "2099-02-02", "주거래"].every(v => calls[0].params.includes(v)));
  assert.doesNotMatch(calls[0].sql, /balance_after/);
  assert.match(calls[1].sql, /"submitted_by" = \$/);
  assert.match(calls[1].sql, /"requires_owner_review" = \$/);
  assert.ok(calls[1].params.includes(member.id)); assert.ok(calls[1].params.includes(false));
  assert.doesNotMatch(calls[1].sql, /inserted_out_won/);
  await store.bank.transactions(owner, { direction: "out", page: 1 });
  await store.bank.history(owner, 1);
  assert.match(calls[2].sql, /"balance_after"/); assert.ok(calls[2].params.includes("out"));
  assert.match(calls[3].sql, /"inserted_out_won"/);
});

test("웹 미리보기는 쓰지 않고 확정은 원장·묶음·활동·요청 키를 같은 트랜잭션에 쓴다", async () => {
  const batchId = "00000000-0000-4000-8000-000000000099";
  const { db, calls } = recordingStore(sql => {
    if (sql.includes('from "erp_staff"') && sql.endsWith("for share")) return [["member"]];
    if (sql.startsWith('insert into "erp_bank_imports"')) return [[batchId]];
    return [];
  });
  const bank = new BankStore(db, () => "fixture-test-only");
  const router = createErpRouter(fixtureStore({ bank }));
  const raw = { kind: "paste", alias: "주거래", content: "거래일,입금액,적요\n2099-04-08,173,000000-00-000000",
    requestKey: "00000000-0000-4000-8000-000000000088" };
  const send = (action: string, body: object) => request(router, {
    path: "/bank/imports/" + action, method: "POST", session: signedIn(), body,
  });
  const preview = await send("preview", raw);
  assert.equal(preview.status, 200);
  assert.ok(preview.body.token);
  assert.equal(preview.body.rows[0].memoMasked, "[계좌 가림]");
  assert.equal(calls.filter(c => /^(insert|update|delete)/i.test(c.sql)).length, 0);
  calls.length = 0;
  const confirmed = await send("confirm", { ...raw, token: preview.body.token });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body, { id: batchId });
  assert.equal(calls[0].sql, "begin"); assert.equal(calls[calls.length - 1].sql, "commit");
  const locks = calls.filter(c => c.sql.includes("pg_advisory_xact_lock"));
  assert.deepEqual(locks.map(c => c.params[0]), ["bank-request/" + raw.requestKey, "bank-account/주거래"]);
  assert.deepEqual(calls.filter(c => c.sql.startsWith("insert")).map(c => c.sql.split('"')[1]),
    ["erp_bank_imports", "erp_bank_transactions", "erp_activity", "erp_bank_operations"]);
  assert.doesNotMatch(JSON.stringify(calls.map(c => c.params)), /000000-00-000000|거래일,입금액/);
});

test("은행 가져오기 활동은 대표 조회 전용이고 직원은 활동 및 대표 검수 상세에 접근할 수 없다", async () => {
  const touched: string[] = [];
  const sets = (role: "owner" | "member") =>
    createErpRouter(
      fixtureStore({
        async getStaff() {
          return { ...member, role };
        },
        async activity(entity) {
          touched.push(entity);
          return [];
        },
      })
    );
  const activity = "/activity?entity=bank_import&id=" + member.id;
  assert.equal((await request(sets("member"), { path: activity, session: signedIn() })).status, 403);
  assert.equal((await request(sets("owner"), { path: activity, session: signedIn() })).status, 200);
  assert.deepEqual(touched, ["bank_import"]);
  for (const action of ["preview", "approve", "reject"]) {
    assert.equal(
      (
        await request(sets("member"), {
          path: "/bank/reviews/" + member.id + "/" + action,
          method: "POST",
          session: signedIn(),
        })
      ).status,
      403
    );
  }
});
test("은행 POST는 3.5 MiB를 넘기면 413이고 인접 경로에는 원래 본문 한도가 적용된다", async () => {
  const { installBodyParsers } = await import("../body-parsers");
  const app = express();
  installBodyParsers(app);
  app.use((_req, res) => res.status(204).end());
  app.use(workspaceError);
  async function send(path: string, method: string, length: number) {
    const socket = new Duplex({
      read() {},
      write(_data, _enc, done) {
        done();
      },
    }) as Socket;
    const req = new IncomingMessage(socket);
    req.method = method;
    req.url = path;
    const body = Buffer.from(JSON.stringify({ data: "x".repeat(length) }));
    req.headers = { "content-type": "application/json", "content-length": String(body.length) };
    req.complete = true;
    req.push(body);
    req.push(null);
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    const done = once(res, "finish");
    app(req, res);
    await done;
    socket.destroy();
    return res.statusCode;
  }
  const size = 3.5 * 1024 * 1024;
  assert.equal(await send("/api/erp/bank/imports/preview", "POST", size), 413);
  assert.equal(await send("/api/erp/bank/reviews", "POST", size), 413);
  assert.equal(await send("/api/erp/bank/imports/preview", "POST", size - 128), 204);
  assert.equal(await send("/api/erp/clients", "POST", size), 204);
  assert.equal(await send("/api/erp/bank/imports", "GET", size), 204);
});

test("대표 검수 확정 SQL은 제출자와 대표를 따로 기록하고 대기 사본 제거와 원장 삽입을 함께 커밋한다", async () => {
  const id = "00000000-0000-4000-8000-000000000098",
    batch = "00000000-0000-4000-8000-000000000099";
  const reviewer = { ...owner, id: "00000000-0000-4000-8000-000000000097" };
  const { bankInput } = await import("../../shared/erp-bank");
  const { parseBankFile, parserVersion } = await import("./bank-parser");
  const { issues, ...snapshot } = await parseBankFile(
    bankInput.parse({ alias: "주거래", kind: "paste", requestKey: id, content: "거래일,거래금액\n2099-04-08,-173" })
  );
  assert.deepEqual(issues, []);
  const review: typeof erpBankReviews.$inferSelect = {
    id,
    accountAlias: "주거래",
    sourceKind: "paste",
    parserVersion,
    status: "pending",
    sourceSha256: snapshot.hash,
    inputDigest: snapshot.hash,
    submittedBy: member.id,
    submittedAt: "2099-04-08T10:00:00Z",
    snapshot,
    decidedAt: null,
    decidedBy: null,
    decisionDigest: null,
    importId: null,
  };
  const { db, calls } = recordingStore((sql) => {
    if (sql.includes('from "erp_staff"') && sql.endsWith("for share")) return [["owner"]];
    if (sql.includes('from "erp_bank_reviews"')) {
      if (sql.startsWith('select "account_alias"')) return [[review.accountAlias]];
      if (sql.includes("inner join")) return [];
      return [Object.keys(getTableColumns(erpBankReviews)).map((k) => review[k as keyof typeof review])];
    }
    if (sql.startsWith('insert into "erp_bank_imports"')) return [[batch]];
    if (sql.startsWith('update "erp_bank_reviews"')) return [[id]];
    return [];
  });
  const bank = new BankStore(db, () => "test-only");
  const p = await bank.imports.reviewPreview(reviewer, id, {}, "s");
  assert.ok(p.token);
  calls.length = 0;
  assert.deepEqual(await bank.imports.approveReview(reviewer, id, {}, "s", p.token), { id: batch });
  assert.equal(calls[0].sql, "begin");
  assert.equal(calls.at(-1)?.sql, "commit");
  const write = calls.find((c) => c.sql.startsWith('insert into "erp_bank_imports"'))!;
  assert.ok(write.params.includes(member.id) && write.params.includes(reviewer.id));
  const finish = calls.find((c) => c.sql.startsWith('update "erp_bank_reviews"'))!;
  assert.match(finish.sql, /"snapshot" = \$/);
  assert.ok(finish.params.includes(null));
  assert.ok(finish.params.includes("approved") && finish.params.includes("pending") && finish.params.includes(batch));
  assert.ok(calls.find((c) => c.sql.startsWith('insert into "erp_bank_transactions"')));
  calls.length = 0;
  await bank.reviews(member, 1);
  assert.match(calls[0].sql, /"submitted_by" = \$/);
  assert.ok(calls[0].params.includes(member.id));
  assert.doesNotMatch(calls[0].sql, /snapshot|source_sha256|input_digest/);
});

test("발행 완료 공급월 미수는 웹·오늘·봇에서 일치하고 봇에는 청구 상세를 보내지 않는다",async()=>{
  const f=fixtureDatabase(),m=new Date(Date.now()+9*3600000).toISOString().slice(0,7),billId=member.id,clientId=member.id;
  f.rows(erpPaymentSettings).push({id:1,startOn:m+"-01",autoEnabled:false,partnerPhrases:[],version:1});
  f.rows(erpBills).push({id:billId,clientId,status:"issued",totalAmount:12500,supplyMonth:m+"-01",writtenOn:m+"-01",paymentVersion:1,contentVersion:1,title:"비공개 청구 제목"});
  f.rows(erpClients).push({id:clientId,name:"시험거래처"});
  f.rows(erpBillBankMatches).push({id:member.id,bankId:member.id,billId,allocatedAmount:7000,feeWon:500,method:"manual",releasedAt:null});
  const router=createErpRouter(fixtureStore({payments:new PaymentService(f.db),linkedStaff:async()=>member}),{ERP_BOT_TOKEN:"fixture",ERP_SLACK_TEAM_ID:"TABC"});
  for(const path of ["/receivables?month="+m,"/finance/today","/receivables/clients/"+clientId,"/bot/receivables?month="+m]){
    const r=await request(router,{path,session:signedIn(),header:"Bearer fixture",slackUser:"U12345678",team:"TABC"});
    assert.equal(r.status,200);assert.equal(r.body.total,5000,path);assert.equal(r.body.included,1);
    if(path.startsWith("/bot")){assert.equal(r.body.bills,undefined);assert.equal(r.body.clients[0].total,5000);assert.ok(!JSON.stringify(r.body).includes("비공개 청구 제목"));}
  }
});
test("봇 입금 조회는 Bearer와 연결된 직원을 검사하고 출금·잔액과 은행 적요를 제한한다",async()=>{
  let role:"member"|"owner"="member";
  const {store,calls}=recordingStore(sql=>sql.includes("count(*)")?[[1,1300]]:sql.includes('from "erp_bank_transactions"')?
    [[member.id,"2099-04-01","09:00:00","in",1300,"가상입금",1,"확인 필요",false,1300,...(sql.includes("balance_after")?[4000]:[])]]:[]);
  const router=createErpRouter(fixtureStore({payments:store.payments,linkedStaff:async()=>({...member,role})}),{ERP_BOT_TOKEN:"fixture",ERP_SLACK_TEAM_ID:"TABC"});
  const get=(suffix="",header="Bearer fixture",slackUser="U12345678")=>request(router,{path:"/bot/deposits",method:"POST",body:Object.fromEntries(new URLSearchParams(suffix)),team:"TABC",header,slackUser});
  assert.equal((await get("","Bearer invalid")).status,401);assert.equal((await get("","Bearer fixture","")).status,403);
  assert.equal((await get("?direction=out")).status,403);assert.equal((await get("?includeBalance=true")).status,403);
  const memberReply=await get();assert.equal(memberReply.status,200);assert.equal(memberReply.body.total,1300);
  assert.equal(memberReply.body.items[0].balanceAfter,undefined);assert.equal(memberReply.body.items[0].memoMasked,undefined);
  assert.ok(calls.filter(c=>c.sql.includes('from "erp_bank_transactions"')).every(c=>c.params.includes("in")&&!c.sql.includes("balance_after")));
  role="owner";assert.equal((await get("?includeBalance=true")).body.items[0].balanceAfter,4000);
  assert.equal((await request(router,{path:"/bank/transactions/"+member.id+"/classify",session:signedIn(),method:"POST"})).status,403);
});

test("슬랙 은행 미리보기·확정·입금자 별칭 경로는 봇 토큰과 활성 직원 연결을 먼저 검사한다", async () => {
  const router = createErpRouter(fixtureStore({ linkedStaff: async () => undefined }), {
    ERP_BOT_TOKEN: "fixture", ERP_SLACK_TEAM_ID: "TABC",
  });
  for (
    const path of [
      "/bot/bank/imports/preview",
      "/bot/bank/imports/confirm",
      "/bot/deposits/" + member.id + "/payers",
    ]
  ) {
    const method = path.endsWith("payers") ? "GET" : "POST";
    for (const [header, status] of [["Bearer other", 401], ["Bearer fixture", 403]] as const) {
      const res = await request(router, {
        path,
        method,
        header, team: "TABC",
        slackUser: "U12345678",
        body: { slackUserId: "U12345678" },
      });
      assert.equal(res.status, status);
    }
  }
});
test("은행 봇 API의 팀·채널을 제한하고 올린 사람의 직원 ID로 미리보기를 만든다", async () => {
  const accepted: any[] = [];
  const store = fixtureStore({
    linkedStaff: async () => member,
    bank: {
      imports: {
        slackPreview: async (...args: unknown[]) => {
          accepted.push(args);
          return {};
        },
      },
    } as never,
  });
  const router = createErpRouter(store, { ERP_BOT_TOKEN: "fixture", ERP_SLACK_TEAM_ID: "TABC" });
  const preview = (channel: string, team: string) =>
    request(router, {
      path: "/bot/bank/imports/preview",
      method: "POST",
      team:"TABC",header: "Bearer fixture",
      body: {
        slackUserId: "U12345678",
        requestKey: member.id,
        source: { team, channel, kind: "csv", fileId: "FABC", sha256: "0".repeat(64) },
        content: "QQ==",
      },
    });
  assert.equal((await preview("C0CN3JYEUHX", "TOTHER")).status, 403);
  assert.equal((await preview("COTHER", "TABC")).status, 400);
  assert.equal(accepted.length, 0);
  assert.equal((await preview("C0CN3JYEUHX", "TABC")).status, 200);
  assert.deepEqual([accepted[0][0].id, accepted[0][2]], [member.id, "slack/TABC/U12345678"]);
});

test("재무 봇 조회·캡처 확인·입금 청구는 누락·외부 팀을 거절하고 일반 1B 경로는 유지한다",async()=>{
  const user="U12345678",id=member.id,draft={title:"가상 청구",clientId:id,requestKey:id,supplyMonth:"2099-01-01",taxType:"TAXABLE",itemName:"가상",supplyAmount:100};
  const store=fixtureStore({linkedStaff:async()=>member,billing:{draftPreview:async()=>({})} as never});
  const routes=[
    ["POST","/bot/deposits",{}],["GET","/bot/deposits/"+id+"/payers",{}],["GET","/bot/receivables",{}],
    ["POST","/bot/bank/imports/confirm",{slackUserId:user,ticket:"fixture"}],
    ["POST","/bot/bills/draft-preview",{...draft,deposit:{bankId:id,bankVersion:1,amount:110},slackUserId:user}],
    ["POST","/bot/bills/create-and-request",{...draft,deposit:{bankId:id,bankVersion:1,amount:110},slackUserId:user,expectedStaffId:id,fingerprint:"a".repeat(64),duplicateIds:[]}],
  ] as const;
  for(const configured of [true,false]){
    const app=createErpRouter(store,{ERP_BOT_TOKEN:"fixture",ERP_SLACK_TEAM_ID:configured?"TABC":undefined});
    for(const [method,path,body] of routes) for(const team of [undefined,"TOTHER"]){
      const result=await request(app,{method,path,body,team,slackUser:user,header:"Bearer fixture"});
      assert.equal(result.status,configured?403:503,path);
    }
    assert.equal((await request(app,{method:"POST",path:"/bot/bills/draft-preview",header:"Bearer fixture",body:{...draft,slackUserId:user}})).status,200);
  }
});

test("검수 접수 봇 응답은 대기 상태일 때만 연결된 대표를 찾아 송달 대상으로 반환한다", async () => {
  const user = "U12345678";
  let pending = true, lookups = 0;
  const store = fixtureStore({ linkedStaff: async () => member, bank: {
    imports: { slackConfirm: async () => ({ id: member.id, status: pending ? "pending" : "approved" }) },
    reviewOwner: async () => { lookups++; return "U87654321"; },
  } as never });
  const router = createErpRouter(store, { ERP_BOT_TOKEN: "fixture", ERP_SLACK_TEAM_ID: "TABC" });
  const submit = () => request(router, { method: "POST", path: "/bot/bank/imports/confirm", team: "TABC",
    header: "Bearer fixture", body: { slackUserId: user, ticket: "검수확인표" } });
  const accepted = await submit();
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.reviewOwner, "U87654321");
  pending = false;
  assert.equal((await submit()).body.reviewOwner, undefined);
  assert.equal(lookups, 1);
});
test("페이플 운영·테스트 잔액·조회·꺼내기·설정은 직원 403이고 송신 API는 봇 토큰이 필요하다",async()=>{
  const router=createErpRouter(fixtureStore({payple:new DrizzleErpStore(fixtureDatabase().db).payple}),{ERP_BOT_TOKEN:"fixture"});
  const session={erpStaffId:member.id,erpAt:Date.now()};
  for(const [path,method] of [
    ["/payple/balance?environment=test","GET"],["/payple/balance/"+member.id+"/confirm","POST"],["/payple/refresh","POST"],["/payple/withdrawals","POST"],
    ["/payple/withdrawals","GET"],["/payple/withdrawals/"+member.id+"/start","POST"],["/payple/settings","PATCH"],
  ]) assert.equal((await request(router,{path,method,session})).status,403,path);
  for(const path of ["/bot/payple/claim","/bot/payple/snapshots"]) {
    assert.equal((await request(router,{path,method:"POST"})).status,401);
    assert.equal((await request(router,{path,method:"POST",header:"Bearer fixture",body:{merchant:"unknown",environment:"live"}})).status,400);
  }
});

test("구독·고정비 목록·채널 월 비용·첫 화면 카드·쓰기·환율은 직원 403이고 대표는 금액 없는 오류로 검증된다",async()=>{
  const calls:string[]=[];
  const costs=new Proxy({},{get:(_t,name)=>async()=>{calls.push(String(name));return {};}});
  const asMember=createErpRouter(fixtureStore({costs} as Partial<ErpStore>));
  const session={erpStaffId:member.id,erpAt:Date.now()};
  const routes=[["/costs","GET"],["/costs/by-channel","GET"],["/costs/upcoming","GET"],["/costs","POST"],["/costs/rate","PUT"],
    ["/costs/"+member.id,"PATCH"],["/costs/"+member.id+"/archive","POST"],["/costs/"+member.id+"/restore","POST"]];
  for(const [path,method] of routes) {
    const res=await request(asMember,{path,method,session});
    assert.equal(res.status,403,path);
    assert.equal(res.body.message,"대표만 이용할 수 있습니다.");
  }
  assert.deepEqual(calls,[]);
  const db=fixtureDatabase();
  db.rows(erpStaff).push({...owner,active:true});
  const asOwner=createErpRouter({async getStaff(){return owner;},costs:new DrizzleErpStore(db.db).costs} as unknown as ErpStore);
  const bad=await request(asOwner,{path:"/costs",method:"POST",session,body:{requestKey:member.id,name:"Vercel",category:"hosting",cycle:"monthly",
    currency:"USD",amount:20,anchorOn:"2026-01-01",autoRenew:true,paymentAlias:"4111 1111 1111 1111",channelIds:[]}});
  assert.equal(bad.status,400);
  assert.ok(bad.body.fields.paymentAlias);
  assert.doesNotMatch(JSON.stringify(bad.body),/4111/);
  assert.equal((await request(asOwner,{path:"/costs/not-a-uuid",method:"PATCH",session})).status,400);
});

test("내 비밀번호 변경과 대표 초기화는 직원 변경·MCP 폐기를 같이 커밋하고 폐기 실패 시 롤백한다", async () => {
  const admin = { ...owner, id: "00000000-0000-4000-8000-000000000333" };
  for (const reset of [false, true]) {
    for (const failure of [false, true]) {
      const full: Record<string, unknown> = { ...member, passwordHash: "fixture", active: true };
      const { store, calls } = recordingStore(sql => {
        if (sql.startsWith("UPDATE erp_mcp_connections")) {
          if (failure) throw Error("revoke");
          return [];
        }
        if (sql.startsWith("select") && sql.includes('from "erp_staff"') && sql.endsWith("for update")) {
          if (reset) return [[admin.id, admin.name, admin.role, admin.login, true, null, null]];
          return [Object.keys(getTableColumns(erpStaff)).map(key => full[key] ?? null)];
        }
        if (sql.includes('update "erp_staff"') && sql.includes("returning")) {
          return [[member.id, member.name, member.role, member.login, true, null, null]];
        }
        return [];
      }, async () => true);
      const run = () => reset ? store.resetPassword(member.id, "changed", admin.id)
        : store.changePassword(member.id, "fixture", "changed", "session");
      if (failure) await assert.rejects(run(), /revoke/);
      else await run();
      const update = calls.findIndex(c => c.sql.startsWith('update "erp_staff"'));
      const revoke = calls.findIndex(c => c.sql.startsWith("UPDATE erp_mcp_connections"));
      assert.ok(update >= 0 && revoke > update);
      assert.deepEqual(calls[revoke].params, [member.id]);
      assert.equal(calls.at(-1)?.sql, failure ? "rollback" : "commit");
    }
  }
});

test("영업 CSV·기회는 직원 세션, 봇은 등록 팀과 연결 직원이 필요하며 다른 직원의 제안을 저장하지 않는다",async()=>{
  let calls=0;
  const crm={toolRows:async(tool:string,q:string,offset:number,limit:number)=>{
    assert.deepEqual([tool,q,offset,limit],["find_opportunities","정원",20,20]);calls++;return {items:[],hasMore:false};
  },create:async()=>{throw Error("차단된 저장");}} as unknown as ErpStore["crm"];
  const router=createErpRouter(fixtureStore({crm,linkedStaff:async user=>user==="U12345678"?member:undefined}),{ERP_BOT_TOKEN:"fixture",ERP_SLACK_TEAM_ID:"T1"});
  for(const path of ["/opportunities","/tasks","/opportunities/export","/tasks/export"]){
    assert.equal((await request(router,{path})).status,401);
  }
  const read={path:"/bot/crm/find_opportunities?q=정원&page=2",header:"Bearer fixture",team:"T1",slackUser:"U12345678"};
  assert.equal((await request(router,{...read,header:undefined})).status,401);
  assert.equal((await request(router,{...read,team:"T2"})).status,403);
  assert.equal((await request(router,{...read,slackUser:"U87654321"})).status,403);
  assert.deepEqual((await request(router,read)).body,{items:[],hasMore:false});assert.equal(calls,1);
  const wrong=await request(router,{path:"/bot/crm/create_opportunity",method:"POST",header:read.header,team:"T1",body:{slackUserId:read.slackUser,title:"정원",requestKey:member.id,expectedStaffId:"00000000-0000-4000-8000-000000000099"}});
  assert.equal(wrong.status,409);
});

test("견적 PDF 미리보기와 다운로드는 활성 직원에게 동일한 바이트와 SHA-256을 준다",async()=>{
 const payload=Buffer.from("%PDF-1.3 견적"),hash="a".repeat(64),calls:unknown[][]=[];
 const quotes={document:async(...args:unknown[])=>{calls.push(args);return {pdf:payload,hash,quoteNo:"Q-2026-000001"};}} as unknown as ErpStore["quotes"];
 const router=createErpRouter(fixtureStore({quotes})),path="/quotes/"+member.id+"/revisions/1/pdf?version=3";
 assert.equal((await request(router,{path})).status,401);assert.equal(calls.length,0);
 for(const mode of ["inline","attachment"]){
   const result=await request(router,{path:path+(mode==="inline"?"":"&download=1"),session:signedIn()});
   assert.equal(result.status,200);assert.equal(result.headers["Cache-Control"],"no-store");
   assert.equal(result.headers["Content-Type"],"application/pdf");assert.equal(result.headers["X-Quote-SHA256"],hash);
   assert.equal(result.headers["Content-Disposition"],mode+'; filename="Q-2026-000001-v1.pdf"');assert.deepEqual(result.body,payload);
 }
 assert.deepEqual(calls,[[member.id,1,3,member.id],[member.id,1,3,member.id]]);
 assert.equal((await request(router,{method:"POST",path:"/quotes/"+member.id+"/send",session:signedIn()})).status,404);
});

test("직인 설정은 대표에게 실제 PNG 검사 결과를 주고 일반 직원에게는 비활성이다", async (t) => {
  const previous = process.env.ERP_QUOTE_SEAL_PNG_BASE64;
  t.after(() => {
    if (previous === undefined) delete process.env.ERP_QUOTE_SEAL_PNG_BASE64;
    else process.env.ERP_QUOTE_SEAL_PNG_BASE64 = previous;
  });
  const get = (staff: ErpStaff) => request(createErpRouter(fixtureStore({ getStaff: async () => staff })), {
    path: "/quotes/settings", session: signedIn(),
  });
  process.env.ERP_QUOTE_SEAL_PNG_BASE64 = "not-a-png";
  assert.deepEqual((await get(member)).body, { hasSeal: false });
  const result = await get(owner);
  assert.equal(result.status, 200);
  assert.equal(result.body.hasSeal, false);
  assert.match(result.body.sealError, /Base64.*줄바꿈 없이/);
  delete process.env.ERP_QUOTE_SEAL_PNG_BASE64;
  assert.deepEqual((await get(owner)).body, { hasSeal: false });
});
