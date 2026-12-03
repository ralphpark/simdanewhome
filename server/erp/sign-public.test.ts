import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { signFixture } from "./test-helpers/sign-fixture";
import { signPublic } from "./sign-public";
import { signEvents, signEvidence } from "../../shared/erp-schema";
import { apiLogger } from "../api-logging";
import { McpAccess } from "./mcp/access";
import { PDFDocument } from "pdf-lib";
import { sha256 } from "./quote-pdf";

async function local(t: import("node:test").TestContext, limit = async (_k: string, _v: string) => true) {
  const s = await signFixture(),
    inv = await s.manual(),
    app = express(),
    paths: string[] = [],
    logs: string[] = [];
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as { port: number }).port, origin = "http://127.0.0.1:" + port;
  app.use((req, _res, next) => {
    paths.push(req.originalUrl + " " + (req.get("referer") ?? ""));
    next();
  });
  app.use(apiLogger((v) => logs.push(v)));
  app.use(signPublic(s.service, "fixture-secret", limit, origin));
  app.use("/sign-assets", express.static("public/sign-assets"));
  const post = (path: string, body: unknown, cookie = "", csrf = "", from = origin) =>
    fetch(origin + "/api/erp/sign/" + path, {
      method: "POST",
      headers: { Origin: from, "Content-Type": "application/json", Cookie: cookie, "X-Sign-CSRF": csrf },
      body: JSON.stringify(body),
    });
  return { s, inv, origin, post, paths, logs };
}
test("GET·HEAD 미리보기 무기록, 프래그먼트·IP 로그 가림, 출처·CSRF·속도·본문 상한", async (t) => {
  const keys: string[] = [];
  let allowed = true;
  const { s, inv, origin, post, paths, logs } = await local(t, async (k, v) => {
    keys.push(k + "/" + v);
    return allowed;
  });
  for (const agent of ["Slackbot-LinkExpanding", "kakaotalk-scrap", "Mail-Security-Scanner"]) {
    for (const method of ["HEAD", "GET"]) {
      const res = await fetch(origin + "/sign#" + inv.token, { method, headers: { "user-agent": agent } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.match(res.headers.get("x-robots-tag")!, /noindex/);
      assert.match(res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
      assert.doesNotMatch(await res.text(), /channel\.io|googleapis|analytics|jsdelivr/);
    }
  }
  assert.equal(s.rows(signEvents).length, 0);
  assert.equal(keys.length, 0);
  assert.equal((await post("view", { token: inv.token }, "", "", "https://wrong.invalid")).status, 403);
  assert.equal((await post("submit", { image: "A".repeat(200000) })).status, 413);
  allowed = false;
  const limited = await post("view", { token: inv.token });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  allowed = true;
  const res = await post("view", { token: inv.token });
  assert.equal(res.status, 200);
  const cookie = res.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  const view = await res.json();
  for (const [query, disposition] of [["", "inline"], ["?download=1", "attachment"]]) {
    const pdf = await fetch(origin + "/api/erp/sign/original" + query, {
      headers: { cookie: cookie.split(";")[0] },
    });
    assert.ok(pdf.headers.get("content-disposition")?.startsWith(disposition));
    assert.equal(sha256(Buffer.from(await pdf.arrayBuffer())), view.hash);
  }
  assert.equal(s.rows(signEvents).length, 1);
  assert.equal((await post("submit", s.signer, cookie.split(";")[0], "wrong")).status, 410);
  assert.equal(s.rows(signEvidence).length, 0);
  allowed = false;
  assert.equal((await post("submit", s.signer, cookie.split(";")[0], view.csrf)).status, 429);
  assert.equal(paths.some((v) => v.includes(inv.token)), false);
  assert.ok(!keys.join("").includes(inv.token));
  assert.deepEqual(logs, []);
});
test("인스턴스 간 DB 버킷은 열람 분당 10·제출 분당 3이고 원 IP가 SQL에 남지 않는다", async () => {
  const rows = new Map<string, number>();
  const pool = {
    query: async (_sql: string, params: unknown[]) => {
      assert.equal(Buffer.isBuffer(params[0]), true);
      const key = String((params[0] as Buffer).toString("hex"));
      rows.set(key, (rows.get(key) ?? 0) + 1);
      return { rows: [{ window_kind: "minute", hits: rows.get(key) }] };
    },
  };
  const a = new McpAccess(pool as never, "secret"), b = new McpAccess(pool as never, "secret");
  for (const [kind, n] of [["sign_view", 10], ["sign_submit", 3]] as const) {
    for (let k = 0; k < n; k++) assert.equal(await (k % 2 ? a : b).limit(kind, "ip/127.0.0.1"), true);
    assert.equal(await b.limit(kind, "ip/127.0.0.1"), false);
  }
});
const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find(existsSync);
test("로컬 Chrome 360px에서 내용 열람·타자 서명·완료 PDF 내려받기", {
  skip: chrome ? false : "Chrome 미설치",
  timeout: 30000,
}, async (t) => {
  const { s, inv, origin, paths } = await local(t), dir = mkdtempSync(join(tmpdir(), "sign-chrome-"));
  const child = spawn(chrome!, [
    "--headless",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-extensions",
    "--disable-sync",
    "--remote-debugging-pipe",
    "--user-data-dir=" + dir,
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=127.0.0.1",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const reader = child.stdio[4] as import("stream").Readable, writer = child.stdio[3] as import("stream").Writable;
  let seq = 0, pending = "", sid: string | undefined;
  const wait = new Map<number, (val: any) => void>();
  reader.setEncoding("utf8");
  reader.on("data", (chunk) => {
    pending += chunk;
    const frames = pending.split("\0");
    pending = frames.pop()!;
    for (const frame of frames) {
      const msg = JSON.parse(frame);
      if (msg.id) {
        wait.get(msg.id)?.(msg);
        wait.delete(msg.id);
      }
    }
  });
  async function cmd(method: string, params = {}) {
    const id = ++seq;
    const p = new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error(method + " 시간 초과")), 7000);
      wait.set(id, (v) => {
        clearTimeout(timeout);
        v.error ? reject(Error(v.error.message)) : resolve(v.result);
      });
    });
    writer.write(JSON.stringify({ id, method, params, sessionId: sid }) + "\0");
    return p;
  }
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  sid = (await cmd("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  await cmd("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, mobile: true, deviceScaleFactor: 2 });
  async function evaluate(expression: string) {
    const r = await cmd("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  }
  async function rendered(selector: string) {
    for (let n = 0; n < 100; n++) {
      if (await evaluate("!!document.querySelector(" + JSON.stringify(selector) + ")")) return;
      await delay(35);
    }
    throw Error("화면 확인 실패 " + selector + " " + await evaluate("document.body.innerText"));
  }
  await cmd("Page.navigate", { url: origin + "/sign#" + inv.token });
  await rendered("#open:not(:disabled)");
  assert.ok(await evaluate("location.hash.length===0"));
  assert.equal(s.rows(signEvents).length, 0);
  await evaluate('document.querySelector("#open").click()');
  await rendered("form");
  assert.ok(await evaluate("document.documentElement.scrollWidth<=360"));
  await evaluate(
    `(()=>{const f=document.querySelector('form');f.elements.name.value='이정원';f.elements.capacity.value='시설팀장';f.querySelector('[value=typed]').click();f.elements.typed.value='이정원';f.elements.consent.click();f.requestSubmit();})()`,
  );
  await rendered("#hash");
  const bytes = await evaluate(
    `(async()=>{const r=await fetch(document.querySelector('a[download]').href);return [...new Uint8Array(await r.arrayBuffer())];})()`,
  );
  assert.equal((await PDFDocument.load(Buffer.from(bytes))).getPageCount(), 2);
  assert.equal(sha256(Buffer.from(bytes)), s.rows(signEvidence)[0].completedHash);
  assert.ok(paths.every((v) => !v.includes(inv.token)));
  assert.equal(await evaluate("document.referrer"), "");
});
