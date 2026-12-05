import { visitHandoff } from "../../shared/erp-visits";
import { z } from "zod";

export class ToolError extends Error {}
export class ErpApiError extends ToolError {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
export type ErpConfig = { baseUrl: string; token?: string; team?: string };
export function erpUrl(path: string, baseUrl = process.env.ERP_BASE_URL || "https://simda.kr") {
  const url = new URL(path, baseUrl);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  ) {
    throw new ToolError("ERP_BASE_URL은 HTTPS 주소여야 합니다.");
  }
  return url;
}
export function createErpRequest(fetchImpl: typeof fetch = fetch, erp?: ErpConfig) {
  return async (
    path: string,
    method: "GET" | "POST" | "PATCH",
    body?: object,
    params?: Record<string, string | number | boolean>,
    user?: string,
  ) => {
    const token = erp ? erp.token : process.env.ERP_BOT_TOKEN;
    if (!token?.trim()) throw new ToolError("ERP_BOT_TOKEN 설정이 필요합니다.");
    const url = erpUrl("/api/erp/bot/" + path, erp?.baseUrl);
    for (const [key, value] of Object.entries(params ?? {})) url.searchParams.set(key, String(value));
    return fetchImpl(url, {
      method,
      headers: {
        Authorization: "Bearer " + token,
        ...(erp?.team && { "X-ERP-Slack-Team-Id": erp.team }),
        ...(["clients","clients/summary","channels"].includes(path) && { "X-ERP-Read-Version": "staff-v1" }),
        ...(user && { "X-ERP-Slack-User-Id": user }),
        ...(body && { "Content-Type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  };
}
export async function checkedJson(response: Response) {
  if (!response.ok) {
    const error = z.object({ message: z.string(), fields: z.record(z.string()).optional() }).safeParse(
      await response.json().catch(() => null),
    );
    if (error.success && error.data.fields?.visitHandoff === "true") throw new ToolError(visitHandoff);
    const detail = error.success ? [error.data.message, ...Object.values(error.data.fields ?? {})].join(" ") : "";
    throw new ErpApiError(
      response.status,
      (`ERP 요청 오류 (HTTP ${response.status}) ` + detail).trim().slice(0, 500),
    );
  }
  return response.json();
}
