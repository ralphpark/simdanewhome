import { ErpStoreError } from "./error";
import { type Request, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import {
  activityCommand,
  crmCommand,
  crmVersion,
  editOpportunity,
  editTask,
  finishTask,
  newOpportunity,
  newTask,
  opportunitiesFilter,
  stageChange,
  tasksFilter,
} from "../../shared/erp-crm";
import { recordNameInput, slackUserId } from "../../shared/erp-validation";
import type { ErpStaff } from "../../shared/erp-schema";
import type { ErpStore } from "./store";
const uuid = z.string().uuid();
const version = z.object({ expectedVersion: crmVersion }).strict();
const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    fn(req, res).catch(next);
  };
export function crmWebRoutes(store: ErpStore) {
  const r = Router(), crm = store.crm;
  for (const kind of ["opportunities", "tasks"] as const) {
    r.get(
      "/" + kind + "/export",
      handle(async (req, res) => {
        const filters = (kind === "tasks" ? tasksFilter : opportunitiesFilter).parse(req.query);
        res.attachment(kind + ".csv").type("text/csv; charset=utf-8");
        await crm.export(res.locals.erpStaff.id, kind, filters, (chunk) => res.write(chunk));
        res.end();
      }),
    );
  }
  r.get(
    "/opportunities",
    handle(async (req, res) => res.json(await crm.cards(opportunitiesFilter.parse(req.query)))),
  );
  r.get(
    "/opportunities/:id",
    handle(async (req, res) => res.json(await crm.detail(uuid.parse(req.params.id)))),
  );
  r.post(
    "/opportunities",
    handle(async (req, res) =>
      res.json(await crm.create(res.locals.erpStaff.id, newOpportunity.parse(req.body)))
    ),
  );
  r.patch(
    "/opportunities/:id",
    handle(async (req, res) =>
      res.json(
        await crm.update(uuid.parse(req.params.id), res.locals.erpStaff.id, editOpportunity.parse(req.body)),
      )
    ),
  );
  r.post(
    "/opportunities/:id/stage",
    handle(async (req, res) =>
      res.json(await crm.move(uuid.parse(req.params.id), res.locals.erpStaff.id, stageChange.parse(req.body)))
    ),
  );
  for (const action of ["archive", "restore"]) {
    r.post(
      "/opportunities/:id/" + action,
      handle(async (req, res) =>
        res.json(
          await crm.archive(
            uuid.parse(req.params.id),
            res.locals.erpStaff.id,
            version.parse(req.body).expectedVersion,
            action === "archive",
          ),
        )
      ),
    );
  }
  r.post(
    "/opportunities/:id/client",
    handle(async (req, res) => {
      const { name, expectedVersion, createDespiteMatch } = version.extend({ name: recordNameInput, createDespiteMatch: z.boolean().optional() }).parse(req.body);
      res.json(
        await crm.quickClient(uuid.parse(req.params.id), res.locals.erpStaff.id, expectedVersion, name, createDespiteMatch),
      );
    }),
  );
  r.get(
    "/tasks/today",
    handle(async (req, res) => {
      const { scope } = z.object({ scope: z.enum(["mine", "all"]).default("mine") }).strict().parse(
        req.query,
      );
      const me = res.locals.erpStaff;
      res.json({
        ...await crm.today(scope === "all" ? undefined : me.id),
        reassign: me.role === "owner" ? await crm.reassignments() : [],
      });
    }),
  );
  r.get("/tasks", handle(async (req, res) => res.json(await crm.tasks(tasksFilter.parse(req.query)))));
  r.post(
    "/tasks",
    handle(async (req, res) => res.json(await crm.schedule(res.locals.erpStaff.id, newTask.parse(req.body)))),
  );
  r.patch(
    "/tasks/:id",
    handle(async (req, res) =>
      res.json(
        await crm.changeTask(
          uuid.parse(req.params.id),
          res.locals.erpStaff.id,
          editTask.parse(req.body),
          false,
        ),
      )
    ),
  );
  r.post(
    "/tasks/:id/complete",
    handle(async (req, res) =>
      res.json(
        await crm.changeTask(
          uuid.parse(req.params.id),
          res.locals.erpStaff.id,
          finishTask.parse(req.body),
          true,
        ),
      )
    ),
  );
  return r;
}
export function crmBotRoutes(store: ErpStore, linked: (value: unknown) => Promise<ErpStaff>) {
  const r = Router();
  for (const tool of ["find_opportunities", "find_tasks"] as const) {
    r.get(
      "/" + tool,
      handle(async (req, res) => {
        await linked(req.get("X-ERP-Slack-User-Id"));
        const { q, page } = z.object({
          q: opportunitiesFilter.shape.q,
          page: z.coerce.number().int().min(1).max(50000).default(1),
        }).strict().parse(req.query);
        res.json(await store.crm.toolRows(tool, q, (page - 1) * 20, 20));
      }),
    );
  }
  r.post(
    "/create_opportunity",
    handle(async (req, res) => {
      const { slackUserId: user, expectedStaffId, ...input } = crmCommand.extend({
        slackUserId,
        expectedStaffId: uuid,
      }).parse(req.body);
      const staff = await linked(user);
      if (staff.id !== expectedStaffId) {
        throw new ErpStoreError(409, "직원 연결이 바뀌었습니다. 새 제안을 받아 주세요.");
      }
      await store.crm.create(staff.id, input, user);
      res.json({ success: true });
    }),
  );
  r.post(
    "/schedule_activity",
    handle(async (req, res) => {
      const { slackUserId: user, expectedStaffId, ...input } = activityCommand.extend({
        slackUserId,
        expectedStaffId: uuid,
        expectedVersion: crmVersion,
      }).parse(req.body);
      const staff = await linked(user);
      if (staff.id !== expectedStaffId) {
        throw new ErpStoreError(409, "직원 연결이 바뀌었습니다. 새 제안을 받아 주세요.");
      }
      await store.crm.schedule(staff.id, input, user);
      res.json({ success: true });
    }),
  );
  return r;
}
