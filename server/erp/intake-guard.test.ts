import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import type { Express, RequestHandler } from "express";
import { apiLogger } from "../api-logging";
import { intakeGuard } from "./intake-guard";
import { registerTaxInvoiceRoutes } from "./routes";

function response() {
  return {
    code: 200,
    body: undefined as any,
    headers: {} as Record<string, string>,
    status(code: number) {
      this.code = code;
      return this;
    },
    set(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    end() {},
  };
}

test("두 공개 POST는 같은 IP 한도를 사용하고 허니팟 접수는 원본·메일·CRM 처리 전에 끝난다", async () => {
  const calls: string[] = [], stored: string[] = [];
  const handle = intakeGuard(async (ip) => {
    calls.push(ip);
    return calls.filter((v) => v === ip).length <= 10;
  });
  const payload = {
    name: "고객",
    email: "example@example.invalid",
    phone: "01012345678",
    consultationType: "other",
    preferredDate: "2026-12-04",
    preferredTime: "12:00",
    message: "정원 상담",
    companyName: "회사",
    contactName: "담당",
    proposalContent: "본관 사무실의 정원 관리를 위한 방문 상담을 요청드립니다.",
  };
  async function send(path: string, ip: string, website?: string) {
    const res = response();
    await handle(
      {
        path,
        ip,
        headers: { "x-forwarded-for": "203.0.113.93" },
        body: { ...payload, companyWebsite: website },
      } as never,
      res as never,
      () => {
        stored.push(path);
        res.json({ id: "정상 접수" });
      },
    );
    return res;
  }
  for (const path of ["/api/bookings", "/api/b2b-proposals"]) {
    const res = await send(path, "192.0.2.1", "작성됨");
    assert.equal(res.code, 200);
    assert.equal(res.body.status, "pending");
    assert.ok(res.body.id && res.body.createdAt);
    assert.equal(res.body.email, payload.email);
    assert.ok(!("companyWebsite" in res.body));
    assert.ok(path.endsWith("bookings") ? "aiRecommendation" in res.body : "attachmentUrl" in res.body);
  }
  assert.equal(stored.length, 0);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 10; i++) {
    assert.equal(
      (await send(i % 2 ? "/api/bookings" : "/api/b2b-proposals", "::ffff:192.0.2.1", "")).code,
      200,
    );
  }
  const limited = await send("/api/bookings", "192.0.2.1");
  assert.equal(limited.code, 429);
  assert.equal(limited.headers["Retry-After"], "60");
  assert.equal((await send("/api/b2b-proposals", "192.0.2.2")).code, 200);
  assert.equal(stored.length, 11);
  assert.ok(!calls.includes("203.0.113.93"));
});

test("별도 접수 크론이 지연·실패해도 계산서 응답이 독립적이고 대조는 인증·시간 상한을 적용한다", async (t) => {
  const paths = new Map<string, RequestHandler>();
  const app = {
    get: (p: string, h: RequestHandler) => paths.set(p, h),
    post: () => {},
  } as unknown as Express;
  const logs = t.mock.method(console, "warn", () => {});
  let release!: () => void, started = 0;
  const gate = new Promise<void>((ok) => {
    release = ok;
  });
  const env = { CRON_SECRET: "fixture", ERP_TAX_ISSUE_MODE: "off" };
  registerTaxInvoiceRoutes(app, undefined, env, undefined, async (deadline) => {
    started++;
    assert.ok(deadline && deadline > Date.now() && deadline <= Date.now() + 20_000);
    await gate;
    throw Object.assign(Error("숨긴 본문 customer@example.invalid"), { code: "ETIMEDOUT" });
  });
  async function get(path: string, authorized = true, method = "GET") {
    const res = response();
    await paths.get("/api/erp/" + path)!(
      {
        method,
        get: (k: string) => k === "Authorization" && authorized ? "Bearer fixture" : undefined,
      } as never,
      res as never,
      () => {},
    );
    return res;
  }
  assert.equal((await get("crm/reconcile", false)).code, 401);
  assert.equal((await get("crm/reconcile", true, "HEAD")).code, 405);
  assert.equal((await get("tax-invoices/sync")).body.mode, "off");
  assert.equal(started, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = get("crm/reconcile"), b = get("crm/reconcile");
  try {
    const result = await Promise.race([
      get("tax-invoices/sync"),
      new Promise<undefined>((ok) => setImmediate(ok)),
    ]);
    assert.equal(result?.body.mode, "off");
    assert.equal(started, 1);
    t.mock.timers.tick(20_000);
    const timed = await Promise.all([a, b]);
    assert.ok(timed.every((r) => r.code === 503 && r.body.timedOut === true));
  } finally {
    release();
  }
  await new Promise<void>((ok) => setImmediate(ok));
  assert.equal((await get("crm/reconcile")).code, 502);
  assert.deepEqual(logs.mock.calls.at(-1)?.arguments.at(-1), { name: "Error", code: "ETIMEDOUT" });
});

test("SMTP가 꺼져 있어도 예약 이메일·수신자 이름을 로그에 남기지 않는다", () => {
  const script = `
    import { sendBookingConfirmation } from "./server/email.ts";
    await sendBookingConfirmation({ id:"fixture",name:"비공개이름",email:"private@example.invalid",
      consultationType:"other",preferredDate:new Date(),preferredTime:"11:00",createdAt:new Date() });
  `;
  const log = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    env: { ...process.env, SMTP_HOST: "" },
    encoding: "utf8",
  });
  assert.match(log, /SMTP_NOT_CONFIGURED/);
  assert.doesNotMatch(log, /비공개이름|private@example|상담 예약 접수/);
});

test("공개 접수 응답 로그는 경로와 상태를 남기고 본문을 가린다", () => {
  const lines: string[] = [];
  for (const path of ["/api/bookings", "/api/b2b-proposals"]) {
    let finish = () => {};
    const res = {
      statusCode: 200,
      json: () => res,
      on: (_event: string, fn: () => void) => {
        finish = fn;
      },
    };
    apiLogger((line) => lines.push(line))({ path, method: "POST" } as never, res as never, () => {});
    (res.json as Function)({ email: "private@example.invalid", name: "비공개이름" });
    finish();
  }
  assert.ok(lines.every((line) => /^POST \/api\/[^ ]+ 200 in \d+ms$/.test(line)));
  assert.equal(lines.length, 2);
});
