import { createHash, timingSafeEqual } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { ErpStoreError } from "./error";
import { syncTaxInvoices, SyncConfigurationError } from "./tax-invoice-sync";

function matches(actual?: string, expected?: string) {
  if (!expected || !actual) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function registerTaxInvoiceRoutes(app: Express, sync = syncTaxInvoices, env = process.env, erpSync?: () => ReturnType<typeof syncTaxInvoices>, reconcileCrm?:()=>Promise<void>) {
  let reconciling:Promise<void>|undefined;
  let running: ReturnType<typeof sync> | undefined;
  const path = "/api/erp/tax-invoices/sync";
  const handle: RequestHandler = async (req, res) => {
    res.set("Cache-Control", "no-store");
    // Express는 HEAD도 GET으로 라우팅한다. 단순 상태 점검으로 발행하지 않는다.
    if (req.method === "HEAD") return res.set("Allow", "GET, POST").status(405).end();
    const secret = req.get("x-erp-secret");
    const bearer = req.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1];
    if ((secret || bearer) && !env.ERP_SYNC_SECRET && !env.CRON_SECRET) {
      return res.status(503).json({ message: "ERP 동기화 인증 환경변수를 설정하세요." });
    }
    if (!matches(secret, env.ERP_SYNC_SECRET) && !matches(bearer, env.CRON_SECRET)) {
      return res.status(401).json({ message: "ERP 동기화 인증이 필요합니다." });
    }
    if(reconcileCrm) reconciling??=reconcileCrm().catch(()=>console.warn("[crm] 홈페이지 접수 대조 재시도 필요")).finally(()=>{reconciling=undefined;});
    const crm=reconciling;
    // Keep the legacy cron active until the explicit cutover. Unknown settings fail closed.
    const mode = env.ERP_TAX_ISSUE_MODE ?? "notion";
    if (mode === "off") {await crm;return res.json({mode,message:"계산서 발행이 꺼져 있습니다."});}
    const selected = mode === "notion" ? sync : mode === "erp" ? erpSync : undefined;
    if (!selected) {await crm;return res.status(503).json({message:"계산서 발행 설정을 확인해 주세요."});}
    try {
      running ??= selected().finally(() => { running = undefined; });
      const [result]=await Promise.all([running,crm]);
      return res.json(result);
    } catch (error) {
      await crm;
      if (error instanceof SyncConfigurationError || error instanceof ErpStoreError && error.status === 503) return res.status(503).json({ message: error.message });
      console.error("[erp-sync]", error instanceof Error ? error.name : "동기화 오류");
      return res.status(502).json({ message: "노션 또는 볼타와 동기화하지 못했습니다. 다시 시도하세요." });
    }
  };
  app.get(path, handle);
  app.post(path, handle);
}
