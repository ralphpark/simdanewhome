import { visitHandler as call } from "./visit-routes";
import { type Request, Router } from "express";
import { z } from "zod";
import { closedDayInput, reviewToken, ruleConfirmation, ruleInput } from "../../shared/erp-visit-rules";
import { activityNoteInput } from "../../shared/erp-validation";
import type { ErpStore } from "./store";
import { denied } from "./billing-domain";
const id = z.string().uuid();
export function visitRuleRoutes(store: ErpStore) {
  const r = Router(),
    srv = store.visitGeneration,
    base = "/contracts/:id/visit-rule",
    contract = (req: Request) => id.parse(req.params.id);
  r.get(base, call(async (req, res) => res.json(await srv.info(contract(req), res.locals.erpStaff))));
  r.post(
    base + "/fill",
    call(async (req, res) => res.json(await srv.retry(contract(req), res.locals.erpStaff.id))),
  );
  r.post(
    base + "/preview",
    call(async (req, res) =>
      res.json(await srv.preview(contract(req), res.locals.erpStaff.id, ruleInput.parse(req.body)))
    ),
  );
  r.post(
    base + "/confirm",
    call(async (req, res) => {
      const b = ruleConfirmation.parse(req.body);
      return res.json(await srv.confirm(contract(req), res.locals.erpStaff.id, b.rule, b.preview));
    }),
  );
  r.post(
    base + "/link",
    call(async (req, res) => {
      const b = z.object({
        visitId: id,
        version: z.number().int().positive(),
        key: z.string().max(32),
        separate: reviewToken.optional(),
        reason: activityNoteInput.pipe(z.string().max(500)),
      }).strict().parse(req.body);
      return res.json(
        await srv.linkExisting(
          contract(req),
          res.locals.erpStaff.id,
          b.visitId,
          b.version,
          b.key,
          b.reason,
          b.separate,
        ),
      );
    }),
  );
  r.post(
    base + "/keep",
    call(async (req, res) => {
      const b = z.object({
        visitId: id,
        version: z.number().int().positive(),
        reason: activityNoteInput.pipe(z.string().max(500)),
      }).strict().parse(req.body);
      return res.json(await srv.keep(contract(req), b.visitId, res.locals.erpStaff.id, b.version, b.reason));
    }),
  );
  r.get(
    "/visit-closed-days",
    call(async (_, res) => {
      if (res.locals.erpStaff.role !== "owner") throw denied();
      return res.json(await srv.closedDays());
    }),
  );
  r.post(
    "/visit-closed-days",
    call(async (req, res) => {
      const d = closedDayInput.parse(req.body);
      return res.json(await srv.changeClosed(res.locals.erpStaff.id, d.day, d.name));
    }),
  );
  r.delete(
    "/visit-closed-days/:day",
    call(async (req, res) =>
      res.json(await srv.changeClosed(res.locals.erpStaff.id, z.string().date().parse(req.params.day), null))
    ),
  );
  return r;
}
