import { createHash, timingSafeEqual } from "node:crypto";
import type { Express, RequestHandler } from "express";
import type { CrmService } from "./crm";
import { intakeError, fieldSchemaPending } from "./intake-log";
import { ErpStoreError } from "./error";
import { SyncConfigurationError, syncTaxInvoices } from "./tax-invoice-sync";

function matches(actual?: string, expected?: string) {
  if (!expected || !actual) return false;
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(actual), digest(expected));
}

export function registerTaxInvoiceRoutes(
  app: Express,
  sync = syncTaxInvoices,
  env = process.env,
  erpSync?: () => ReturnType<typeof syncTaxInvoices>,
  reconcileCrm?: CrmService["reconcile"],
  maintainSignatures?: () => Promise<void>,
  syncSubscriptions?: () => Promise<{locked:boolean;processed:number;drafts:number;failed:number}>,
  maintainDrive?: () => Promise<void>,
  generateVisits?: (deadline:number) => Promise<{locked:boolean;processed:number;created:number;failed:number;remaining:number}>,
  maintainReports?:()=>Promise<void>,
) {
  let running: ReturnType<typeof sync> | undefined;
  const path = "/api/erp/tax-invoices/sync";
  const authorized = (handler: RequestHandler): RequestHandler => (req, res, next) => {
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
    return handler(req, res, next);
  };
  if (syncSubscriptions) app.get("/api/erp/subscriptions/sync", async (req,res) => {
    res.set("Cache-Control","no-store");
    if(req.method!=="GET")return res.status(405).end();
    if(!matches(req.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1],env.CRON_SECRET))
      return res.status(401).json({message:"크론 인증이 필요합니다."});
    const deadline=Date.now()+20000;
    try {
      const result=await syncSubscriptions();
      if(generateVisits && Date.now()<deadline){
        try {
          const visits=await generateVisits(deadline);
          res.set("X-ERP-Visit-Sync",JSON.stringify(visits));
        }catch(error){
          const pending = fieldSchemaPending(error);
          res.set("X-ERP-Visit-Sync",pending ? "pending" : "failed");
          if (!pending) console.warn("[ERP 방문 동기화 대기]", intakeError(error));
        }
      }else if(generateVisits)res.set("X-ERP-Visit-Sync","pending");
      res.json(result);
    }
    catch {res.status(503).json({message:"구독 청구 대조를 다시 실행해 주세요."});}
  });
  if (maintainSignatures) {
    app.get("/api/erp/signature-maintenance", authorized(async (_req, res) => {
      try {
        const [sign, drive, reports] = await Promise.allSettled([maintainSignatures(), maintainDrive?.(),maintainReports?.()]);
        if(reports.status==="rejected" && !fieldSchemaPending(reports.reason))console.warn("[ERP 보고서 보관 확인]",intakeError(reports.reason).name);
        if (drive.status === "rejected") console.warn("[드라이브 유지 작업]", intakeError(drive.reason).name);
        if (sign.status === "rejected") throw sign.reason;
        res.json({ ok: true, ...(drive.status === "rejected" && {drivePending:true}) });
      } catch {
        res.status(503).json({ message: "서명 송달 원장을 다시 확인해 주세요." });
      }
    }));
  }
  if (reconcileCrm) {
    let job: { done: ReturnType<typeof reconcileCrm>; deadline: number } | undefined;
    const reconcile: RequestHandler = async (_req, res) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!job) {
          const deadline = Date.now() + 20_000;
          job = {
            deadline,
            done: reconcileCrm(deadline).finally(() => {
              job = undefined;
            }),
          };
        }
        const expired = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(0, job!.deadline - Date.now()));
        });
        const result = await Promise.race([job.done, expired]);
        if (!result) {
          console.warn("[CRM 접수 대조 종료]", { name: "TimeoutError" });
          res.status(503).json({
            timedOut: true,
            message: "대조 시간을 넘었습니다. 남은 접수는 다음 대조에서 확인합니다.",
          });
          return;
        }
        if (result.failed || result.failedSources || result.timedOut) {
          console.warn("[CRM 접수 대조 결과]", result);
        }
        res.json(result);
      } catch (error) {
        console.warn("[CRM 접수 대조 실패]", intakeError(error));
        res.status(502).json({ message: "홈페이지 접수를 대조하지 못했습니다." });
      } finally {
        clearTimeout(timer);
      }
    };
    app.get("/api/erp/crm/reconcile", authorized(reconcile));
    app.post("/api/erp/crm/reconcile", authorized(reconcile));
  }
  const handle: RequestHandler = async (_req, res) => {
    // Keep the legacy cron active until the explicit cutover. Unknown settings fail closed.
    const mode = env.ERP_TAX_ISSUE_MODE ?? "notion";
    if (mode === "off") return res.json({ mode, message: "계산서 발행이 꺼져 있습니다." });
    const selected = mode === "notion" ? sync : mode === "erp" ? erpSync : undefined;
    if (!selected) return res.status(503).json({ message: "계산서 발행 설정을 확인해 주세요." });
    try {
      running ??= selected().finally(() => {
        running = undefined;
      });
      const result = await running;
      return res.json(result);
    } catch (error) {
      if (error instanceof SyncConfigurationError || error instanceof ErpStoreError && error.status === 503) {
        return res.status(503).json({ message: error.message });
      }
      console.error("[erp-sync]", error instanceof Error ? error.name : "동기화 오류");
      return res.status(502).json({ message: "노션 또는 볼타와 동기화하지 못했습니다. 다시 시도하세요." });
    }
  };
  app.get(path, authorized(handle));
  app.post(path, authorized(handle));
}
