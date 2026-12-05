import type { TestContext } from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
export const chrome = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].find(existsSync);
export async function chrome360(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "erp-chrome-360-"));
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
  const reader = child.stdio[4] as import("stream").Readable,
    writer = child.stdio[3] as import("stream").Writable;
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
  await cmd("Emulation.setDeviceMetricsOverride", {
    width: 360,
    height: 780,
    mobile: true,
    deviceScaleFactor: 2,
  });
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
  return {
    cmd,
    evaluate,
    rendered,
    dir,
    get session() {
      return sid;
    },
    set session(value: string | undefined) {
      sid = value;
    },
  };
}
