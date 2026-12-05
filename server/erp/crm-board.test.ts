import {cleanFieldJpeg} from "./field-jpeg";
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
].find(existsSync);
for (const [entry, title] of [
  ["crm-board-browser", "360px Chromium에서 단계 확인·취소 포커스·409 후 새 버전·보관 메모 입력을 확인한다"],
  ["drive-browser", "360px Chromium에서 두 계정 전환·Picker 지연 로딩·첨부·폴더 선택을 확인한다"],
  ["contracts-browser", "360px Chromium에서 서명 계약 조회와 월 청구 초안 생성·원장 연결을 확인한다"],
  ["extras-browser", "360px Chromium에서 유상 작업 입력·10만원 대표 확인·청구와 출처 링크를 확인한다"],
  ["report-browser","360px에서 오늘 방문·점검 저장·완료와 세로·가로 JPEG·HEIC 실패를 확인한다"],
  ["visits-browser", "360px Chromium에서 오늘 방문·주소 미등록·완료·날짜 키보드 이동·수동 등록을 확인한다"],
]) test(title, {
  skip: chrome ? false : "Chromium 미설치",
  timeout: 30000,
}, async (t) => {
  const assets = await build({
    entryPoints: ["server/erp/test-helpers/" + entry + ".tsx"],
    bundle: true,
    write: false,
    outdir: "test",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const reportDone = Promise.withResolvers<void>();
  const app = createServer((req, res) => {
    if (entry === "report-browser" && req.url === "/report-wait") {
      void reportDone.promise.then(() => res.end());
      return;
    }
    if (entry === "report-browser" && req.url === "/report-finished") {
      reportDone.resolve(); res.end(); return;
    }
    if(entry==="report-browser"&&req.url==="/jpeg-check"&&req.method==="POST"){
      const chunks:Buffer[]=[];req.on("data",b=>chunks.push(b));req.on("end",()=>{try{
        const pair=JSON.parse(Buffer.concat(chunks).toString());cleanFieldJpeg(Buffer.from(pair.archive,"base64"),1600);cleanFieldJpeg(Buffer.from(pair.report,"base64"),1024);res.end("통과");
      }catch{res.statusCode=400;res.end();}});return;
    }
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      return res.end(
        '<script>onmessage=e=>{if(e.origin===location.origin)document.querySelector("output").textContent=e.data;if(document.querySelector("#wait"))fetch("/report-finished")}</script><output>대기</output>'+ (entry==="report-browser"?'<img id="wait" src="/report-wait">':"")+'<iframe width="360" height="740" src="/erp/crm"></iframe>',
      );
    }
    if (entry === "drive-browser" && req.url === "/erp-drive-picker.html") {
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      return res.end(readFileSync("public/erp-drive-picker.html"));
    }
    if (entry === "drive-browser" && req.url === "/erp-drive-picker.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end(readFileSync("public/erp-drive-picker.js", "utf8").replace("https://apis.google.com/js/api.js", "/mock-picker.js"));
    }
    if (entry === "drive-browser" && req.url === "/mock-picker.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end("parent.mockGoogle(window)");
    }
    const asset = assets.outputFiles.find((f) => req.url === "/" + f.path.split("/").at(-1));
    if (asset) {
      res.setHeader("Content-Type", asset.path.endsWith(".css") ? "text/css" : "text/javascript");
      return res.end(asset.contents);
    }
    res.setHeader("Content-Type", "text/html;charset=utf-8");
    res.end(
      `<link rel="stylesheet" href="/${entry}.css"><div id="root"></div><script src="/${entry}.js"></script>`,
    );
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => app.close());
  const addr = app.address();
  assert.ok(addr && typeof addr !== "string");
  const dir = await mkdtemp(join(tmpdir(), "simda-crm-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const { stdout } = await promisify(execFile)(chrome!, [
    "--headless",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-background-networking",
    "--disable-component-update",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--no-sandbox",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--user-data-dir=" + dir,
    "--dump-dom",
    "--virtual-time-budget=15000",
    "http://127.0.0.1:" + addr.port + "/",
  ], { timeout: 25000, maxBuffer: 2 * 1024 * 1024 });
  assert.match(stdout, /<output>통과<\/output>/);
});
