import { Router, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { ErpStore } from "./store";
import { fieldSchemaPending } from "./intake-log";

const preparing = { message: "구독·고정비를 준비 중입니다.", fields: { costs: "pending" } };
const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
  fn(req, res).catch(error => fieldSchemaPending(error) ? res.status(503).json(preparing) : next(error));
};
// workspace-routes에서 requireOwner 뒤에 붙인다. 서비스도 대표인지 다시 확인한다.
export function costRoutes(store: ErpStore) {
  const r = Router(), c = store.costs, uuid = z.string().uuid("항목 번호를 확인해 주세요.");
  const me = (res: Response): string => res.locals.erpStaff.id;
  r.get("/", handle(async (_req, res) => res.json(await c.list(me(res)))));
  r.get("/by-channel", handle(async (_req, res) => res.json(await c.byChannel(me(res)))));
  r.get("/upcoming", handle(async (_req, res) => res.json(await c.upcoming(me(res)))));
  r.put("/rate", handle(async (req, res) => res.json(await c.setRate(me(res), req.body))));
  r.post("/", handle(async (req, res) => res.status(201).json(await c.create(me(res), req.body))));
  r.patch("/:id", handle(async (req, res) => res.json(await c.update(me(res), uuid.parse(req.params.id), req.body))));
  for (const action of ["archive", "restore"] as const) {
    r.post("/:id/" + action, handle(async (req, res) =>
      res.json(await c.setArchived(me(res), uuid.parse(req.params.id), req.body, action === "archive"))));
  }
  return r;
}
