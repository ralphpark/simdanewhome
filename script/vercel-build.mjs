// Vercel Build Output API(v3) 형식으로 내보낸다: 정적 파일 + Express 전체를 묶은 함수 하나
import { build } from "esbuild";
import { execSync } from "node:child_process";
import fs from "node:fs";

const out = ".vercel/output";
const fn = `${out}/functions/api.func`;
fs.rmSync(out, { recursive: true, force: true });

execSync("npx vite build", { stdio: "inherit" });
fs.cpSync("public", `${out}/static`, { recursive: true });
fs.cpSync("dist/public", `${out}/static`, { recursive: true });

await build({
  entryPoints: ["server/vercel.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: `${fn}/index.mjs`,
  external: ["pg-native"],
  // 묶인 CommonJS 패키지가 require 를 쓸 수 있게
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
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
    crons: JSON.parse(fs.readFileSync("vercel.json", "utf8")).crons,
    routes: [
      { src: "^/\\.well-known/oauth-(authorization-server|protected-resource(/api/mcp)?)$", dest: "/api" },
      { src: "^/(api/.*|sitemap\\.xml)$", dest: "/api" },
      {
        src: "^/erp/confirm/[^/]+$",
        dest: "/index.html",
        headers: { "Content-Security-Policy": "frame-ancestors 'none'", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" },
      },
      { handle: "filesystem" },
      { src: "/.*", dest: "/index.html" },
    ],
  }),
);
