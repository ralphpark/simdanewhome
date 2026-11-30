// 99 서버 전용. 토큰은 프로세스 메모리에만 보관한다.
import { randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import type { HubEnvironment, HubResult } from "../../shared/erp-payple";

const hosts = { test: "https://demohub.payple.kr", live: "https://hub.payple.kr" };
const amount = z.union([z.number(), z.string().regex(/^-?\d+$/).transform(Number)]).pipe(
  z.number().int().safe(),
);
const balance = z.object({
  remain_amt: amount,
  total_account_amt: amount.refine((n) => n >= 0),
  total_transfer_amt: amount.refine((n) => n >= 0),
  api_tran_dtm: z.union([z.number(), z.string()]),
});
const token = z.object({
  access_token: z.string().min(1),
  token_type: z.literal("Bearer"),
  expires_in: z.union([z.literal(60), z.literal("60")]),
});
class HubError extends Error {
  constructor(code: string, readonly expired = false) {
    super(code);
  }
}
function providerTime(value: string | number) {
  const raw = String(value);
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{3})$/.exec(raw);
  const ms = m
    ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}+09:00`)
    : /^\d{13}$/.test(raw)
    ? Number(raw)
    : NaN;
  if (!Number.isFinite(ms)) throw new HubError("INVALID_RESPONSE");
  return new Date(ms).toISOString();
}
export function createHub(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch, now = Date.now) {
  const configured = env.PAYPLE_HUB_ENV;
  const environment: HubEnvironment | null = configured === "test" || configured === "live"
    ? configured
    : null;
  const credentials = { cst_id: env.PAYPLE_HUB_CST_ID?.trim(), custKey: env.PAYPLE_HUB_CUST_KEY?.trim() };
  let cached: { value: string; expires: number } | undefined;
  async function post(
    path: "/oauth/token" | "/account/remain",
    body: object,
    expected: string,
    bearer?: string,
  ) {
    if (!environment) throw new HubError("CONFIG_ERROR");
    const response = await fetcher(hosts[environment] + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
        ...(bearer && { Authorization: "Bearer " + bearer }),
      },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.result !== expected) {
      const code = typeof data?.result === "string" && /^[A-Z]\d{4}$/.test(data.result) &&
          !["A0000", "T0000"].includes(data.result)
        ? data.result
        : !response.ok
        ? "HTTP_" + response.status
        : "INVALID_RESPONSE";
      const expired = response.status === 401 ||
        response.headers.get("www-authenticate")?.includes("invalid_token") ||
        /Token.*expir|토큰.*만료/i.test(String(data?.result_msg ?? data?.message ?? ""));
      throw new HubError(code, !!expired);
    }
    return data;
  }
  async function obtainToken() {
    const data = token.parse(
      await post("/oauth/token", {
        ...credentials,
        code: String.fromCharCode(65 + randomInt(26)) + randomInt(10) + randomBytes(4).toString("hex"),
      }, "T0000"),
    );
    return { value: data.access_token, expires: now() + (Number(data.expires_in) - 10) * 1000 };
  }
  async function remaining() {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!cached || now() >= cached.expires) cached = await obtainToken();
      try {
        if (now() >= cached.expires) throw new HubError("TOKEN_EXPIRED", true);
        return balance.parse(await post("/account/remain", credentials, "A0000", cached.value));
      } catch (e) {
        if (attempt === 1 || !(e instanceof HubError) || (!e.expired && now() < cached.expires)) throw e;
        cached = undefined;
      }
    }
    throw new HubError("TOKEN_EXPIRED");
  }
  async function read(): Promise<HubResult> {
    const start = now(), startedAt = new Date(start).toISOString();
    try {
      if (!environment) throw new HubError("CONFIG_ERROR");
      if (!credentials.cst_id || !credentials.custKey) throw new HubError("NOT_CONNECTED");
      const data = await remaining();
      return {
        ok: true,
        code: "A0000",
        balance: data.remain_amt,
        settled: data.total_account_amt,
        transferred: data.total_transfer_amt,
        asOf: providerTime(data.api_tran_dtm),
        startedAt,
        checkedAt: new Date(now()).toISOString(),
      };
    } catch (e) {
      cached = undefined;
      return {
        ok: false,
        code: e instanceof HubError
          ? e.message
          : e instanceof z.ZodError
          ? "INVALID_RESPONSE"
          : "NETWORK_ERROR",
        startedAt,
        checkedAt: new Date(now()).toISOString(),
      };
    }
  }
  return { environment, read };
}
