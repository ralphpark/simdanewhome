import { renderReportPdf } from "./visit-report-pdf";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import express from "express";
import {
  decryptRefresh,
  digest,
  driveConfig,
  DriveFault,
  DriveGoogle,
  encryptRefresh,
  fileLink,
  folderMime,
} from "./drive-google";
import { DriveService } from "./drive";
import { driveCallback, driveRoutes } from "./drive-routes";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import {
  visitDriveCopies, visitReports, erpVisits, driveConnections,
  driveCopies,
  driveDestinations,
  driveLinks,
  driveStates,
  erpClients,
  erpOpportunities,
  erpQuoteFiles,
  erpQuoteRevisions,
  erpQuotes,
  erpSites,
  erpStaff,
  signContracts,
} from "../../shared/erp-schema";
import { AsyncLocalStorage } from "node:async_hooks";
import { pickerFrameHeaders } from "./drive-routes";
import { registerTaxInvoiceRoutes } from "./routes";
import { apiLogger } from "../api-logging";
import { createErpRouter } from "./workspace-routes";
import type { ErpStore } from "./store";

const oldKey = randomBytes(32).toString("base64"), newKey = randomBytes(32).toString("base64");
const env = {
  GOOGLE_OAUTH_CLIENT_ID: "simda-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "secret-only",
  GOOGLE_PICKER_API_KEY: "picker-public",
  GOOGLE_CLOUD_PROJECT_NUMBER: "1234",
  ERP_DRIVE_TOKEN_KEYS: "1:" + oldKey,
};
const token = (sub?: string) =>
  [
    "test",
    Buffer.from(
      JSON.stringify({
        sub,
        email: "person@example.invalid",
        aud: env.GOOGLE_OAUTH_CLIENT_ID,
        iss: "https://accounts.google.com",
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    ).toString("base64url"),
    "test",
  ].join(".");
type Remote = {
  id: string;
  name: string;
  mimeType: string;
  trashed: boolean;
  parents?: string[];
  sha256Checksum?: string;
  appProperties?: Record<string, string>;
  webViewLink?: string;
  capabilities?: { canAddChildren: boolean };
};
function setup() {
  let time = Date.now(), locked = true, key = env.ERP_DRIVE_TOKEN_KEYS, enabled = true;
  const f = fixtureDatabase();
  const inTx = new AsyncLocalStorage<boolean>();
  const transaction: typeof f.db.transaction = (fn, options) =>
    f.db.transaction((tx) => inTx.run(true, () => fn(tx)), options);
  const db = { ...f.db, transaction };
  let busy = false;
  let intercept:
    | ((url: URL, method: string, body: string) => Promise<Response | undefined> | Response | undefined)
    | undefined;
  const staff = { id: randomUUID(), role: "owner" as const },
    member = { id: randomUUID(), role: "member" as const };
  f.rows(erpStaff).push({ ...staff, active: true }, { ...member, active: true });
  let sub: string | undefined = "one",
    refresh = true,
    issued = 0,
    revokeFails = false,
    invalid = false,
    checksum = true,
    uploadError = 0,
    loseResponse = false;
  const calls: { url: URL; method: string; body: string; auth: string | null }[] = [],
    remote = new Map<string, Remote>(),
    bytes = new Map<string, Buffer>(),
    belongs = new Map<string, string>();
  const allocated: string[] = [];
  const fetcher: typeof fetch = async (raw, init = {}) => {
    const url = new URL(String(raw)),
      method = init.method ?? "GET",
      auth = new Headers(init.headers).get("Authorization");
    const body = init.body instanceof Uint8Array ? Buffer.from(init.body).toString() : String(init.body ?? "");
    assert.ok(!inTx.getStore(), "Google 호출 동안 DB 트랜잭션이 열려 있습니다.");
    calls.push({ url, method, body, auth });
    const mocked = await intercept?.(url, method, body);
    if (mocked) return mocked;
    assert.ok(["oauth2.googleapis.com", "www.googleapis.com"].includes(url.host));
    assert.equal(init.redirect, "error");
    assert.ok(init.signal);
    const json = (v: unknown, status = 200) => Response.json(v, { status });
    if (url.pathname === "/token") {
      const grant = new URLSearchParams(body);
      assert.equal(grant.get("client_secret"), env.GOOGLE_OAUTH_CLIENT_SECRET);
      if (grant.get("grant_type") === "authorization_code") {
        return json({
          id_token: token(sub),
          access_token: "access-" + sub,
          ...(refresh ? { refresh_token: "refresh-" + sub } : {}),
        });
      }
      assert.equal(grant.get("grant_type"), "refresh_token");
      if (invalid) {
        return json({ error: "invalid_grant", error_description: "refresh-secret-never-expose" }, 400);
      }
      return json({ access_token: "access-" + grant.get("refresh_token")!.replace(/^refresh-/, "") });
    }
    if (url.pathname === "/revoke") {
      return revokeFails ? json({ error: "sensitive-revoke-error" }, 500) : json({});
    }
    const user = auth?.replace("Bearer access-", "");
    assert.ok(user);
    if (url.pathname.endsWith("/generateIds")) return json({ ids: ["drive-" + ++issued] });
    if (url.pathname === "/drive/v3/files" && method === "POST") {
      const data = JSON.parse(body);
      remote.set(data.id, { ...data, trashed: false, capabilities: { canAddChildren: true } });
      belongs.set(data.id, user);
      return json({ id: data.id });
    }
    if (url.pathname.startsWith("/upload/")) {
      assert.equal(method, "POST");
      const m = JSON.parse(body.split("\r\n\r\n")[1].split("\r\n")[0]);
      assert.ok([...f.rows(driveCopies),...f.rows(visitDriveCopies)].some((r) => r.fileId === m.id), "업로드 전에 Google 파일 ID 커밋");
      assert.equal(url.searchParams.get("supportsAllDrives"), "true");
      assert.match(url.searchParams.get("fields")!, /sha256Checksum/);
      allocated.push(m.id);
      if (uploadError) return json({ error: "access-secret-never-expose" }, uploadError);
      assert.ok(!remote.has(m.id), "기존 파일 변경 금지");
      assert.ok(init.body instanceof Uint8Array);
      const multipart = Buffer.from(init.body), header = Buffer.from("Content-Type: application/pdf\r\n\r\n");
      const pdf = multipart.subarray(multipart.indexOf(header) + header.length, multipart.lastIndexOf(Buffer.from("\r\n--")));
      const item = { ...m, trashed: false, ...(checksum ? { sha256Checksum: digest(pdf) } : {}) };
      remote.set(m.id, item);
      belongs.set(m.id, user);
      bytes.set(m.id, pdf);
      if (loseResponse) {
        loseResponse = false;
        throw Error("lost access-secret-never-expose");
      }
      return json(item);
    }
    assert.equal(method, "GET");
    const id = url.pathname.split("/").pop()!, m = remote.get(id);
    if (!m || belongs.get(id) !== user) return json({ error: "secret-provider-message" }, 404);
    if (url.searchParams.get("alt") === "media") return new Response(new Uint8Array(bytes.get(id)!));
    return json(m);
  };
  const service = new DriveService(
    db,
    () => enabled ? driveConfig({ ...env, ERP_DRIVE_TOKEN_KEYS: key }) : null,
    new DriveGoogle(fetcher),
    () => new Date(time),
    async (db, run) => {
      if (!locked || busy) return;
      busy = true;
      try {
        await run(db);
      } finally {
        busy = false;
      }
    },
  );
  async function start(who: { id: string; role: "owner" | "member" } = staff, id?: string) {
    const result = new URL((await service.begin(who, who.id + "-session", id)).url);
    return { url: result, state: result.searchParams.get("state")! };
  }
  async function connect(account = "one", who: { id: string; role: "owner" | "member" } = staff, old?: string) {
    sub = account;
    const a = await start(who, old);
    return (await service.callback(who, who.id + "-session", a.state, "code-secret")).id;
  }
  function quote() {
    const client = randomUUID(),
      site = randomUUID(),
      op = randomUUID(),
      quote = randomUUID(),
      rev = randomUUID(),
      contract = randomUUID(),
      request = randomUUID();
    f.rows(erpClients).push({ id: client });
    f.rows(erpSites).push({ id: site, clientId: client });
    f.rows(erpOpportunities).push({ id: op, assignedTo: member.id });
    f.rows(erpQuotes).push({ id: quote, opportunityId: op, quoteNo: "Q-2026-000005", latest: 1 });
    f.rows(erpQuoteRevisions).push({ id: rev, quoteId: quote, revision: 1, terms: { useSeal: false } });
    const file = (kind: "original" | "signed") => {
      f.rows(erpQuoteRevisions).find((r) => r.id === rev)!.frozenAt = new Date(time).toISOString();
      if (kind === "signed") {
        f.rows(signContracts).push({
          id: contract,
          requestId: request,
          revisionId: rev,
          assignedTo: member.id,
        });
      }
      const id = randomUUID(), pdf = Buffer.from("%PDF-1.7 ERP " + kind);
      f.rows(erpQuoteFiles).push({
        id,
        revisionId: rev,
        kind,
        pdf,
        sha256Sum: Buffer.from(digest(pdf), "hex"),
      });
      return id;
    };
    return { client, site, op, quote, rev, contract, request, file };
  }
  return {
    ...f,
    intercept: (fn?: typeof intercept) => {
      intercept = fn;
    },
    service,
    staff,
    member,
    calls,
    remote,
    belongs,
    bytes,
    allocated,
    start,
    connect,
    quote,
    setSub: (v?: string) => sub = v,
    refresh: (v: boolean) => refresh = v,
    key: (v: string) => key = v,
    invalid: (v: boolean) => invalid = v,
    revokeFails: () => revokeFails = true,
    lose: () => loseResponse = true,
    checksum: (v: boolean) => checksum = v,
    error: (n: number) => uploadError = n,
    tick: (n = 600001) => time += n,
    enabled: (v: boolean) => enabled = v,
    lock: (v: boolean) => locked = v,
  };
}
test("꺼짐은 다섯 설정을 모두 요구하고 기존 표·Google·크론을 건드리지 않는다", async () => {
  for (const k of Object.keys(env)) assert.equal(driveConfig({ ...env, [k]: "" }), null);
  assert.equal(driveConfig({ ...env, ERP_DRIVE_TOKEN_KEYS: "1:abc" }), null);
  assert.equal(driveConfig({ ...env, ERP_DRIVE_TOKEN_KEYS: "1:" + oldKey + ",1:" + newKey }), null);
  const never = new Proxy({}, {
    get() {
      throw Error("드라이브 DB 접근");
    },
  });
  const off = new DriveService(never as never, () => null);
  assert.equal((await off.settings({ id: "none", role: "member" })).enabled, false);
  await off.maintain();
  await off.enqueueSigned(randomUUID());
  await off.afterFreeze({ id: "none", role: "member" }, randomUUID());
  const missingDb = {
    select() {
      throw Object.assign(Error("missing"), { code: "42P01" });
    },
  };
  assert.equal(
    (await new DriveService(missingDb as never, () => driveConfig(env)).settings({ id: "none", role: "owner" }))
      .enabled,
    false,
  );
});
test("OAuth 일회용 state·직원·세션·만료·PKCE와 정확한 콜백", async () => {
  const s = setup(), a = await s.start();
  assert.equal(a.url.origin, "https://accounts.google.com");
  assert.equal(a.url.searchParams.get("scope"), "openid email https://www.googleapis.com/auth/drive.file");
  for (
    const [k, v] of Object.entries({
      redirect_uri: "https://simda.kr/api/erp/drive/callback",
      access_type: "offline",
      prompt: "select_account consent",
      include_granted_scopes: "true",
      code_challenge_method: "S256",
    })
  ) assert.equal(a.url.searchParams.get(k), v);
  assert.equal(
    driveConfig({ ...env, NODE_ENV: "development" })!.callback,
    "http://localhost:5000/api/erp/drive/callback",
  );
  assert.ok(!JSON.stringify(s.rows(driveStates)).includes(a.state));
  await assert.rejects(s.service.callback(s.member, s.staff.id + "-session", a.state, "code"), { status: 403 });
  await assert.rejects(s.service.callback(s.staff, "other-session", a.state, "code"), { status: 403 });
  const ok = await Promise.allSettled(
    [1, 2].map(() => s.service.callback(s.staff, s.staff.id + "-session", a.state, "code-secret")),
  );
  assert.equal(ok.filter((r) => r.status === "fulfilled").length, 1);
  const exchanges = s.calls.filter((c) => c.body.includes("authorization_code"));
  assert.equal(exchanges.length, 1);
  const grant = new URLSearchParams(exchanges[0].body);
  assert.equal(
    createHash("sha256").update(grant.get("code_verifier")!).digest("base64url"),
    a.url.searchParams.get("code_challenge"),
  );
  const late = await s.start();
  s.tick();
  await assert.rejects(s.service.callback(s.staff, s.staff.id + "-session", late.state, "code"), {
    status: 403,
  });
  const wrong = await s.start();
  s.setSub();
  await assert.rejects(s.service.callback(s.staff, s.staff.id + "-session", wrong.state, "code"), /다시 연결/);
  assert.equal(s.rows(driveConnections).length, 1);
});
test("AAD·키 버전·96비트 IV·태그 및 키 교체 후 새 키 재저장", async () => {
  const cfg = driveConfig(env)!, id = { id: randomUUID(), staffId: randomUUID(), account: "google-1" };
  const a = encryptRefresh(cfg, id, "sensitive"), b = encryptRefresh(cfg, id, "sensitive");
  assert.equal(a.iv.length, 12);
  assert.equal(a.tag.length, 16);
  assert.notDeepEqual(a.iv, b.iv);
  for (
    const changed of [{ id: randomUUID() }, { staffId: randomUUID() }, { account: "other" }, {
      tag: Buffer.alloc(16),
    }]
  ) {
    assert.throws(() => decryptRefresh(cfg, { ...id, ...a, ...changed }), /다시 연결/);
  }
  const s = setup(), conn = await s.connect();
  s.key("2:" + newKey + ",1:" + oldKey);
  assert.equal((await s.service.picker(s.staff, conn)).accessToken, "access-one");
  assert.equal(s.rows(driveConnections)[0].keyVersion, 2);
  s.key("2:" + newKey);
  assert.equal((await s.service.picker(s.staff, conn)).appId, "1234");
  s.rows(driveConnections)[0].tag = Buffer.alloc(16);
  await assert.rejects(s.service.picker(s.staff, conn), /다시 연결/);
  assert.equal(s.rows(driveConnections)[0].state, "reconnect");
});
test("같은 sub 재연결·갱신 비밀 생략·철회와 타 직원 Picker 차단", async () => {
  const s = setup(), one = await s.connect(), two = await s.connect("two");
  assert.notEqual(one, two);
  s.refresh(false);
  assert.equal(await s.connect("one", s.staff, one), one);
  assert.equal(s.rows(driveConnections).length, 2);
  await assert.rejects(s.connect("two", s.staff, one), { status: 403 });
  await assert.rejects(s.connect("new"), /다시 연결/);
  const count = s.calls.length;
  await assert.rejects(s.service.picker(s.member, one), { status: 403 });
  assert.equal(s.calls.length, count);
  s.invalid(true);
  await assert.rejects(s.connect("one", s.staff, one), /다시 연결/);
  assert.equal(s.rows(driveConnections).find((r) => r.id === one)!.state, "reconnect");
  assert.equal(s.rows(driveConnections).find((r) => r.id === two)!.state, "active");
});
test("계정별 파일 다시 조회·공식 링크·대상 권한·개인 첨부·보관", async () => {
  const s = setup(),
    a = await s.connect(),
    b = await s.connect("two"),
    m = await s.connect("member", s.member),
    q = s.quote();
  q.file("signed");
  s.remote.set("selected", {
    id: "selected",
    name: "\u200b정원 도면",
    mimeType: "application/pdf",
    trashed: false,
    webViewLink: "https://drive.google.com/open?id=selected",
  });
  s.belongs.set("selected", "one");
  await assert.rejects(s.service.attach(s.staff, "client", q.client, b, "selected"), { status: 404 });
  await assert.rejects(s.service.attach(s.member, "client", q.client, a, "selected"), { status: 403 });
  await assert.rejects(s.service.attach(s.staff, "site", randomUUID(), a, "selected"), { status: 404 });
  s.rows(signContracts)[0].assignedTo = s.staff.id;
  await assert.rejects(s.service.attach(s.member, "contract", q.contract, m, "selected"), { status: 403 });
  await assert.rejects(s.service.edit(s.member, m, "공용", "team"), { status: 403 });
  for (
    const [entity, id] of [["client", q.client], ["site", q.site], ["opportunity", q.op], ["quote", q.quote], [
      "contract",
      q.contract,
    ]] as const
  ) {
    await s.service.attach(s.staff, entity, id, a, "selected");
  }
  assert.equal(s.rows(driveLinks).length, 5);
  assert.equal(s.rows(driveLinks)[0].name, "정원 도면");
  assert.equal((await s.service.attachments(s.member, "client", q.client)).length, 1);
  await s.service.edit(s.staff, a, "회사", "team");
  assert.equal((await s.service.attachments(s.member, "client", q.client)).length, 1);
  await assert.rejects(s.service.archiveLink(s.member, "client", q.client, s.rows(driveLinks)[0].id), {
    status: 403,
  });
  await s.service.archiveLink(s.staff, "client", q.client, s.rows(driveLinks)[0].id);
  assert.ok(s.rows(driveLinks)[0].archivedAt);
  const orig = s.remote.get("selected")!;
  for (
    const v of [
      { trashed: true },
      { webViewLink: "https://example.invalid/file" },
      { webViewLink: "https://drive.google.com.evil.invalid/" },
      { mimeType: folderMime },
      { mimeType: "application/vnd.google-apps.shortcut" },
    ]
  ) assert.throws(() => fileLink({ ...orig, ...v }));
  assert.ok(!s.calls.some((c) => c.url.pathname.includes("permissions")));
  const shown = JSON.stringify(await s.service.settings(s.staff));
  assert.doesNotMatch(shown, /person@|refresh-|access-|cipher|sessionHash/);
});
test("동결 원본과 완료본은 같은 해시의 지정 계정 사본 한 건씩, 체크섬 누락은 실제 바이트로 확인", async () => {
  const s = setup(), a = await s.connect(), q = s.quote();
  await s.service.edit(s.staff, a, "공용", "team");
  s.remote.set("shared-folder", {
    id: "shared-folder",
    name: "공유 정원",
    mimeType: folderMime,
    trashed: false,
    capabilities: { canAddChildren: true },
  });
  s.belongs.set("shared-folder", "one");
  await s.service.setFolder(s.staff, a, "shared-folder");
  await s.service.selectDestination(s.member, q.rev, a);
  q.file("original");
  s.lock(false);
  await s.service.maintain();
  assert.equal(s.rows(driveCopies).length, 0);
  s.lock(true);
  await s.service.afterFreeze(s.member, q.rev);
  s.checksum(false);
  q.file("signed");
  await s.service.enqueueSigned(q.request);
  await s.service.maintain();
  const rows = s.rows(driveCopies);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.state === "stored" && r.folder === "shared-folder"));
  assert.equal(s.allocated.length, 2);
  assert.ok(s.calls.some((c) => c.url.searchParams.get("alt") === "media"));
  assert.ok(!s.calls.some((c) => ["PATCH", "PUT", "DELETE"].includes(c.method)));
  await assert.rejects(s.service.selectDestination(s.member, q.rev, a), { status: 403 });
});
test("업로드 응답 유실 후 같은 ID 조회만으로 복구하고 다른 부모·내용·표식이면 확인 필요", async () => {
  for (const invalid of ["없음", "부모", "해시", "표식", "휴지통", "삭제"]) {
    const s = setup(), a = await s.connect(), q = s.quote();
    await s.service.selectDestination(s.staff, q.rev, a);
    q.file("original");
    s.lose();
    await s.service.maintain();
    const row = s.rows(driveCopies)[0], id = row.fileId;
    assert.equal(row.state, "uploading");
    assert.ok(s.remote.has(id));
    const m = s.remote.get(id)!;
    if (invalid === "부모") m.parents = ["other"];
    if (invalid === "해시") m.sha256Checksum = "00";
    if (invalid === "표식") m.appProperties = {};
    if (invalid === "휴지통") m.trashed = true;
    if (invalid === "삭제") s.remote.delete(id);
    await s.service.maintain();
    s.tick();
    await s.service.maintain();
    if (invalid === "삭제") {
      assert.equal(s.rows(driveCopies)[0].state, "pending");
      s.tick();
      await s.service.maintain();
      assert.equal(s.rows(driveCopies)[0].state, "stored");
      assert.deepEqual(s.allocated, [id, id]);
      continue;
    }
    assert.equal(s.rows(driveCopies)[0].state, invalid === "없음" ? "stored" : "review");
    assert.deepEqual(s.allocated, [id]);
  }
});
for (const status of [429, 503, 403]) {
  test(status + " Google 오류는 분류별 지연 또는 폴더 재선택으로 처리한다", async () => {
    const s = setup(), a = await s.connect(), q = s.quote();
    await s.service.selectDestination(s.staff, q.rev, a);
    q.file("original");
    s.error(status);
    await s.service.maintain();
    await s.service.maintain();
    const row = s.rows(driveCopies)[0];
    assert.deepEqual(s.allocated, [row.fileId]);
    s.error(0);
    s.tick();
    await s.service.maintain();
    if (status === 403) {
      assert.equal(s.rows(driveConnections)[0].state, "folder");
      assert.equal(s.rows(driveCopies)[0].state, "paused");
    } else {
      assert.deepEqual(s.allocated, [row.fileId, row.fileId]);
      assert.equal(s.rows(driveCopies)[0].state, "stored");
    }
  });
}
test("휴지통 폴더·직원 비활성·원본 변조와 해제 뒤 ERP PDF·첨부 이력 보존", async () => {
  for (const failure of ["폴더", "비활성", "변조", "폐기 실패", "폐기 성공"]) {
    const s = setup(), a = await s.connect(), q = s.quote();
    await s.service.selectDestination(s.staff, q.rev, a);
    q.file("original");
    const before = Buffer.from(s.rows(erpQuoteFiles)[0].pdf), root = s.rows(driveConnections)[0].folder;
    s.remote.set("attach", {
      id: "attach",
      mimeType: "text/plain",
      name: "첨부",
      trashed: false,
      webViewLink: "https://docs.google.com/document/d/attach/edit",
    });
    s.belongs.set("attach", "one");
    await s.service.attach(s.staff, "quote", q.quote, a, "attach");
    if (failure === "폴더") s.remote.get(root)!.trashed = true;
    if (failure === "비활성") s.rows(erpStaff)[0].active = false;
    if (failure === "변조") s.rows(erpQuoteFiles)[0].pdf = Buffer.from("changed");
    if (failure.startsWith("폐기")) {
      if (failure === "폐기 실패") s.revokeFails();
      const out = await s.service.disconnect(s.staff, a);
      assert.equal(out.result, failure === "폐기 실패" ? "unconfirmed" : "revoked");
      assert.ok(["cipher", "iv", "tag", "keyVersion"].every((k) => s.rows(driveConnections)[0][k] === null));
      assert.equal(s.rows(driveDestinations)[0].connectionId, null);
      await assert.rejects(s.service.picker(s.staff, a));
      assert.equal((await s.service.attachments(s.staff, "quote", q.quote)).length, 1);
    }
    await s.service.maintain();
    assert.equal(s.allocated.length, 0);
    if (failure === "비활성") assert.equal(s.rows(driveConnections)[0].state, "reconnect");
    if (failure === "폴더") assert.equal(s.rows(driveConnections)[0].state, "folder");
    if (failure === "변조") assert.equal(s.rows(driveCopies)[0].state, "review");
    else assert.deepEqual(Buffer.from(s.rows(erpQuoteFiles)[0].pdf), before);
  }
});
test("제한된 Google 응답·오류·로그, OAuth의 고정 복귀 주소와 Picker 소유자 no-store 응답", async () => {
  const big = new DriveGoogle(async () => new Response("x".repeat(65537)));
  await assert.rejects(
    big.metadata("access-secret", "file"),
    (e: DriveFault) => e.kind === "verify" && !e.message.includes("secret"),
  );
  const s = setup(), id = await s.connect(), a = await s.start(), logs: string[] = [];
  const app = express();
  app.use(express.json(), apiLogger((l) => logs.push(l)), (req, res, next) => {
    res.locals.erpStaff = (req.get("x-member") ? s.member : s.staff) as typeof res.locals.erpStaff;
    Object.assign(req, { sessionID: s.staff.id + "-session" });
    next();
  });
  app.get("/api/erp/drive/callback", driveCallback(s.service));
  app.use("/api/erp/drive", driveRoutes(s.service));
  const srv = app.listen(0, "127.0.0.1");
  try {
    await once(srv, "listening");
    const addr = srv.address();
    assert.ok(addr && typeof addr !== "string");
    const base = "http://127.0.0.1:" + addr.port + "/api/erp/drive";
    const cb = await fetch(base + "/callback?code=code-secret&state=" + a.state, { redirect: "manual" });
    assert.equal(cb.status, 303);
    assert.equal(cb.headers.get("location"), "/erp/settings/drive?result=connected");
    assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
    const rejected = await fetch(base + "/callback?code=code-secret&state=" + a.state, { redirect: "manual" });
    assert.equal(rejected.headers.get("location"), "/erp/settings/drive?result=failed");
    const picker = base + "/connections/" + id + "/picker";
    assert.equal((await fetch(picker, { method: "POST", headers: { "x-member": "1" } })).status, 403);
    const result = await fetch(picker, { method: "POST" });
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await result.json(), { accessToken: "access-one", key: "picker-public", appId: "1234" });
    s.invalid(true);
    const body = await (await fetch(picker, { method: "POST" })).text();
    assert.doesNotMatch(body, /secret|invalid_grant|access-one|refresh-one/);
    assert.deepEqual(logs, []);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const file of ["client/index.html", "public/sign-assets/sign.js", "server/erp/sign-public.ts"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /apis\.google\.com|erp-drive-picker\.js/);
  }
});

