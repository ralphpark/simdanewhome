import { Router } from "express";
import { z } from "zod";
import { extraAmounts } from "../../shared/erp-visit-extras";
import { csv, visitHandler as handle } from "./visit-routes";
import type { ErpStore } from "./store";
const id = z.string().uuid(), day = z.string().date();
export function extraRoutes(store: ErpStore) {
  const r = Router(), base = "/visits/:id/extras", s = store.extras;
  r.get(
    [base, base + "/export.csv"],
    handle(async (req, res) => {
      const visit = id.parse(req.params.id),
        staff = res.locals.erpStaff.id,
        result = await s.info(visit, staff);
      if (!req.path.endsWith(".csv")) return res.json(result);
      await s.logExport(staff, result.rows.length, visit);
      return csv(res, "visit-extras", [
        ["번호", "방문", "실제 방문일", "현장명", "품목", "수량", "단가", "세율", "세액", "합계", "목표월", "상태", "청구 번호", "줄"],
        ...result.rows.map(
          (a) => [
            a.id,
            visit,
            result.actualOn,
            result.siteName,
            a.item,
            a.quantity,
            a.unitSupply,
            a.taxType === "TAXABLE" ? "과세" : "면세",
            extraAmounts(a).tax,
            extraAmounts(a).total,
            a.targetMonth,
            a.archivedAt
              ? "철회"
              : a.billId
              ? "배부"
              : a.holdReason ?? (a.confirmedAt ? "담당 확인" : "작성 중"),
            result.linked.find((b) => b.id === a.billId)?.no ?? null,
            a.lineNo,
          ],
        ),
      ]);
    }),
  );
  r.post(
    base,
    handle(async (req, res) =>
      res.json(await s.change(id.parse(req.params.id), res.locals.erpStaff.id, req.body))
    ),
  );
  r.get(
    base + "/candidates",
    handle(async (req, res) =>
      res.json(await s.preview(id.parse(req.params.id), res.locals.erpStaff.id, day.parse(req.query.date)))
    ),
  );
  r.post(
    base + "/settle",
    handle(async (req, res) =>
      res.json(await s.settle(id.parse(req.params.id), res.locals.erpStaff.id, req.body))
    ),
  );
  r.get(
    ["/visit-extra-review", "/visit-extra-review/export.csv"],
    handle(async (req, res) => {
      const staff = res.locals.erpStaff.id, all = await s.queue(staff);
      const rows = req.query.waiting === "1" ? all : all.filter(r => r.group !== "공급월 대기");
      if (!req.path.endsWith(".csv")) return res.json(rows);
      await s.logExport(staff, rows.length);
      return csv(res, "extra-review", [
        ["방문", "현장", "실제 방문일", "품목", "목표월", "합계", "확인 사항"],
        ...rows.map((r) => [r.visitId, r.site, r.actualOn, r.item, r.month, r.total, r.reason]),
      ]);
    }),
  );
  r.get(
    "/bills/:id/visit-sources",
    handle(async (req, res) => res.json(await s.sources(id.parse(req.params.id), res.locals.erpStaff.id))),
  );
  return r;
}
