import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

test("Vercel은 동시 요청의 초기화를 공유하고 실패한 다음 요청에서 한 번만 재시도한다", async () => {
  const { outputFiles } = await build({
    entryPoints: ["server/vercel.ts"], bundle: true, format: "esm", platform: "node", write: false,
    plugins: [{
      name: "fixture-app",
      setup(b) {
        b.onResolve({ filter: /^\.\/app$/ }, () => ({ path: "app", namespace: "fixture" }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: `let starts = 0;
            export async function setupApp() { if (++starts === 1) throw Error("첫 초기화 실패"); }
            export function app(req, res) { res(starts); }`,
        }));
      },
    }],
  });
  const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  assert.deepEqual(Object.keys(mod), ["default"]);
  const starts: number[] = [], call = () => mod.default({}, (n: number) => starts.push(n));
  const failed = await Promise.allSettled([call(), call()]);
  assert.ok(failed.every(r => r.status === "rejected" && /첫 초기화 실패/.test(r.reason.message)));
  await Promise.all([call(), call(), call()]);
  assert.deepEqual(starts, [2, 2, 2]);
});