test("동의 범위가 넓거나 drive.file이 빠진 토큰은 Picker에 전달하지 않는다", async () => {
  const cfg = driveConfig(env)!;
  for (
    const scope of [
      "openid email",
      "openid https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive",
    ]
  ) {
    const google = new DriveGoogle(async () => Response.json({ scope, access_token: "sensitive" }));
    await assert.rejects(
      google.tokens(cfg, { grant_type: "refresh_token", refresh_token: "hidden" }),
      (e: DriveFault) => e.kind === "credential" && !e.message.includes("sensitive"),
    );
  }
});
test("미사용 계정 키 교체는 Google 호출 없이 끝나며 잘못된 태그는 계정별 재연결로 남는다", async () => {
  const s = setup();
  await s.connect();
  await s.connect("two");
  const count = s.calls.length;
  s.rows(driveConnections)[1].tag = Buffer.alloc(16);
  s.key("2:" + newKey + ",1:" + oldKey);
  await s.service.maintain();
  assert.equal(s.calls.length, count);
  assert.equal(s.rows(driveConnections)[0].keyVersion, 2);
  assert.equal(s.rows(driveConnections)[1].state, "reconnect");
});
test("Google 저장 뒤 로컬 커밋 실패는 같은 ID의 메타데이터와 해시로 복구한다", async () => {
  const s = setup(), id = await s.connect(), q = s.quote();
  await s.service.selectDestination(s.staff, q.rev, id);
  q.file("original");
  s.failCommitWhen((data) => data.erp_drive_copies.some((v) => v.state === "stored"));
  await s.service.maintain();
  const reserved = s.rows(driveCopies)[0].fileId;
  assert.ok(s.remote.has(reserved));
  assert.notEqual(s.rows(driveCopies)[0].state, "stored");
  await s.service.maintain();
  assert.equal(s.rows(driveCopies)[0].state, "stored");
  assert.deepEqual(s.allocated, [reserved]);
});
test("팀 연결 대표가 바뀌면 다른 직원은 보관 사본·별칭을 볼 수 없다", async () => {
  const s = setup(), id = await s.connect(), q = s.quote();
  await s.service.edit(s.staff, id, "우리 회사", "team");
  await s.service.selectDestination(s.member, q.rev, id);
  q.file("original");
  await s.service.maintain();
  assert.equal((await s.service.destination(s.member, q.rev)).copies.length, 1);
  s.rows(erpStaff)[0].role = "member";
  assert.deepEqual((await s.service.destination(s.member, q.rev)).copies, []);
  assert.deepEqual((await s.service.settings(s.member)).accounts, []);
  await assert.rejects(s.service.selectDestination(s.member, s.quote().rev, id), { status: 403 });
});

