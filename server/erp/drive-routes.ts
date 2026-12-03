import { type RequestHandler, Router } from "express";
import { z } from "zod";
import { cleanErpText, safeNote } from "../../shared/erp-validation";
import { DriveService, targetType } from "./drive";
import { fileId } from "./drive-google";
import { ErpStoreError } from "./error";
const uuid = z.string().uuid();
const label = z.string().max(320).transform((s) => cleanErpText(s).trim()).pipe(z.string().min(1).max(80)).pipe(
  safeNote,
);
export const pickerFrameHeaders: RequestHandler = (_req, res, next) => {
  res.set({ "Content-Security-Policy": "frame-ancestors 'self'", "X-Frame-Options": "SAMEORIGIN" });
  next();
};
export const driveCallback = (service: DriveService): RequestHandler => async (req, res) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
  let result = "failed";
  try {
    if (req.method === "GET") {
      const { code, state } = z.object({
        code: z.string().min(1).max(4096).optional(),
        state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      }).parse(req.query);
      result = (await service.callback(res.locals.erpStaff, req.sessionID, state, code)).result;
    }
  } catch {}
  res.redirect(303, "/erp/settings/drive?result=" + result);
};
export function driveRoutes(service: DriveService) {
  const r = Router();
  r.use((_req, res, next) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  const run = (fn: RequestHandler): RequestHandler => (req, res, next) => {
    Promise.resolve().then(() => fn(req, res, next)).catch((e) => {
      const status = e instanceof ErpStoreError ? e.status : e instanceof z.ZodError ? 400 : 503;
      res.status(status).json({
        message: e instanceof ErpStoreError
          ? e.message
          : status === 400
          ? "드라이브 입력을 확인해 주세요."
          : "드라이브 연결 상태를 확인해 주세요.",
      });
    });
  };
  r.get("/connections", run(async (_req, res) => res.json(await service.settings(res.locals.erpStaff))));
  r.post(
    "/authorize",
    run(async (req, res) => {
      const { connectionId } = z.object({ connectionId: uuid.optional() }).strict().parse(req.body);
      res.json(await service.begin(res.locals.erpStaff, req.sessionID, connectionId));
    }),
  );
  r.patch(
    "/connections/:id",
    run(async (req, res) => {
      const v = z.object({ label, audience: z.enum(["team", "private"]) }).strict().parse(req.body);
      await service.edit(res.locals.erpStaff, uuid.parse(req.params.id), v.label, v.audience);
      res.sendStatus(204);
    }),
  );
  r.post(
    "/connections/:id/picker",
    run(async (req, res) => res.json(await service.picker(res.locals.erpStaff, uuid.parse(req.params.id)))),
  );
  r.post(
    "/connections/:id/folder",
    run(async (req, res) => {
      const v = z.object({ folderId: fileId.nullable() }).strict().parse(req.body);
      res.json(await service.setFolder(res.locals.erpStaff, uuid.parse(req.params.id), v.folderId));
    }),
  );
  r.post(
    "/connections/:id/disconnect",
    run(async (req, res) => res.json(await service.disconnect(res.locals.erpStaff, uuid.parse(req.params.id)))),
  );
  const target = "/files/:entity/:id";
  r.get(
    target,
    run(async (req, res) =>
      res.json(
        await service.attachments(
          res.locals.erpStaff,
          targetType.parse(req.params.entity),
          uuid.parse(req.params.id),
        ),
      )
    ),
  );
  r.post(
    target,
    run(async (req, res) => {
      const v = z.object({ connectionId: uuid, fileId }).strict().parse(req.body);
      res.json(
        await service.attach(
          res.locals.erpStaff,
          targetType.parse(req.params.entity),
          uuid.parse(req.params.id),
          v.connectionId,
          v.fileId,
        ),
      );
    }),
  );
  r.post(
    target + "/:link/archive",
    run(async (req, res) => {
      await service.archiveLink(
        res.locals.erpStaff,
        targetType.parse(req.params.entity),
        uuid.parse(req.params.id),
        uuid.parse(req.params.link),
      );
      res.sendStatus(204);
    }),
  );
  r.get(
    "/destinations/:id",
    run(async (req, res) =>
      res.json(await service.destination(res.locals.erpStaff, uuid.parse(req.params.id)))
    ),
  );
  r.post(
    "/destinations/:id",
    run(async (req, res) => {
      const { connectionId } = z.object({ connectionId: uuid.nullable() }).strict().parse(req.body);
      await service.selectDestination(res.locals.erpStaff, uuid.parse(req.params.id), connectionId);
      res.sendStatus(204);
    }),
  );
  r.post(
    "/destinations/:id/save",
    run(async (req, res) => {
      await service.afterFreeze(res.locals.erpStaff, uuid.parse(req.params.id));
      res.sendStatus(204);
    }),
  );
  return r;
}
