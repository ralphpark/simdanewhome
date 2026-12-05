import { Router } from "express";
import { z } from "zod";
import { channelLabels, requestLabels, requestStates } from "../../shared/erp-requests";
import type { ErpStore } from "./store";
import { csv, visitHandler as handle } from "./visit-routes";
export function serviceRequestRoutes(store: ErpStore) {
  const r = Router(), svc = store.requests, base = "/service-requests", uuid = z.string().uuid();
  r.get(
    "/visits/:id/service-requests",
    handle(async (req, res) => res.json(await svc.forVisit(uuid.parse(req.params.id), res.locals.erpStaff))),
  );
  r.get(base + "/sources", handle(async (_req, res) => res.json(await svc.sources(res.locals.erpStaff))));
  r.get(
    [base, base + "/export.csv"],
    handle(async (req, res) => {
      const me = res.locals.erpStaff, state = z.enum(requestStates).optional().parse(req.query.state);
      const rows = await svc.list(me, state, req.query.urgent === "1");
      if (req.path.endsWith(".csv")) {
        await svc.log(me.id, "CSV 내보내기");
        return csv(res, "service-requests", [
          ["접수 번호", "현장", "상태", "접수 시각", "경로", "담당"],
          ...rows.map(
            (x) => [x.id, x.site, requestLabels[x.state], x.receivedAt, channelLabels[x.channel], x.staff],
          ),
        ]);
      }
      res.json(rows);
    }),
  );
  r.post(base, handle(async (req, res) => res.json(await svc.create(res.locals.erpStaff.id, req.body))));
  r.get(
    base + "/:id",
    handle(async (req, res) => res.json(await svc.detail(uuid.parse(req.params.id), res.locals.erpStaff.id))),
  );
  r.post(
    base + "/:id",
    handle(async (req, res) =>
      res.json(await svc.change(uuid.parse(req.params.id), res.locals.erpStaff.id, req.body))
    ),
  );
  r.get(
    "/surveys/export.csv",
    handle(async (_req, res) => {
      const d = await store.surveys.dashboard(res.locals.erpStaff.id, undefined, true);
      return csv(res, "survey-summary", [["응답 수", "평균 별점", "메일 접수 미확인"], [
        d.responses,
        d.average ?? "응답 없음",
        d.unconfirmed,
      ]]);
    }),
  );
  r.get(
    ["/surveys", "/surveys/:id"],
    handle(async (req, res) =>
      res.json(await store.surveys.dashboard(res.locals.erpStaff.id, uuid.optional().parse(req.params.id)))
    ),
  );
  r.post(
    "/surveys/manage",
    handle(async (req, res) => {
      await store.surveys.manage(res.locals.erpStaff.id, req.body);
      res.json({ saved: true });
    }),
  );
  return r;
}
