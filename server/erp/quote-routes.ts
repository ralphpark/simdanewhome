import { type Request, type RequestHandler, type Response, Router } from "express";
import { z } from "zod";
import { expectedQuote, quoteCommand, quoteCreate, quoteFilter, quoteInput } from "../../shared/erp-quotes";
import { publicLabel, publicText, slackUserId } from "../../shared/erp-validation";
import type { ErpStaff } from "../../shared/erp-schema";
import type { ErpStore } from "./store";
import { ErpStoreError } from "./error";
import { quoteSeal } from "./quote-pdf";
const uuid = z.string().uuid(),
  positive = z.coerce.number().int().positive().safe(),
  digest = z.string().regex(/^[a-f0-9]{64}$/);
const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  void fn(req, res).catch(next);
};
export function quoteWebRoutes(store: ErpStore) {
  const router = Router(), service = store.quotes, staff = (res: Response) => String(res.locals.erpStaff.id);
  router.get(
    "/quotes",
    handle(async (req, res) => res.json(await service.list(quoteFilter.parse(req.query)))),
  );
  router.get(
    "/quotes/settings",
    (_req, res) => {
      if (res.locals.erpStaff.role !== "owner") return res.json({ hasSeal: false });
      try {
        return res.json({ hasSeal: !!quoteSeal() });
      } catch (error) {
        if (!(error instanceof ErpStoreError)) throw error;
        return res.json({ hasSeal: false, sealError: error.message });
      }
    },
  );
  router.get(
    "/quotes/export",
    handle(async (req, res) => {
      const filters = quoteFilter.parse(req.query);
      res.attachment("quotes.csv").type("text/csv; charset=utf-8");
      await service.export(filters, staff(res), (s) => res.write(s));
      res.end();
    }),
  );
  router.post(
    "/quotes",
    handle(async (req, res) => {
      const { requestKey, input } = quoteCreate.parse(req.body);
      res.json(await service.create(staff(res), input, requestKey));
    }),
  );
  router.get(
    "/quotes/:id",
    handle(async (req, res) => {
      const { revision } = z.object({ revision: positive.optional() }).strict().parse(req.query);
      res.json(await service.detail(uuid.parse(req.params.id), revision));
    }),
  );
  router.patch(
    "/quotes/:id",
    handle(async (req, res) => {
      const { input, ...e } = expectedQuote.extend({ input: quoteInput }).parse(req.body);
      res.json(await service.update(uuid.parse(req.params.id), staff(res), e, input));
    }),
  );
  router.post(
    "/quotes/:id/freeze",
    handle(async (req, res) => {
      const { hash, ...e } = expectedQuote.extend({ hash: digest }).parse(req.body);
      res.json(await service.freeze(uuid.parse(req.params.id), staff(res), e, hash));
    }),
  );
  router.post(
    "/quotes/:id/revisions",
    handle(async (req, res) =>
      res.json(await service.fork(uuid.parse(req.params.id), staff(res), expectedQuote.parse(req.body)))
    ),
  );
  for (const action of ["archive", "restore"]) {
    router.post(
      "/quotes/:id/" + action,
      handle(async (req, res) =>
        res.json(
          await service.archive(
            uuid.parse(req.params.id),
            staff(res),
            expectedQuote.parse(req.body),
            action === "archive",
          ),
        )
      ),
    );
  }
  router.get(
    "/quotes/:id/revisions/:revision/pdf",
    handle(async (req, res) => {
      const { version, download } = z.object({ version: positive, download: z.literal("1").optional() })
        .strict().parse(req.query);
      const revision = positive.parse(req.params.revision),
        file = await service.document(uuid.parse(req.params.id), revision, version, staff(res));
      res.type("application/pdf").set("X-Content-Type-Options", "nosniff").set(
        "Content-Disposition",
        (download ? "attachment" : "inline") + '; filename="' + file.quoteNo + "-v" + revision + '.pdf"',
      ).set("X-Quote-SHA256", file.hash).send(file.pdf);
    }),
  );
  const signing = store.signing;
  router.get(
    "/quotes/:id/signing",
    handle(async (req, res) => res.json(await signing.detail(uuid.parse(req.params.id), staff(res)))),
  );
  router.post(
    "/quotes/:id/send-approval",
    handle(async (req, res) =>
      res.json(
        await signing.request(
          uuid.parse(req.params.id),
          staff(res),
          expectedQuote.extend({
            requestKey: uuid,
            mode: z.enum(["manual", "smtp"]),
            replyTo: z.string().max(254).optional(),
          }).strict().parse(req.body),
        ),
      )
    ),
  );
  router.post(
    "/quote-approvals/:id/withdraw",
    handle(async (req, res) => {
      await signing.withdraw(uuid.parse(req.params.id), staff(res));
      res.json({ ok: true });
    }),
  );
  router.get(
    "/quote-approvals/:id",
    handle(async (req, res) => res.json(await signing.approvalDetail(uuid.parse(req.params.id), staff(res)))),
  );
  router.post(
    "/signature-requests/:id/link",
    handle(async (req, res) => res.json(await signing.issue(uuid.parse(req.params.id), staff(res), "manual"))),
  );
  router.post(
    "/signature-requests/:id/manual-done",
    handle(async (req, res) => {
      await signing.manualDone(uuid.parse(req.params.id), staff(res));
      res.json({ ok: true });
    }),
  );
  router.get(
    "/signature-requests/:id/completed",
    handle(async (req, res) =>
      res.attachment("signed.pdf").type("application/pdf").send(
        await signing.staffFile(uuid.parse(req.params.id), staff(res)),
      )
    ),
  );
  router.post(
    "/signature-requests/:id/retry",
    handle(async (req, res) => {
      if (res.locals.erpStaff.role !== "owner") {
        throw new ErpStoreError(403, "대표만 송달을 재시도할 수 있습니다.");
      }
      const { purpose,confirmedAttempt } = z.object({ purpose: z.enum(["signed_customer", "signed_company"]), confirmedAttempt:z.number().int().positive().optional() }).strict().parse(
        req.body,
      );
      await signing.sendCompleted(uuid.parse(req.params.id), purpose, staff(res),confirmedAttempt);
      res.json({ ok: true });
    }),
  );
  return router;
}
export function quoteBotRoutes(store: ErpStore, linked: (id: unknown) => Promise<ErpStaff>) {
  const router = Router();
  router.get(
    "/find_quotes",
    handle(async (req, res) => {
      await linked(req.get("X-ERP-Slack-User-Id"));
      const { q, page } = z.object({ q: quoteFilter.shape.q, page: positive.max(50000).default(1) }).strict()
        .parse(req.query);
      res.json(await store.quotes.toolRows(q, (page - 1) * 20, 20));
    }),
  );
  router.post(
    "/quote-preview",
    handle(async (req, res) => {
      const { slackUserId: user, ...cmd } = quoteCommand.extend({ slackUserId }).parse(req.body);
      const staff = await linked(user),
        { terms, fingerprint, opportunityTitle } = await store.quotes.commandPreview(cmd);
      res.json({
        staffId: staff.id,
        fingerprint,
        target: publicLabel(opportunityTitle),
        client: publicLabel(terms.clientName),
        title: publicText(terms.title),
        total: terms.total,
        tax: terms.tax,
        validUntil: terms.validUntil,
      });
    }),
  );
  router.post(
    "/create_quote_draft",
    handle(async (req, res) => {
      const { slackUserId: user, expectedStaffId, fingerprint, ...cmd } = quoteCommand.extend({
        slackUserId,
        expectedStaffId: uuid,
        fingerprint: digest,
      }).parse(req.body);
      const staff = await linked(user);
      if (staff.id !== expectedStaffId) throw new ErpStoreError(409, "직원 연결이 바뀌었습니다.");
      await store.quotes.confirmCommand(staff.id, cmd, fingerprint, user);
      res.json({ success: true });
    }),
  );
  return router;
}
