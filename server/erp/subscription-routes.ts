import { type Request, type RequestHandler, type Response, Router } from "express";
import { intakeError, fieldSchemaPending } from "./intake-log";
import {contractStop} from "../../shared/erp-subscriptions";
import { csvLine } from "./crm";
import { publicLabel, publicText } from "../../shared/erp-validation";
import { z } from "zod";
import type { ErpStore } from "./store";
import type { ErpStaff } from "../../shared/erp-schema";
const uuid = z.string().uuid();
const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  void fn(req, res).catch(next);
};
export function subscriptionRoutes(store: ErpStore) {
  const router = Router(),
    id = (req: Request) => uuid.parse(req.params.id),
    staff = (res: Response) => String(res.locals.erpStaff.id);
  router.get(
    "/bills/:id/contract-source",
    handle(async (req, res) => res.json(await store.subscriptions.billSource(id(req), res.locals.erpStaff))),
  );
  router.get(
    "/contracts",
    handle(async (_req, res) => res.json(await store.subscriptions.list(res.locals.erpStaff))),
  );
  router.get(
    "/contracts/export.csv",
    handle(async (req, res) => {
      const kind = z.enum(["monthly", "once"]).optional().parse(req.query.kind);
      const rows = (await store.subscriptions.list(res.locals.erpStaff)).filter((v) =>
        !kind || v.kind === kind
      );
      res.attachment("contracts.csv").type("text/csv; charset=utf-8").set("Cache-Control", "no-store").send(
        "\uFEFF" +
          csvLine([
            "견적 번호",
            "계약명",
            "거래처",
            "현장",
            "종류",
            "상태",
            "월 합계(원)",
            "시작일",
            "종료일",
          ]) +
          rows.map((v) =>
            csvLine([
              v.number,
              publicText(v.title),
              publicLabel(v.client),
              v.site && publicLabel(v.site),
              v.kind === "monthly" ? "정기관리" : "단건",
              v.status,
              v.monthlyTotal,
              v.startOn,
              v.endOn,
            ])
          ).join(""),
      );
    }),
  );
  router.get(
    "/contracts/:id",
    handle(async (req, res) => res.json(await store.subscriptions.detail(id(req), staff(res)))),
  );
  router.post(
    "/contracts/:id/activate",
    handle(async (req, res) => res.json(await store.subscriptions.activate(id(req), staff(res)))),
  );
  router.post(
    "/contracts/:id/bill-drafts",
    handle(async (req, res) => res.json(await store.subscriptions.makeDraft(id(req), staff(res), req.body))),
  );
  router.post(
    "/contracts/:id/end",
    handle(async (req,res)=>{
      const cmd=contractStop.parse(req.body),contract=id(req),result=await store.subscriptions.stop(contract,staff(res),cmd);
      try{await store.visitGeneration.afterStop(contract,cmd.replacementId);}catch(e){const pending=fieldSchemaPending(e);if(!pending)console.warn("[ERP 계약 방문 대조 대기]",intakeError(e));res.set("X-ERP-Visit-Sync",pending?"pending":"failed");}
      return res.json(result);
    }),
  );
  return router;
}
export function subscriptionBotRoutes(store: ErpStore, linked: (id: unknown) => Promise<ErpStaff>) {
  const router = Router();
  router.get(
    "/find_subscriptions",
    handle(async (req, res) => {
      const staff = await linked(req.get("X-ERP-Slack-User-Id"));
      const { q, page } = z.object({
        q: z.string().max(100).optional(),
        page: z.coerce.number().int().min(1).max(50000).default(1),
      }).strict().parse(req.query);
      res.json(await store.subscriptions.toolRows(staff, q, (page - 1) * 20, 20));
    }),
  );
  router.post(
    "/subscription-notices/claim",
    handle(async (_req, res) => res.json({ notice: await store.subscriptions.claimNotice() })),
  );
  router.post(
    "/subscription-notices/:id/result",
    handle(async (req, res) => {
      const { state, attempt } = z.object({
        attempt: z.number().int().min(1).max(4),
        state: z.enum(["sent", "off", "review", "pending"]),
      }).strict().parse(req.body);
      await store.subscriptions.finishNotice(uuid.parse(req.params.id), attempt, state);
      res.json({ ok: true });
    }),
  );
  return router;
}
