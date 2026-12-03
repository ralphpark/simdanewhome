import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { sendSignMail } from "./sign-mail";
import { signFixture } from "./test-helpers/sign-fixture";
import { signPublic } from "./sign-public";
import { signEvents, signEvidence } from "../../shared/erp-schema";
import { apiLogger } from "../api-logging";
import { McpAccess } from "./mcp/access";
import { PDFDocument } from "pdf-lib";
import { sha256 } from "./quote-pdf";

async function local(
  t: import("node:test").TestContext,
  limit = async (_k: string, _v: string) => true,
  mail?: typeof sendSignMail,
  enqueue?: (id:string)=>Promise<void>,
) {
  const s = await signFixture(!!mail, mail),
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
  app.use(signPublic(s.service, "fixture-secret", limit, origin,enqueue));
  app.use("/sign-assets", express.static("public/sign-assets"));
  const post = (path: string, body: unknown, cookie = "", csrf = "", from = origin) =>
    fetch(
      origin + "/api/erp/sign/" + path +
        (cookie ? "?v=" + cookie.split("=")[0].replace("__Host-simda-sign-", "") : ""),
      {
        method: "POST",
        headers: { Origin: from, "Content-Type": "application/json", Cookie: cookie, "X-Sign-CSRF": csrf },
        body: JSON.stringify(body),
      },
    );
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
    const pdf = await fetch(origin + "/api/erp/sign/original?v=" + view.viewId + query.replace("?", "&"), {
      headers: { cookie: cookie.split(";")[0], "X-Sign-CSRF": view.csrf },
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
  assert.ok(await evaluate("location.hash.length>1"));
  await cmd("Page.reload");
  await rendered("#open:not(:disabled)");
  assert.ok(await evaluate("location.hash.length>1"));
  assert.equal(s.rows(signEvents).length, 0);
  await evaluate('document.querySelector("#open").click()');
  await rendered("form");
  assert.ok(await evaluate("location.hash.length===0"));
  await rendered("#pdf a[download]");
  assert.ok(await evaluate("document.querySelector('#pdf a').href.startsWith('blob:')"));
  assert.ok(await evaluate("document.querySelector('#procedure').hidden"));
  await evaluate(
    "(()=>{let r=document.querySelector('#reason');r.value='기관 지정 절차 필요';r.dispatchEvent(new Event('change'));})()",
  );
  assert.ok(await evaluate("!document.querySelector('#procedure').hidden"));
  assert.ok(await evaluate("document.documentElement.scrollWidth<=360"));
  await evaluate(
    `(()=>{const f=document.querySelector('form');f.elements.name.value='이정원';f.elements.capacity.value='시설팀장';f.querySelector('[value=typed]').click();f.elements.typed.value='이정원';f.elements.consent.click();f.requestSubmit();})()`,
  );
  await rendered("#hash");
  await rendered("#pdf a[download]");
  await cmd("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
  await cmd("Runtime.evaluate", {
    expression: "document.querySelector('#pdf a[download]').click()",
    userGesture: true,
  });
  const downloaded = join(dir, "signed.pdf");
  for (let n = 0; n < 100 && !existsSync(downloaded); n++) await delay(40);
  const bytes = readFileSync(downloaded);
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 2);
  assert.equal(sha256(bytes), s.rows(signEvidence)[0].completedHash);
  const url = await evaluate("document.querySelector('#pdf a').href");
  await cmd("Runtime.evaluate", { expression: "document.querySelector('#pdf a').click()", userGesture: true });
  let opened: string | undefined;
  for (let n = 0; n < 60 && !opened; n++) {
    const ts = await cmd("Target.getTargets");
    opened = ts.targetInfos.find((t: { url: string; targetId: string }) => t.url === url)?.targetId;
    if (!opened) await delay(40);
  }
  assert.ok(opened, "완료 PDF 별도 탭 열기");
  const previous = sid;
  const viewer = (await cmd("Target.attachToTarget", { targetId: opened, flatten: true })).sessionId;
  let painted = false;
  for (let n = 0; n < 24 && !painted; n++) {
    sid = viewer;
    assert.equal(await evaluate("document.contentType"), "application/pdf");
    const screen = await cmd("Page.captureScreenshot", { format: "png" });
    sid = previous;
    // 문서의 흰 종이와 초록색 심다 견적 글자가 실제 뷰어에 그려졌는지 확인한다.
    painted = await evaluate(
      `(async()=>{const img=new Image();img.src="data:image/png;base64,"+${JSON.stringify(screen.data)};
      await img.decode();const c=document.createElement("canvas");c.width=img.width;c.height=img.height;
      const ctx=c.getContext("2d");ctx.drawImage(img,0,0);const p=ctx.getImageData(0,0,c.width,c.height).data;let paper=0,ink=0;
      for(let i=0;i<p.length;i+=4){if(p[i]>248&&p[i+1]>248&&p[i+2]>248)paper++;
      if(p[i+1]-p[i]>18&&p[i+1]>p[i+2]&&p[i+1]<200)ink++;}return paper>p.length/40 && ink>60;})()`,
    );
    if (!painted) await delay(120);
  }
  assert.ok(painted, "PDF 뷰어에 견적 내용 표시");
  assert.ok(paths.every((v) => !v.includes(inv.token)));
  assert.equal(await evaluate("document.referrer"), "");
});
test("서로 다른 초대 탭의 PDF는 해당 열람 쿠키·CSRF·열람 ID가 모두 일치해야 열린다", async (t) => {
  const { s, inv, origin, post } = await local(t);
  const { randomUUID } = await import("node:crypto");
  const id = (await s.quotes.create(s.member, { ...s.input, title: "다른 현장 견적" }, randomUUID())).id;
  const secondPdf = await s.quotes.document(id, 1, 1, s.member);
  await s.quotes.freeze(id, s.member, s.first, secondPdf.hash);
  const approval = await s.service.request(id, s.member, { ...s.first, mode: "manual", requestKey: randomUUID() });
  await s.service.decision(approval.id, s.owner, "approve", { expectedVersion: 1 });
  const detail = await s.service.detail(id, s.owner);
  const secondToken = (await s.service.issue(detail.requests[0].id, s.owner, "manual")).link!.split("#")[1];
  async function tab(token: string) {
    const res = await post("view", { token });
    assert.equal(res.status, 200);
    return { ...await res.json(), cookie: res.headers.get("set-cookie")!.split(";")[0] };
  }
  const one = await tab(inv.token), two = await tab(secondToken);
  assert.notEqual(one.hash, two.hash);
  const jar = one.cookie + "; " + two.cookie;
  async function pdf(kind: string, viewId: string, csrf: string, cookie = jar) {
    return fetch(origin + "/api/erp/sign/" + kind + "?v=" + viewId, { headers: { cookie, "X-Sign-CSRF": csrf } });
  }
  for (const v of [one, two]) {
    const res = await pdf("original", v.viewId, v.csrf);
    assert.equal(res.status, 200);
    assert.equal(sha256(Buffer.from(await res.arrayBuffer())), v.hash);
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal((await pdf("original", v.viewId, "")).status, 410);
  }
  assert.equal((await pdf("original", one.viewId, two.csrf)).status, 410);
  assert.equal((await pdf("original", one.viewId, one.csrf, two.cookie)).status, 410);
  const signed = await post("submit", s.signer, one.cookie, one.csrf);
  assert.equal(signed.status, 200);
  const signedCookie = signed.headers.get("set-cookie")!.split(";")[0];
  assert.equal((await pdf("completed", one.viewId, "", signedCookie)).status, 410);
  assert.equal((await pdf("completed", one.viewId, two.csrf, signedCookie)).status, 410);
  assert.equal((await pdf("completed", one.viewId, one.csrf, signedCookie)).status, 200);
  assert.equal((await pdf("original", two.viewId, two.csrf, two.cookie)).status, 200);
});
test("익명 응답은 이름 불일치를 안내하고 내부 원인은 오류 이름·상태만 기록한다", async (t) => {
  const { s, inv, origin, post } = await local(t), logs = t.mock.method(console, "warn", () => {});
  const viewed = await post("view", { token: inv.token }),
    v = await viewed.json(),
    cookie = viewed.headers.get("set-cookie")!.split(";")[0];
  const mismatch = await post(
    "submit",
    { ...s.signer, signature: { method: "typed", text: "다른 이름" } },
    cookie,
    v.csrf,
  );
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).message, "서명자 이름과 타자 서명이 일치해야 합니다.");
  const { ErpStoreError } = await import("./error");
  t.mock.method(s.service, "file", async () => {
    throw new ErpStoreError(409, "내부 원장 경로 고객@example.invalid");
  });
  const res = await fetch(origin + "/api/erp/sign/original?v=" + v.viewId, {
    headers: { cookie, "X-Sign-CSRF": v.csrf },
  });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { message: "서명 요청을 처리할 수 없습니다." });
  assert.deepEqual(logs.mock.calls.map((c) => c.arguments), [["[공개 서명]", { name: "ZodError", status: 400 }], [
    "[공개 서명]",
    { name: "ErpStoreError", status: 409 },
  ]]);
  const decline = await post("decline", { reason: "조건 조정 요청", confirmed: true }, cookie, v.csrf);
  assert.equal(decline.status, 200);
  const event = s.rows(signEvents).find((row) => row.event === "declined");
  assert.ok(event?.ip && event?.device);
});
test("잘못된 서명 경로는 독립 404로 끝나고 SPA 채널톡도 시작하지 않는다", async (t) => {
  const { origin, inv, s } = await local(t);
  const bad = await fetch(origin + "/sign/xxx#" + inv.token);
  assert.equal(bad.status, 404);
  assert.match(bad.headers.get("content-security-policy")!, /frame-ancestors 'none'/);
  assert.doesNotMatch(await bad.text(), /ChannelIO|<script|googleapis/);
  assert.equal(s.rows(signEvents).length, 0);
  const { runInNewContext } = await import("node:vm");
  const html = readFileSync("client/index.html", "utf8"),
    script = html.match(/<script>\s*([\s\S]*?ChannelIO[\s\S]*?)<\/script>/)![1];
  for (const path of ["/sign", "/sign/xxx", "/SIGN/xxx"]) {
    const window = { location: { pathname: path } };
    runInNewContext(script, { window });
    assert.ok(!("ChannelIO" in window));
  }
});
test("SMTP가 대기 중이어도 서명 응답과 완료본 PDF를 바로 받고 양쪽 송달은 후속 처리된다", async (t) => {
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((r) => {
      release = r;
    }),
    entered = new Promise<void>((r) => {
      started = r;
    });
  const ctx=Symbol.for("@vercel/request-context"),previous=Reflect.get(globalThis,ctx);
  let background:Promise<void>|undefined;
  Reflect.set(globalThis,ctx,{get:()=>({waitUntil:(p:Promise<void>)=>{background=p;}})});
  t.after(()=>{if(previous===undefined)Reflect.deleteProperty(globalThis,ctx);else Reflect.set(globalThis,ctx,previous);});
  const queued:string[]=[];const { s, post, inv, origin } = await local(t, undefined, async () => {
    started();
    await gate;
    return "accepted";
  },async id=>{queued.push(id);});
  const res = await post("view", { token: inv.token }),
    tab = await res.json(),
    cookie = res.headers.get("set-cookie")!.split(";")[0];
  const signed = await post("submit", s.signer, cookie, tab.csrf);
  assert.equal(signed.status, 200);
  assert.equal(s.messages.length, 0);
  const done = signed.headers.get("set-cookie")!.split(";")[0], dispatch = post("delivery", {}, done, tab.csrf);
  try {
    await entered;
    assert.equal((await dispatch).status,204);assert.equal(queued.length,1);assert.ok(background);
    const pdf = await fetch(origin + "/api/erp/sign/completed?v=" + tab.viewId, {
      headers: { cookie: done, "X-Sign-CSRF": tab.csrf },
    });
    assert.equal(pdf.status, 200);
    assert.equal(sha256(Buffer.from(await pdf.arrayBuffer())), (await signed.json()).hash);
  } finally {
    release();
  }
  assert.equal((await dispatch).status, 204);
  await background;
  assert.deepEqual(s.messages.map((m) => m.purpose), ["signed_customer", "signed_company"]);
});
