import { type RequestHandler, Router } from "express";
import { z } from "zod";
import {
  completionInput,
  hubEnvironment,
  preferencesInput,
  refreshInput,
  scopeInput,
  uploadInput,
  withdrawInput,
} from "../../shared/erp-payple";
import { conflict, decisionInput } from "./billing-domain";
import type { ErpStore } from "./store";
const id = z.string().uuid();
const version = z.object({ expectedVersion: z.number().int().safe().positive() }).strict();
const envQuery = z.object({ environment: hubEnvironment.default("live") }).strict();
const run = (
  fn: (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]) => Promise<unknown>,
): RequestHandler =>
(req, res, next) => {
  void fn(req, res).then((value) => res.json(value)).catch((error) => {
    const cause = error?.cause ?? error;
    if (cause?.code === "23505" && cause.constraint?.includes("print_content")) {
      return next(conflict("이미 사용한 통장 표시입니다. 새 6자 문구를 입력해 주세요."));
    }
    if (cause?.code === "23505" && cause.constraint?.includes("manual_ref")) {
      return next(conflict("이미 기록한 관리자 완료 참조입니다. 기존 신청을 확인해 주세요."));
    }
    next(error);
  });
};

export function paypleBotRoutes(store: ErpStore) {
  const r = Router();
  r.post("/claim", run(async (req) => store.payple.claim(scopeInput.parse(req.body).environment)));
  r.post("/snapshots", run(async (req) => store.payple.save(uploadInput.parse(req.body))));
  r.get("/alerts", run(async () => store.payple.alertQueue()));
  r.post("/alerts/:id/sent", run(async (req) => store.payple.sent(id.parse(req.params.id))));
  return r;
}
export function paypleWebRoutes(store: ErpStore) {
  const r = Router();
  r.post(
    "/balance/:id/confirm",
    run(async (req, res) => {
      z.object({}).strict().parse(req.body);
      return store.payple.confirmReview(res.locals.erpStaff.id, id.parse(req.params.id));
    }),
  );
  r.get("/balance", run(async (req) => store.payple.summary(envQuery.parse(req.query).environment)));
  r.post(
    "/refresh",
    run(async (req, res) => {
      const v = refreshInput.parse(req.body);
      return store.payple.refresh(res.locals.erpStaff.id, v.environment, v.requestKey);
    }),
  );
  r.get("/owners", run(async () => store.withdrawals.owners()));
  r.patch(
    "/settings",
    run(async (req, res) =>
      store.withdrawals.configure(res.locals.erpStaff.id, preferencesInput.parse(req.body))
    ),
  );
  r.get("/withdrawals", run(async (req) => store.withdrawals.list(envQuery.parse(req.query).environment)));
  r.get(
    "/withdrawals/:id",
    run(async (req) => (await store.withdrawals.list("live", id.parse(req.params.id)))[0] ?? null),
  );
  r.post(
    "/withdrawals",
    run(async (req, res) => store.withdrawals.submit(res.locals.erpStaff.id, withdrawInput.parse(req.body))),
  );
  r.post(
    "/withdrawals/:id/revise",
    run(async (req, res) => {
      const { expectedVersion, ...input } = withdrawInput.merge(version).parse(req.body);
      return store.withdrawals.submit(res.locals.erpStaff.id, input, {
        expectedVersion,
        id: id.parse(req.params.id),
      });
    }),
  );
  for (const name of ["approve", "reject"] as const) {
    r.post(
      "/withdrawals/:id/" + name,
      run(async (req, res) =>
        store.withdrawals.decide(
          id.parse(req.params.id),
          res.locals.erpStaff.id,
          name,
          decisionInput.parse(req.body),
        )
      ),
    );
  }
  for (const name of ["start", "withdraw"] as const) {
    r.post(
      "/withdrawals/:id/" + name,
      run(async (req, res) =>
        store.withdrawals.action(
          id.parse(req.params.id),
          res.locals.erpStaff.id,
          name,
          version.parse(req.body).expectedVersion,
        )
      ),
    );
  }
  r.post(
    "/withdrawals/:id/record",
    run(async (req, res) =>
      store.withdrawals.record(
        id.parse(req.params.id),
        res.locals.erpStaff.id,
        completionInput.parse(req.body),
      )
    ),
  );
  return r;
}
