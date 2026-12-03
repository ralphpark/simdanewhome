import { type Request, type RequestHandler, type Response, Router } from "express";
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
    handle(async (req, res) => res.json(await store.subscriptions.billSource(id(req)))),
  );
  router.get("/contracts", handle(async (_req, res) => res.json(await store.subscriptions.list())));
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
    handle(async (req, res) => res.json(await store.subscriptions.stop(id(req), staff(res), req.body))),
  );
  return router;
}
export function subscriptionBotRoutes(store: ErpStore, linked: (id: unknown) => Promise<ErpStaff>) {
  const router = Router();
  router.get(
    "/find_subscriptions",
    handle(async (req, res) => {
      await linked(req.get("X-ERP-Slack-User-Id"));
      const { q, page } = z.object({
        q: z.string().max(100).optional(),
        page: z.coerce.number().int().min(1).max(50000).default(1),
      }).strict().parse(req.query);
      res.json(await store.subscriptions.toolRows(q, (page - 1) * 20, 20));
    }),
  );
  router.post(
    "/subscription-notices/claim",
    handle(async (_req, res) => res.json({ notice: await store.subscriptions.claimNotice() })),
  );
  router.post(
    "/subscription-notices/:id/result",
    handle(async (req, res) => {
      const { state } = z.object({ state: z.enum(["sent", "off", "review", "pending"]) }).strict().parse(req.body);
      await store.subscriptions.finishNotice(uuid.parse(req.params.id), state);
      res.json({ ok: true });
    }),
  );
  return router;
}
