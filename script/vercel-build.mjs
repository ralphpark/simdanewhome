// Vercel Build Output API(v3) 형식으로 내보낸다: 정적 파일 + Express 전체를 묶은 함수 하나
import { build } from "esbuild";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";

const out = ".vercel/output";
const fn = `${out}/functions/api.func`;
fs.rmSync(out, { recursive: true, force: true });

execSync("npx vite build", { stdio: "inherit" });
fs.cpSync("public", `${out}/static`, { recursive: true });
fs.cpSync("dist/public", `${out}/static`, { recursive: true });

await build({
  entryPoints: { index: "server/vercel.ts", "quote-smoke": "script/quote-smoke-entry.ts" },
  splitting: true,
  chunkNames: "shared-[hash]",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outdir: fn,
  external: ["pg-native"],
  // 묶인 CommonJS 패키지가 require 를 쓸 수 있게
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
// 시험 진입점만 배포물 밖에 두고 실제 함수와 같은 청크를 검사한다.
fs.renameSync(`${fn}/quote-smoke.mjs`, ".vercel/quote-smoke.mjs");
fs.copyFileSync("node_modules/unicode-properties/data.trie", `${fn}/data.trie`);
fs.cpSync("server/erp/fonts", `${fn}/fonts`, {recursive:true});
fs.writeFileSync(
  `${fn}/.vc-config.json`,
  JSON.stringify({ runtime: "nodejs24.x", handler: "index.mjs", launcherType: "Nodejs", regions: ["icn1"] }),
);
fs.writeFileSync(
  `${out}/config.json`,
  JSON.stringify({
    version: 3,
    // 크론은 vercel.json 에서만 등록한다. 여기에도 넣으면 duplicated_cron_job 으로 배포가 거부된다(1ef4c7f).
    routes: [
      { src: "^/survey(?!-assets(?:/|$)).*$", dest: "/api" },
      { src: "^/sign(?!-assets(?:/|$)).*$", dest: "/api" },
      { src: "^/\\.well-known/oauth-(authorization-server|protected-resource(/api/mcp)?)$", dest: "/api" },
      { src: "^/(api/.*|sitemap\\.xml)$", dest: "/api" },
      {
        src: "^/erp/confirm/[^/]+$",
        dest: "/index.html",
        headers: { "Content-Security-Policy": "frame-ancestors 'none'", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
      },
      { src: "^/erp-drive-picker\\.html$", headers: { "Content-Security-Policy": "frame-ancestors 'self'", "X-Frame-Options": "SAMEORIGIN" }, continue: true },
      { handle: "filesystem" },
      { src: "/.*", dest: "/index.html" },
    ],
  }),
);
execFileSync(process.execPath, ["script/test-quote-bundle.mjs"], { stdio: "inherit" });
