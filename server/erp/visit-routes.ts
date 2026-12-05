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
import { intakeError, fieldSchemaPending } from "./intake-log";
import { conflict } from "./billing-domain";
const uuid = z.string().uuid();
const preparing = { message: "현장 일정 준비 중입니다.", fields: { visits: "pending" } };
export const visitHandler =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    void fn(req, res).catch(error => {
      if (fieldSchemaPending(error)) {
        res.status(503).json(preparing);
      } else next(error);
    });
  };
export function csv(res: Response, name: string, rows: (string | number | null)[][]) {
  return res.attachment(name + ".csv").type("text/csv; charset=utf-8").send(
    "\uFEFF" + rows.map(csvLine).join(""),
  );
}
export function visitRoutes(store: ErpStore) {
  const r = Router(), v = store.visits;
  r.get("/visits/options", visitHandler(async (_, res) => {
    if (!await v.available()) return res.status(503).json(preparing);
    return res.json(await v.options(res.locals.erpStaff));
  }));
  r.get("/visits/today", visitHandler(async (_, res) => res.json(await v.todayLists(res.locals.erpStaff))));
  r.get(
    ["/visits", "/visits/export.csv"],
    visitHandler(async (req, res) => {
      const filter = visitFilter.parse(req.query), rows = await v.list(res.locals.erpStaff, filter);
      if (req.path.endsWith(".csv")) {
        const me = res.locals.erpStaff, bucket = {range:"기간", overdue:"지난 미완료", undated:"날짜 미정"}[filter.bucket];
        const summary = [bucket, filter.bucket === "range" && (filter.from + "~" + filter.to),
          filter.state && visitLabels[filter.state], filter.siteId && ("현장 " + filter.siteId),
          "담당 " + (me.role === "owner" ? filter.assignedTo ?? "전체" : me.id)].filter(Boolean).join(" · ");
        await v.logRead(me, "visit", "CSV 내보내기 · " + summary, rows.length);
        return csv(res, "visits", [
          ["번호", "날짜", "현장", "담당", "시작", "종료", "상태"],
          ...rows.map(
            (r) => [r.id, r.dueOn, r.site, r.staffName, r.startsAt, r.endsAt, visitLabels[r.state]],
          ),
        ]);
      }
      const today = v.today(), days = filter.bucket === "range" ? await store.visitGeneration.calendar(filter.from,filter.to) : {};
      return res.json({items:rows.map(row=>({...row,...(row.nominalOn&&row.dueOn&&filter.bucket==="range"&&{holiday:holidayNotice(row.dueOn,days,today)})})),
        holidays:Object.fromEntries(Object.entries(days).filter(([day])=>day>=filter.from)),today});
    }),
  );
  r.get(
    "/visits/:id",
    visitHandler(async(req,res)=>{
      const row=await v.detail(res.locals.erpStaff,uuid.parse(req.params.id));
      const holiday = row.nominalOn && row.dueOn
        ? holidayNotice(row.dueOn, await store.visitGeneration.calendar(row.dueOn, plusDays(row.dueOn, 1)), v.today()) : null;
      return res.json({...row,holiday});
    }),
  );
  r.post(
    "/visits",
    visitHandler(async (req, res) => res.json(await v.create(res.locals.erpStaff.id, createVisit.parse(req.body)))),
  );
  r.patch(
    "/visits/:id",
    visitHandler(async(req,res)=>{
      const me=res.locals.erpStaff.id,id=uuid.parse(req.params.id),cmd=editVisit.parse(req.body);
      if(cmd.action==="complete" && store.reports){
        try {await store.reports.info(id,me);throw conflict("방문 점검에서 완료해 주세요.");}
        catch(e){if(!fieldSchemaPending(e))throw e;}
      }
      const row=await v.change(me,id,cmd);
      if(cmd.action!=="complete")return res.json(row);
      try{return res.json({...row,next:await store.visitGeneration.afterComplete(me,id)});}
      catch(e){if(!fieldSchemaPending(e))console.warn("[ERP 완료 후 방문 보충 대기]",intakeError(e));return res.json({...row,next:{id:null,day:null,message:"다음 방문 계산 대기"}});}
    }),
  );
  const base = "/sites/:siteId/assets",
    site = (req: Request) => uuid.parse(req.params.siteId),
    id = (req: Request) => uuid.parse(req.params.id);
  r.get(
    [base, base + "/export.csv"],
    visitHandler(async (req, res) => {
      const filter = assetFilter.parse(req.query), siteId = site(req);
      const data = await v.assets(res.locals.erpStaff, siteId, filter);
      if (req.path.endsWith(".csv")) {
        const state = filter.state;
        await v.logRead(res.locals.erpStaff, "site_asset", "CSV 내보내기 · 현장 " + siteId + " · " + (state ? assetStates[state] : "전체 상태"), data.items.length);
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
    visitHandler(async (req, res) =>
      res.json(await v.addAsset(res.locals.erpStaff, site(req), newAsset.parse(req.body)))
    ),
  );
  r.patch(
    base + "/:id",
    visitHandler(async (req, res) =>
      res.json(await v.changeAsset(res.locals.erpStaff, site(req), id(req), patchAsset.parse(req.body)))
    ),
  );
  r.post(
    base + "/:id/retire",
    visitHandler(async (req, res) =>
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
    visitHandler(async (req, res) =>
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
    attempt = z.number().int().min(1).max(4);
  r.get("/find_service_requests",visitHandler(async(req,res)=>{
    const me=await linked(req.get("X-ERP-Slack-User-Id"));
    const {page}=z.object({page:z.coerce.number().int().min(1).max(50000).default(1)}).strict().parse(req.query);
    const result=await store.requests.toolRows(me,(page-1)*20,20);
    await store.requests.log(me.id,"Slack 고객 요청 조회 · "+result.items.length+"건");res.json(result);
  }));
  r.get(
    "/find_visits",
    visitHandler(async (req, res) => {
      const me = await linked(req.get("X-ERP-Slack-User-Id"));
      const f = z.object({
        period: period.default("today"),
        assignedTo: uuid.optional(),
        page: z.coerce.number().int().min(1).max(50000).default(1),
      }).strict().parse(req.query);
      const page = await v.toolRows(me, f.period, (f.page - 1) * 20, 20, undefined, f.assignedTo);
      await v.logRead(me, "visit", "Slack 방문 조회 · " + (f.period === "today" ? "오늘" : "이번 주"), page.items.length);
      return res.json(page);
    }),
  );
  r.post(
    "/visit-preview",
    visitHandler(async (req, res) => {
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
    visitHandler(async (req, res) => {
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
  r.post("/visit-notices/claim", visitHandler(async (_, res) => res.json({ notice: await dm.claim() })));
  r.post(
    "/visit-notices/:id/ready",
    visitHandler(async (req, res) => {
      const b = z.object({ attempt, user: slackUserId }).strict().parse(req.body);
      return res.json({ count: await dm.ready(id(req), b.attempt, b.user) });
    }),
  );
  r.post(
    "/visit-notices/:id/result",
    visitHandler(async (req, res) => {
      const b = z.object({ attempt, state: z.enum(["sent", "review", "off", "pending"]) }).strict().parse(
        req.body,
      );
      await dm.finish(id(req), b.attempt, b.state);
      return res.json({ ok: true });
    }),
  );
  return r;
}