test("ERP 세션이 만료된 OAuth 콜백은 코드와 상태 없이 설정으로 복귀한다", async () => {
  const s = setup(), log: string[] = [];
  const app = express();
  app.use(apiLogger((line) => log.push(line)));
  app.use("/api/erp", createErpRouter({ drive: s.service } as ErpStore, {}));
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const response = await fetch(
      "http://127.0.0.1:" + addr.port + "/api/erp/drive/callback?state=private-state&code=private-code",
      { redirect: "manual" },
    );
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/erp/settings/drive?result=failed");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.doesNotMatch(await response.text(), /private-state|private-code/);
    assert.deepEqual(log, []);
    assert.equal(s.calls.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("잘못 고른 폴더가 기존 폴더·예약을 멈추지 않는다", async () => {
  const s = setup(), id = await s.connect(), q = s.quote(), root = s.rows(driveConnections)[0].folder;
  await s.service.selectDestination(s.staff, q.rev, id);
  q.file("original");
  s.remote.set("read-only", {
    id: "read-only",
    mimeType: folderMime,
    name: "읽기 전용",
    trashed: false,
    capabilities: { canAddChildren: false },
  });
  s.belongs.set("read-only", "one");
  for (const folder of ["absent", "read-only"]) {
    await assert.rejects(s.service.setFolder(s.staff, id, folder), /폴더를 다시 선택/);
    assert.equal(s.rows(driveConnections)[0].state, "active");
    assert.equal(s.rows(driveConnections)[0].folder, root);
  }
  await s.service.maintain();
  assert.equal(s.rows(driveCopies)[0].state, "stored");
});

for (const reason of ["rateLimitExceeded", "userRateLimitExceeded", "storageQuotaExceeded"]) {
  test("Google 403 " + reason + "은 계정과 폴더를 유지한다", async () => {
    const s = setup(), a = await s.connect(), q = s.quote();
    await s.service.selectDestination(s.staff, q.rev, a);
    q.file("original");
    s.intercept((url) =>
      url.pathname.startsWith("/upload/")
        ? Response.json({ error: { errors: [{ reason }], message: "provider-secret" } }, { status: 403 })
        : undefined
    );
    await s.service.maintain();
    const row = s.rows(driveCopies)[0], quota = reason === "storageQuotaExceeded";
    assert.equal(s.rows(driveConnections)[0].state, "active");
    assert.equal(row.state, quota ? "review" : "pending");
    assert.equal(row.errorClass, quota ? "quota" : "transient");
    assert.equal((await s.service.destination(s.staff, q.rev)).copies[0].quota, quota);
    assert.doesNotMatch(JSON.stringify(row), /provider-secret/);
    if (!quota) {
      s.intercept();
      s.tick();
      await s.service.maintain();
      assert.equal(s.rows(driveCopies)[0].state, "stored");
      assert.deepEqual(s.allocated, [row.fileId]);
    }
  });
}
test("파일 403은 파일 접근 안내이고 폴더 403은 폴더 안내다", async () => {
  const s = setup(), a = await s.connect(), q = s.quote();
  s.intercept((url) =>
    url.pathname.endsWith("/forbidden")
      ? Response.json({ error: { errors: [{ reason: "insufficientFilePermissions" }] } }, { status: 403 })
      : undefined
  );
  await assert.rejects(s.service.attach(s.staff, "client", q.client, a, "forbidden"), {
    status: 403,
    message: "이 파일에 접근할 수 없습니다.",
  });
  await assert.rejects(s.service.setFolder(s.staff, a, "forbidden"), /저장 폴더를 다시 선택/);
  assert.equal(s.rows(driveConnections)[0].state, "active");
});
test("토큰·ID 할당·메타데이터·폴더 조회의 접속 실패는 업로드 전 지연 재시도한다", async () => {
  for (const stage of ["token", "generateIds", "metadata", "folder"]) {
    const s = setup(), a = await s.connect(), q = s.quote(), root = s.rows(driveConnections)[0].root;
    await s.service.selectDestination(s.staff, q.rev, a);
    q.file("original");
    s.intercept((url, method) => {
      if (
        url.pathname.endsWith("/" + stage) ||
        stage === "metadata" && method === "GET" && /\/drive-\d+$/.test(url.pathname) &&
          !url.pathname.endsWith("/" + root) ||
        stage === "folder" && url.pathname.endsWith("/" + root)
      ) throw Error("모의 시간 초과");
    });
    await s.service.maintain();
    const job = s.rows(driveCopies)[0];
    assert.equal(job.state, "pending", stage);
    const count = s.calls.length;
    await s.service.maintain();
    assert.equal(s.calls.length, count);
    assert.equal(s.allocated.length, 0);
    s.intercept();
    s.tick();
    await s.service.maintain();
    assert.equal(s.rows(driveCopies)[0].state, "stored");
    if (job.fileId) assert.deepEqual(s.allocated, [job.fileId]);
  }
});
test("업로드 접수 불명·조회 404 반복은 같은 ID로 재시도하고 여섯 번 뒤 확인으로 보낸다", async () => {
  const s = setup(), a = await s.connect(), q = s.quote(), ids: string[] = [];
  await s.service.selectDestination(s.staff, q.rev, a);
  q.file("original");
  s.intercept((url, _method, body) => {
    if (url.pathname.startsWith("/upload/")) {
      ids.push(JSON.parse(body.split("\r\n\r\n")[1].split("\r\n")[0]).id);
      throw Error("접수 불명");
    }
  });
  for (let n = 0; n < 12; n++) {
    await s.service.maintain();
    s.tick(3600001);
  }
  const job = s.rows(driveCopies)[0];
  assert.equal(job.state, "review");
  assert.equal(job.attempts, 6);
  assert.deepEqual(ids, Array(6).fill(job.fileId));
});
test("대상 조회 권한으로 타 직원의 개인 첨부·해제 이력을 읽고 작성자 또는 대표만 보관한다", async () => {
  const s = setup(), id = await s.connect("member", s.member), q = s.quote();
  const third = { id: randomUUID(), role: "member" as const };
  s.rows(erpStaff).push({ ...third, active: true });
  s.remote.set("drawing", {
    id: "drawing",
    name: "배치도",
    mimeType: "image/png",
    trashed: false,
    webViewLink: "https://drive.google.com/open?id=drawing",
  });
  s.belongs.set("drawing", "member");
  await s.service.attach(s.member, "client", q.client, id, "drawing");
  const [link] = await s.service.attachments(third, "client", q.client);
  assert.equal(link.canArchive, false);
  await s.service.disconnect(s.member, id);
  assert.deepEqual(await s.service.attachments(third, "client", q.client), [link]);
  await assert.rejects(s.service.archiveLink(third, "client", q.client, link.id), { status: 403 });
  await s.service.archiveLink(s.staff, "client", q.client, link.id);
  assert.equal((await s.service.attachments(third, "client", q.client))[0].archived, true);
});
test("기회·견적 첨부는 담당·대표, 직인 또는 동결 판은 대표, 현장 첨부는 직원에게 허용한다", async () => {
  const s = setup(), a = await s.connect("member", s.member), q = s.quote();
  s.remote.set("plan", {
    id: "plan",
    name: "계획",
    mimeType: "text/plain",
    trashed: false,
    webViewLink: "https://docs.google.com/document/d/plan/edit",
  });
  s.belongs.set("plan", "member");
  for (const [entity, id] of [["opportunity", q.op], ["quote", q.quote]] as const) {
    s.rows(erpOpportunities)[0].assignedTo = s.staff.id;
    const n = s.calls.length;
    await assert.rejects(s.service.attach(s.member, entity, id, a, "plan"), { status: 403 });
    assert.equal(s.calls.length, n);
    s.rows(erpOpportunities)[0].assignedTo = s.member.id;
    await s.service.attach(s.member, entity, id, a, "plan");
  }
  s.rows(erpQuoteRevisions)[0].terms.useSeal = true;
  await assert.rejects(s.service.attach(s.member, "quote", q.quote, a, "plan"), { status: 403 });
  s.rows(erpQuoteRevisions)[0].terms.useSeal = false;
  q.file("original");
  await assert.rejects(s.service.attach(s.member, "quote", q.quote, a, "plan"), { status: 403 });
  await s.service.attach(s.member, "site", q.site, a, "plan");
});
test("완료 세션은 반복해도 완료본 하나만 예약하고, 크론이 저장하는 동안 공개·직원 재요청은 Google을 호출하지 않는다", async () => {
  const s = setup(), a = await s.connect(), q = s.quote();
  await s.service.selectDestination(s.staff, q.rev, a);
  q.file("original");
  const signed = q.file("signed");
  const before = s.calls.length;
  await Promise.all([s.service.enqueueSigned(q.request), s.service.enqueueSigned(q.request)]);
  assert.equal(s.calls.length, before);
  assert.deepEqual(s.rows(driveCopies).map((v) => v.documentId), [signed]);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  s.intercept(async (u) => {
    if (u.pathname.endsWith("/generateIds")) {
      entered.resolve();
      await release.promise;
    }
  });
  const running = s.service.maintain();
  await entered.promise;
  const at = s.calls.length;
  try {
    await s.service.enqueueSigned(q.request);
    await s.service.afterFreeze(s.staff, q.rev);
    assert.equal(s.calls.length, at);
  } finally {
    release.resolve();
    await running;
  }
  assert.ok(s.rows(driveCopies).every((v) => v.state === "stored"));
  assert.equal(s.allocated.length, 2);
});
test("네트워크 응답 대기 중 해제가 커밋되면 옛 승인으로 PDF를 올리지 않는다", async () => {
  const s = setup(), a = await s.connect(), q = s.quote();
  await s.service.selectDestination(s.staff, q.rev, a);
  q.file("original");
  const folder = s.rows(driveConnections)[0].folder,
    entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  s.intercept(async (u) => {
    if (u.pathname.endsWith("/" + folder)) {
      entered.resolve();
      await release.promise;
    }
  });
  const running = s.service.maintain();
  await entered.promise;
  try {
    await s.service.disconnect(s.staff, a);
  } finally {
    release.resolve();
    await running;
  }
  assert.equal(s.rows(driveConnections)[0].state, "disconnected");
  assert.equal(s.allocated.length, 0);
  assert.equal(s.rows(driveCopies)[0].state, "paused");
});
test("05 SQL 미적용은 사본 저장·유지·첨부 조회에서 꺼짐과 같고 다른 DB 오류는 전달한다", async () => {
  const s = setup(), q = s.quote();
  const connection = await s.connect();
  await s.service.selectDestination(s.staff, q.rev, connection);
  let code = "42P01";
  const fail = () => {
    throw Object.assign(Error("SQL hidden"), { cause: { code } });
  };
  const drive = new DriveService(s.db, () => driveConfig(env), undefined, undefined, async () => fail());
  const reads = new DriveService(
    { ...s.db, transaction: async () => fail() } as typeof s.db,
    () => driveConfig(env),
  );
  await drive.afterFreeze(s.staff, q.rev);
  await drive.maintain();
  await reads.enqueueSigned(q.request);
  assert.deepEqual(await reads.attachments(s.staff, "quote", q.quote), []);
  code = "08006";
  await assert.rejects(drive.afterFreeze(s.staff, q.rev));
  await assert.rejects(reads.attachments(s.staff, "quote", q.quote));
});
test("기본 폴더 생성 실패도 연결과 갱신 비밀을 보존하고 폴더 선택 결과를 반환한다", async () => {
  const s = setup(), a = await s.start();
  s.intercept((u, method) =>
    u.pathname === "/drive/v3/files" && method === "POST" ? Response.json({}, { status: 403 }) : undefined
  );
  const result = await s.service.callback(s.staff, s.staff.id + "-session", a.state, "code");
  assert.equal(result.result, "folder");
  assert.equal(s.rows(driveConnections)[0].state, "folder");
  assert.ok(s.rows(driveConnections)[0].cipher);
  s.intercept();
  await s.service.setFolder(s.staff, result.id, null);
  assert.equal(s.rows(driveConnections)[0].state, "active");
});
test("축약된 GCM 태그를 거부한다", () => {
  const cfg = driveConfig(env)!, row = { id: randomUUID(), staffId: randomUUID(), account: "sub" };
  const encrypted = encryptRefresh(cfg, row, "secret");
  assert.throws(
    () => decryptRefresh(cfg, { ...row, ...encrypted, tag: encrypted.tag.subarray(0, 12) }),
    /다시 연결/,
  );
});
test("Picker HTML은 같은 출처 프레임만 허용하고 크론 오류 로그에는 종류만 남는다", async (t) => {
  const app = express(), logs: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => logs.push(args));
  app.get(
    "/erp-drive-picker.html",
    pickerFrameHeaders,
    (_req, res) => res.sendFile("erp-drive-picker.html", { root: "public" }),
  );
  registerTaxInvoiceRoutes(
    app,
    undefined,
    { CRON_SECRET: "test" },
    undefined,
    undefined,
    async () => {},
    undefined,
    async () => {
      throw new TypeError("비밀 원문입니다.");
    },
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  try {
    const picker = await fetch(base + "/erp-drive-picker.html");
    assert.equal(picker.headers.get("content-security-policy"), "frame-ancestors 'self'");
    assert.equal(picker.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.match(await picker.text(), /erp-drive-picker\.js/);
    const cron = await fetch(base + "/api/erp/signature-maintenance", {
      headers: { authorization: "Bearer test" },
    });
    assert.deepEqual(await cron.json(), { ok: true, drivePending: true });
    assert.deepEqual(logs, [["[드라이브 유지 작업]", "TypeError"]]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("드라이브 크론과 직원 저장은 같은 잠금 행이 사용 중이면 사본 작업을 건너뛴다", async () => {
  const keys: unknown[] = [];
  const f = fixtureDatabase((query, [key]) => {
    assert.match(query, /^INSERT INTO public\.erp_job_leases/);
    keys.push(key);
    return [];
  });
  const drive = new DriveService(f.db, () => driveConfig(env));
  await Promise.all([drive.maintain(), drive.maintain(randomUUID())]);
  assert.deepEqual(keys, ["erp-drive-copies", "erp-drive-copies"]);
});
test("이전 폴더 전송 오류는 통신 중 새로 지정한 기본 폴더를 중지하지 않는다", async () => {
  const s = setup(), a = await s.connect(), q = s.quote();
  await s.service.selectDestination(s.staff, q.rev, a);
  q.file("original");
  s.remote.set("new-folder", {
    id: "new-folder",
    name: "새 폴더",
    mimeType: folderMime,
    trashed: false,
    capabilities: { canAddChildren: true },
  });
  s.belongs.set("new-folder", "one");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  s.intercept(async (url) => {
    if (url.pathname.startsWith("/upload/")) {
      entered.resolve();
      await release.promise;
      return Response.json({}, { status: 403 });
    }
  });
  const running = s.service.maintain();
  await entered.promise;
  try {
    await s.service.setFolder(s.staff, a, "new-folder");
  } finally {
    release.resolve();
    await running;
  }
  assert.equal(s.rows(driveConnections)[0].folder, "new-folder");
  assert.equal(s.rows(driveConnections)[0].state, "active");
  assert.equal(s.rows(driveCopies)[0].state, "paused");
});

test("방문 판의 사본은 ERP 바이트를 같은 Google ID로 복구하고 재배정 뒤 업로드를 보류한다", async () => {
  const s = setup(),
    account = await s.connect(),
    visit = randomUUID(),
    report = randomUUID(),
    second = randomUUID(),
    bytes = await renderReportPdf({
      client:"기관",site:"로비",staff:"직원",actualOn:"2026-12-05",completedAt:"2026-12-05T00:00:00Z",
      next:null,items:[],customerNote:"현장 확인",nextAdvice:"",photos:[]
    },1,[]);
  await s.service.edit(s.staff, account, "공용", "team");
  s.rows(erpVisits).push({ id: visit, assignedTo: s.member.id });
  for (const id of [report, second]) {
    s.rows(visitReports).push({ id, visitId: visit, rev: 1, pdf: bytes, hash: digest(bytes) });
    await s.db.transaction((tx) => s.service.reserveReport(tx, id, account, s.member,digest(bytes)));
    const row = s.rows(visitDriveCopies).find((r) => r.reportId === id)!;
    assert.equal(row.hash,digest(bytes));
  }
  s.lose();
  await s.service.maintainReports(report);
  s.tick();
  await s.service.maintainReports(report);
  const copy = s.rows(visitDriveCopies).find((r) => r.reportId === report)!;
  assert.equal(copy.state, "stored");
  assert.deepEqual(s.bytes.get(copy.fileId), bytes);
  assert.equal(copy.hash,digest(bytes));
  s.rows(erpVisits)[0].assignedTo = s.staff.id;
  await s.service.maintainReports(second);
  assert.equal(s.rows(visitDriveCopies).find((r) => r.reportId === second)!.state, "paused");
  assert.equal(s.allocated.length, 1);
});
