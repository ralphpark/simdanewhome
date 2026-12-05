import { type Request, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import {
  assetFilter,
  assetKinds,
  assetStates,
  createVisit,
  editVisit,
  newAsset,
  patchAsset,
  period,
  replaceAsset,
  slackVisitLookup,
  visitCommand,
  visitCommandObject,
  visitFilter,
  visitLabels,
} from "../../shared/erp-visits";
import { slackUserId } from "../../shared/erp-validation";
import type { ErpStaff } from "../../shared/erp-schema";
import type { ErpStore } from "./store";
import { csvLine } from "./crm";
import { holidayNotice } from "./visit-calendar";
import {plusDays} from "../../shared/erp-subscriptions";
import {intakeError} from "./intake-log";
import { conflict } from "./billing-domain";
const uuid = z.string().uuid();
const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    void fn(req, res).catch(next);
  };
function csv(res: Response, name: string, rows: (string | number | null)[][]) {
  return res.attachment(name + ".csv").type("text/csv; charset=utf-8").send(
    "\uFEFF" + rows.map(csvLine).join(""),
  );
}
export function visitRoutes(store: ErpStore) {
  const r = Router(), v = store.visits;
  r.get("/visits/options", handle(async (_, res) => res.json(await v.options(res.locals.erpStaff))));
  r.get(
    ["/visits", "/visits/export.csv"],
    handle(async (req, res) => {
      const filter = visitFilter.parse(req.query), rows = await v.list(res.locals.erpStaff, filter);
      if (req.path.endsWith(".csv")) {
        await v.logExport(res.locals.erpStaff, "visits", rows.length);
        return csv(res, "visits", [
          ["번호", "날짜", "현장", "담당", "시작", "종료", "상태"],
          ...rows.map(
            (r) => [r.id, r.dueOn, r.site, r.staffName, r.startsAt, r.endsAt, visitLabels[r.state]],
          ),
        ]);
      }
      const from=plusDays(filter.from,-42),days=filter.bucket==="range"?await store.visitGeneration.calendar(from,filter.to):{};
      return res.json({items:rows.map(row=>({...row,...(row.nominalOn&&row.dueOn&&filter.bucket==="range"&&{holiday:holidayNotice(row.dueOn,days,from)})})),
        holidays:Object.fromEntries(Object.entries(days).filter(([day])=>day>=filter.from)),today:v.today()});
    }),
  );
  r.get(
    "/visits/:id",
    handle(async(req,res)=>{
      const row=await v.detail(res.locals.erpStaff,uuid.parse(req.params.id));
      const from=row.dueOn&&plusDays(row.dueOn,-42);
      const holiday=row.nominalOn && row.dueOn && from ? holidayNotice(row.dueOn,await store.visitGeneration.calendar(from,plusDays(row.dueOn,1)),from):null;
      return res.json({...row,holiday});
    }),
  );
  r.post(
    "/visits",
    handle(async (req, res) => res.json(await v.create(res.locals.erpStaff.id, createVisit.parse(req.body)))),
  );
  r.patch(
    "/visits/:id",
    handle(async(req,res)=>{
      const me=res.locals.erpStaff.id,id=uuid.parse(req.params.id),cmd=editVisit.parse(req.body);
      const row=await v.change(me,id,cmd);
      if(cmd.action!=="complete")return res.json(row);
      try{return res.json({...row,next:await store.visitGeneration.afterComplete(me,id)});}
      catch(e){console.warn("[ERP 완료 후 방문 보충 대기]",intakeError(e));return res.json({...row,next:{id:null,day:null,message:"다음 방문 계산 대기"}});}
    }),
  );
  const base = "/sites/:siteId/assets",
    site = (req: Request) => uuid.parse(req.params.siteId),
    id = (req: Request) => uuid.parse(req.params.id);
  r.get(
    [base, base + "/export.csv"],
    handle(async (req, res) => {
      const data = await v.assets(res.locals.erpStaff, site(req), assetFilter.parse(req.query));
      if (req.path.endsWith(".csv")) {
        await v.logExport(res.locals.erpStaff, "assets", data.items.length);
        return csv(res, "site-assets", [
          ["번호", "이름", "종류", "수량", "설치일", "상태"],
          ...data.items.map(
            (a) => [a.id, a.name, assetKinds[a.kind], a.quantity, a.installedOn, assetStates[a.state]],
          ),
        ]);
      }
      return res.json(data);
    }),
  );
  r.post(
    base,
    handle(async (req, res) =>
      res.json(await v.addAsset(res.locals.erpStaff, site(req), newAsset.parse(req.body)))
    ),
  );
  r.patch(
    base + "/:id",
    handle(async (req, res) =>
      res.json(await v.changeAsset(res.locals.erpStaff, site(req), id(req), patchAsset.parse(req.body)))
    ),
  );
  r.post(
    base + "/:id/retire",
    handle(async (req, res) =>
      res.json(
        await v.changeAsset(
          res.locals.erpStaff,
          site(req),
          id(req),
          z.object({ expectedVersion: z.number().int().positive() }).strict().parse(req.body),
        ),
      )
    ),
  );
  r.post(
    base + "/:id/replace",
    handle(async (req, res) =>
      res.json(await v.replace(res.locals.erpStaff, site(req), id(req), replaceAsset.parse(req.body)))
    ),
  );
  return r;
}
export function visitBotRoutes(store: ErpStore, linked: (user: unknown) => Promise<ErpStaff>) {
  const r = Router(),
    v = store.visits,
    dm = store.visitReminders,
    id = (req: Request) => uuid.parse(req.params.id),
    attempt = z.number().int().positive();
  r.get(
    "/find_visits",
    handle(async (req, res) => {
      const me = await linked(req.get("X-ERP-Slack-User-Id"));
      const f = z.object({
        period: period.default("today"),
        assignedTo: uuid.optional(),
        page: z.coerce.number().int().min(1).max(50000).default(1),
      }).strict().parse(req.query);
      return res.json(await v.toolRows(me, f.period, (f.page - 1) * 20, 20, undefined, f.assignedTo));
    }),
  );
  r.post(
    "/visit-preview",
    handle(async (req, res) => {
      const { slackUserId: user, ...raw } = z.object({ slackUserId }).passthrough().parse(req.body),
        me = await linked(user);
      const { siteName, ...data } = slackVisitLookup.parse(raw);
      let siteId = data.siteId;
      if (!siteId) {
        const matches = (await v.options(me)).sites.filter((s) =>
          s.name === siteName || s.client + " · " + s.name === siteName
        );
        if (matches.length !== 1) {
          throw conflict("담당 현장의 정확한 거래처명 · 현장명 또는 ERP 현장 번호를 확인해 주세요.");
        }
        siteId = matches[0].id;
      }
      return res.json({
        ...await v.preview(me, visitCommand.parse({ ...data, siteId })),
        siteId,
        staffId: me.id,
      });
    }),
  );
  r.post(
    "/create_visit",
    handle(async (req, res) => {
      const { slackUserId: user, expectedStaffId, fingerprint, ...data } = visitCommandObject.extend({
          slackUserId,
          expectedStaffId: uuid,
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        }).parse(req.body),
        me = await linked(user);
      if (me.id !== expectedStaffId) throw conflict("직원 연결이 변경되었습니다.");
      await v.create(me.id, visitCommand.parse(data), user, fingerprint);
      return res.json({ success: true });
    }),
  );
  r.post("/visit-notices/claim", handle(async (_, res) => res.json({ notice: await dm.claim() })));
  r.post(
    "/visit-notices/:id/ready",
    handle(async (req, res) => {
      const b = z.object({ attempt, user: slackUserId }).strict().parse(req.body);
      return res.json({ count: await dm.ready(id(req), b.attempt, b.user) });
    }),
  );
  r.post(
    "/visit-notices/:id/result",
    handle(async (req, res) => {
      const b = z.object({ attempt, state: z.enum(["sent", "review", "off", "pending"]) }).strict().parse(
        req.body,
      );
      await dm.finish(id(req), b.attempt, b.state);
      return res.json({ ok: true });
    }),
  );
  return r;
}
