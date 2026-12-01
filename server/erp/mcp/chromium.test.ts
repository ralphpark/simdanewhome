import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import express from "express";
import session from "express-session";
import type { ErpStore } from "../store";
import type { Access } from "./access";
import { mcpError, mcpRoutes } from "./routes";
import { codeClient, issuer, proof, randomToken, resource } from "./oauth";

const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find(existsSync);
test("Chromium의 실제 동의 버튼이 303을 따라 검증된 루프백 포트에 코드를 전달한다", {
  skip: chrome ? false : "Chromium 미설치",
  timeout: 30000,
}, async (t) => {
  const listen = async (server: http.Server | https.Server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      })
    );
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    return addr.port;
  };
  const code = randomToken(), state = randomToken(), received: URL[] = [];
  const loopbackPort = await listen(http.createServer((req, res) => {
    if (req.url?.startsWith("/callback?")) received.push(new URL(req.url, "http://127.0.0.1"));
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("콜백 도착");
  }));
  const redirectUri = "http://127.0.0.1:" + loopbackPort + "/callback";
  const app = express(),
    posts: string[] = [],
    store = {
      getStaff: async () => ({ id: "fixture", name: "시험 직원", active: true, role: "member" }),
    } as unknown as ErpStore;
  app.use(
    express.urlencoded({ extended: false }),
    session({ secret: "chromium-test-only", resave: false, saveUninitialized: false }),
  );
  app.use((req, _res, next) => {
    req.session.erpStaffId = "fixture";
    req.session.erpAt = Date.now();
    next();
  });
  app.get("/erp/oauth/:flow", (req, res) => res.redirect(303, "/api/oauth/authorize?flow=" + req.params.flow));
  app.post("/api/oauth/authorize", (req, _res, next) => {
    posts.push(req.get("origin")!);
    next();
  });
  const access = {
    limit: async () => true,
    beginConsent: async () => {},
    consumeConsent: async () => true,
    issue: async () => code,
  } as unknown as Access;
  app.use(
    mcpRoutes(access, store, "test", async () =>
      Response.json({
        client_id: codeClient,
        token_endpoint_auth_method: "none",
        redirect_uris: ["http://127.0.0.1/callback"],
      })),
  );
  app.use(mcpError);
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = pair.privateKey.export({ type: "pkcs8", format: "pem" });
  const cert = execFileSync("openssl", [
    "req",
    "-new",
    "-x509",
    "-key",
    "/dev/stdin",
    "-days",
    "1",
    "-subj",
    "/CN=simda.kr",
  ], { input: key });
  const port = await listen(https.createServer({ key, cert }, app));
  const pin = createHash("sha256").update(pair.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const profile = await mkdtemp(path.join(tmpdir(), "erp-mcp-consent-"));
  const browser = spawn(chrome!, [
    "--headless",
    "--no-first-run",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-extensions",
    "--no-default-browser-check",
    "--disable-dev-shm-usage",
    "--remote-debugging-port=0",
    "--user-data-dir=" + profile,
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=simda.kr;localhost;127.0.0.1",
    "--ignore-certificate-errors-spki-list=" + pin,
    "--host-resolver-rules=MAP simda.kr 127.0.0.1:" + port + ", MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(browser, "exit");
  t.after(async () => {
    if (browser.exitCode === null) browser.kill();
    await exited;
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });
  const endpoint = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("Chromium 시작 시간 초과")), 15000);
    browser.stderr.setEncoding("utf8").on("data", (line: string) => {
      const match = line.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  t.after(() => ws.close());
  let sequence = 0;
  function command(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const listener = (event: MessageEvent) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", listener);
        msg.error ? reject(Error(msg.error.message)) : resolve(msg.result);
      };
      const timer = setTimeout(() => {
        ws.removeEventListener("message", listener);
        reject(Error("Chromium 명령 시간 초과 " + method));
      }, 8000);
      ws.addEventListener("message", listener);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  const version = await command("Browser.getVersion");
  const { targetId } = await command("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await command("Target.attachToTarget", { targetId, flatten: true });
  const responses: string[] = [], callbackRedirects: number[] = [];
  ws.addEventListener("message", (e) => {
    const data = JSON.parse(e.data);
    if (
      data.method === "Network.requestWillBeSent" && data.params.redirectResponse &&
      new URL(data.params.request.url).origin === new URL(redirectUri).origin
    ) callbackRedirects.push(data.params.redirectResponse.status);
    if (data.method === "Network.responseReceived") {
      const r = data.params.response, url = new URL(r.url);
      responses.push([r.status, url.origin, url.pathname.replace(/(\/erp\/oauth)\/.*/, "$1")].join(" "));
    }
    if (data.method === "Network.loadingFailed") {
      responses.push(data.params.errorText + " " + (data.params.blockedReason ?? ""));
    }
  });
  await command("Network.enable", {}, sessionId);
  const evaluate = async (expression: string) =>
    (await command("Runtime.evaluate", { expression, returnByValue: true }, sessionId)).result.value;
  const query = new URLSearchParams({
    response_type: "code",
    client_id: codeClient,
    redirect_uri: redirectUri,
    state,
    resource,
    code_challenge_method: "S256",
    code_challenge: proof(randomToken()),
  });
  await command("Page.navigate", { url: issuer + "/api/oauth/authorize?" + query }, sessionId);
  let clicked = false;
  for (let i = 0; i < 100 && !clicked; i++) {
    clicked = await evaluate(
      '(()=>{const button=document.querySelector("button[value=allow]");if(!button)return false;button.click();return true;})()',
    );
    if (!clicked) await pause(50);
  }
  assert.ok(clicked, "동의 화면에서 허용 버튼을 눌렀다");
  for (let i = 0; i < 100 && !received.length; i++) await pause(50);
  assert.equal(received.length, 1, JSON.stringify({ posts, responses }));
  assert.deepEqual(posts, [issuer]);
  assert.deepEqual(callbackRedirects, [303]);
  assert.equal(received[0].searchParams.get("code"), code);
  assert.equal(received[0].searchParams.get("state"), state);
  assert.equal(received[0].searchParams.get("iss"), issuer);
  t.diagnostic(version.product + " · HTTPS 동의 POST → 303 → 별도 루프백 포트에서 인가 코드 1회 수신");
});
