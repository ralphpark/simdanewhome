import { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { ErpStore } from "./store";
import { visitHandler as handle } from "./visit-routes";
import { checkInput, finishInput, photoMeta } from "../../shared/erp-visit-report";
import { decision, sendInput } from "./visit-report-send";
import { photoLimit } from "./field-jpeg";
import { intakeError } from "./intake-log";
async function copyReport(store: ErpStore, id: string) {
  try {
    await store.drive.maintainReports(id);
  } catch (e) {
    if (intakeError(e).code !== "42P01") console.warn("[ERP 보고서 사본 확인]", intakeError(e).name);
  }
}
const uuid = z.string().uuid(),
  jpeg = z.string().min(4).max(4 * Math.ceil(photoLimit / 3)).regex(/^[A-Za-z0-9+/]+={0,2}$/).transform((s) =>
    Buffer.from(s, "base64")
  );
export function reportRoutes(store: ErpStore) {
  const router = Router(), svc = store.reports, mail = store.reportSending;
  const base = "/visits/:id/check", report = "/visit-reports/:id", approval = "/report-approvals/:id";
  router.get(
    base,
    handle(async (req, res) =>
      res.json({ ...await svc.info(uuid.parse(req.params.id), res.locals.erpStaff.id), smtp: mail.enabled() })
    ),
  );
  router.post(
    base + "/start",
    handle(async (req, res) => {
      const { amend } = z.object({ amend: z.number().int().positive().optional() }).strict().parse(req.body);
      await svc.start(uuid.parse(req.params.id), res.locals.erpStaff.id, amend);
      res.json({ saved: true });
    }),
  );
  router.patch(
    base,
    handle(async (req, res) =>
      res.json(await svc.save(uuid.parse(req.params.id), res.locals.erpStaff.id, checkInput.parse(req.body)))
    ),
  );
  router.post(
    base + "/finish",
    handle(async (req, res) => {
      const id = uuid.parse(req.params.id),
        staff = res.locals.erpStaff.id,
        row = await svc.freeze(id, staff, finishInput.parse(req.body));
      const next = await store.visitGeneration.afterComplete(staff, id).catch(() => ({
        id: null,
        day: null,
        message: "다음 방문 계산 대기",
      }));
      let pdfMessage = "";
      try {
        await svc.pdf(row, staff, true);
        await copyReport(store, row);
      } catch (e) {
        pdfMessage = (e as { status?: number }).status === 413
          ? "포함 사진을 다시 고르세요."
          : "PDF 다시 만들기";
      }
      res.json({ id: row, next, pdfMessage });
    }),
  );
  router.post(
    report + "/pdf",
    handle(async (req, res) => {
      const id = uuid.parse(req.params.id), { hash } = await svc.pdf(id, res.locals.erpStaff.id, true);
      await copyReport(store, id);
      res.json({ hash });
    }),
  );
  router.get(
    report + "/pdf",
    handle(async (req, res) => {
      const { pdf, rev } = await svc.pdf(uuid.parse(req.params.id), res.locals.erpStaff.id);
      res.set({
        "Cache-Control": "private, no-store",
        "Content-Disposition": (req.query.download === "1" ? "attachment" : "inline") +
          '; filename="visit-v' + rev + '.pdf"',
      }).type("application/pdf").send(pdf);
    }),
  );
  router.post(
    report + "/send",
    handle(async (req, res) =>
      res.json(
        await mail.request(uuid.parse(req.params.id), res.locals.erpStaff.id, sendInput.parse(req.body)),
      )
    ),
  );
  router.get(
    approval,
    handle(async (req, res) =>
      res.json(await mail.detail(uuid.parse(req.params.id), res.locals.erpStaff.id))
    ),
  );
  for (const action of ["approve", "reject"] as const) {
    router.post(
      approval + "/" + action,
      handle(async (req, res) =>
        res.json(
          await mail.decide(
            uuid.parse(req.params.id),
            res.locals.erpStaff.id,
            action === "approve",
            decision.parse(req.body),
          ),
        )
      ),
    );
  }
  router.post(
    approval + "/manual",
    handle(async (req, res) =>
      res.json(await mail.manual(uuid.parse(req.params.id), res.locals.erpStaff.id))
    ),
  );
  for (const kind of ["visit", "asset"] as const) {
    const path = "/" + kind + "s/:id/photos";
    router.get(
      path,
      handle(async (req, res) =>
        res.json(await svc.photos.inspect({ kind, id: uuid.parse(req.params.id) }, res.locals.erpStaff.id))
      ),
    );
    router.post(
      path,
      handle(async (req, res) => {
        const { meta, archive, report } = z.object({ meta: photoMeta, archive: jpeg, report: jpeg }).strict()
          .parse(req.body);
        res.json(
          await svc.photos.upload(
            { kind, id: uuid.parse(req.params.id) },
            res.locals.erpStaff.id,
            meta,
            archive,
            report,
          ),
        );
      }),
    );
    router.get(
      path + "/:photo",
      handle(async (req, res) => {
        const stream = await svc.photos.stream(
          { kind, id: uuid.parse(req.params.id) },
          res.locals.erpStaff.id,
          uuid.parse(req.params.photo),
          req.query.small === "1",
        );
        res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }).type(
          "image/jpeg",
        );
        await pipeline(Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]), res);
      }),
    );
  }
  router.delete(
    "/assets/:id/photos/:photo",
    handle(async (req, res) =>
      res.json(
        await svc.photos.retireAsset(
          uuid.parse(req.params.id),
          res.locals.erpStaff.id,
          uuid.parse(req.params.photo),
        ),
      )
    ),
  );
  return router;
}
