import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  erpApprovals,
  erpClients,
  erpQuoteRevisions,
  erpSiteAssets,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisits as visits,
  fieldPhotos,
  signContracts,
  visitChecks as drafts,
  visitDeliveries,
  visitDriveCopies as copies,
  visitRecipients,
  visitReports as reports,
} from "../../shared/erp-schema";
import {
  type CheckInput,
  checkInput,
  finishInput,
  initialItem,
  type PublicReport,
} from "../../shared/erp-visit-report";
import { type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, denied, missing, seoulDay } from "./billing-domain";
import { activePhoto, FieldPhotos, visitScope } from "./field-photos";
import { sha256 } from "./quote-pdf";
import { renderReportPdf } from "./visit-report-pdf";
import { auditVisit, VisitService } from "./visits";
import { DriveService } from "./drive";

export async function closeReportRequests(tx: Tx, reportId: string, reason: string) {
  await tx.update(erpApprovals).set({
    state: "closed",
    closedAt: new Date().toISOString(),
    closedReason: reason,
  }).where(
    and(eq(erpApprovals.visitReportId, reportId), inArray(erpApprovals.state, ["pending", "approved"])),
  );
  await tx.update(visitDeliveries).set({
    state: "review",
    errorClass: "superseded",
    resultAt: new Date().toISOString(),
  }).where(
    and(
      eq(visitDeliveries.reportId, reportId),
      eq(visitDeliveries.mode, "manual"),
      eq(visitDeliveries.state, "pending"),
    ),
  );
}
const latest = (tx: Tx, id: string) =>
  tx.select({ id: reports.id, rev: reports.rev, purged: reports.purgedAt }).from(reports).where(
    eq(reports.visitId, id),
  ).orderBy(desc(reports.rev)).limit(1);
const draft = (tx: Tx, id: string) =>
  tx.select().from(drafts).where(eq(drafts.visitId, id)).then((rows) => rows[0]);
export async function scopedReport(tx: Tx, id: string, staff: string, mode: "share" | "update" = "update") {
  const [hint] = await tx.select({ visitId: reports.visitId }).from(reports).where(eq(reports.id, id));
  if (!hint) throw missing();
  const { v, me } = await visitScope(tx, hint.visitId, staff, mode);
  const [r] = await tx.select().from(reports).where(eq(reports.id, id));
  if (!r?.content || r.purgedAt) throw missing();
  return { r, v, me };
}
export class VisitReports {
  constructor(
    private db: BillingDb,
    readonly photos = new FieldPhotos(db),
    private drive = new DriveService(db),
    private clock = () => new Date(),
  ) {}
  async info(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const { v } = await visitScope(tx, id, staff, "share"), check = await draft(tx, id);
      const history = await tx.select({
        id: reports.id,
        rev: reports.rev,
        hash: reports.hash,
        at: reports.createdAt,
        purged: reports.purgedAt,
        driveRequested: reports.driveRequested,
      }).from(reports).where(eq(reports.visitId, id)).orderBy(desc(reports.rev));
      const ids = history.map((r) => r.id);
      const approvals = ids.length
        ? await tx.select({
          id: erpApprovals.id,
          reportId: erpApprovals.visitReportId,
          requestedBy:erpApprovals.requestedBy,
          state: erpApprovals.state,
          mode: visitDeliveries.mode,
          result: visitDeliveries.state,
        }).from(erpApprovals)
          .leftJoin(visitDeliveries, eq(visitDeliveries.approvalId, erpApprovals.id)).where(
            inArray(erpApprovals.visitReportId, ids),
          ).orderBy(desc(erpApprovals.requestedAt))
        : [];
      const manual = ids.length
        ? await tx.select({ id: erpApprovals.id, recipient: visitRecipients.recipient }).from(erpApprovals)
          .innerJoin(visitRecipients, eq(visitRecipients.id, erpApprovals.visitRecipientId)).innerJoin(
            visitDeliveries,
            eq(visitDeliveries.approvalId, erpApprovals.id),
          )
          .where(
            and(
              inArray(erpApprovals.visitReportId, ids),
              eq(visitDeliveries.mode, "manual"),
              eq(visitDeliveries.state, "pending"),
            ),
          )
        : [];
      const drive = ids.length
        ? await tx.select({ reportId: copies.reportId, state: copies.state, errorClass: copies.errorClass })
          .from(copies).where(
            inArray(copies.reportId, ids),
          )
        : [];
      for (const r of history) {
        if (r.driveRequested && !r.purged && !drive.some(c => c.reportId === r.id)) {
          drive.push({ reportId: r.id, state: "review", errorClass: "destination" });
        }
      }
      const [quote] = v.contractId
        ? await tx.select({ terms: erpQuoteRevisions.terms }).from(signContracts).innerJoin(
          erpQuoteRevisions,
          eq(erpQuoteRevisions.id, signContracts.revisionId),
        ).where(eq(signContracts.id, v.contractId))
        : [];
      return {
        manual,
        siteId: v.siteId,
        actualOn: v.actualOn,
        check: check && !check.purgedAt ? check : null,
        history,
        approvals:approvals.map(({requestedBy,...a})=>({...a,requestedByMe:requestedBy===staff})),
        drive,
        photos: await this.photos.list(tx, { kind: "visit", id }),
        photoEnabled: this.photos.enabled(),
        candidate: quote?.terms.recipient ?? null,
        today: seoulDay(this.clock()),
      };
    });
  }
  async start(id: string, staff: string, amend?: number) {
    return this.db.transaction(async (tx) => {
      const { v, me } = await visitScope(tx, id, staff), old = await draft(tx, id);
      if (amend !== undefined) {
        const [last] = await latest(tx, id);
        if (me.role !== "owner") throw denied();
        if (!last || last.purged || last.rev !== amend || !old || old.purgedAt || v.state !== "done") {
          throw conflict();
        }
        if (old.frozen) {
          await tx.update(drafts).set({
            frozen: false,
            version: old.version + 1,
            saveKey: null,
            saveHash: null,
            savedAt: this.clock().toISOString(),
            savedBy: staff,
          }).where(eq(drafts.visitId, id));
        }
        await closeReportRequests(tx, last.id, "보고서 정정 중");
        return;
      }
      if (!["scheduled", "postponed"].includes(v.state)) throw conflict("점검을 시작할 수 없는 방문입니다.");
      if (old) return;
      const rows = await tx.select({
        id: erpSiteAssets.id,
        name: erpSiteAssets.name,
        quantity: erpSiteAssets.quantity,
        location: erpSiteAssets.location,
      }).from(erpSiteAssets).where(
        and(
          eq(erpSiteAssets.siteId, v.siteId),
          ne(erpSiteAssets.state, "retired"),
          isNull(erpSiteAssets.archivedAt),
        ),
      ).orderBy(asc(erpSiteAssets.id));
      await tx.insert(drafts).values({
        visitId: id,
        items: (rows.length ? rows : [{ id: null, name: "현장 전체", quantity: 1, location: null }]).map(
          initialItem,
        ),
        customerNote: "",
        internalNote: "",
        nextAdvice: "",
        noPhotoReason: "",
        generalReason: "",
        included: [],
        excluded: [],
        savedBy: staff,
        savedAt: this.clock().toISOString(),
      });
      // 진행 중인 점검을 정기 생성기가 자동 취소하거나 다른 회차로 이동하지 않도록 한다.
      await tx.update(visits).set({ manualOverride: true, version: v.version + 1 }).where(eq(visits.id, id));
    });
  }
  async save(id: string, staff: string, raw: CheckInput) {
    const input = checkInput.parse(raw), hash = sha256(JSON.stringify(input));
    return this.db.transaction(async (tx) => {
      const { v, me } = await visitScope(tx, id, staff), d = await draft(tx, id);
      if (!d || d.purgedAt || v.state === "done" && me.role !== "owner") throw denied();
      if (d.saveKey === input.key) {
        if (d.saveHash !== hash) throw conflict();
        return d;
      }
      if (d.frozen || !["scheduled", "postponed", "done"].includes(v.state) || d.version !== input.version) {
        throw conflict("다른 직원이 저장했습니다. 서버 내용을 확인하고 다시 저장해 주세요.");
      }
      if (d.items.length !== input.items.length || d.items.some((i, n) => i.id !== input.items[n].id)) {
        throw conflict("점검 대상이 변경되었습니다.");
      }
      const ph = await this.photos.list(tx, { kind: "visit", id });
      if (
        new Set(input.included).size !== input.included.length ||
        input.included.some((i) => !ph.some((p) => p.id === i && p.state === "ready"))
      ) throw conflict("저장된 방문 사진만 포함할 수 있습니다.");
      if (input.excluded.length) {
        await tx.update(fieldPhotos).set({ state: "purging" }).where(and(eq(fieldPhotos.visitId, id),
          eq(fieldPhotos.state, "reserved"), inArray(fieldPhotos.key, input.excluded.map(e => e.key))));
      }
      const { key, version, items, ...fields } = input;
      const [updated] = await tx.update(drafts).set({
        ...fields,
        items: d.items.map((item, n) => ({ ...item, answers: items[n].answers })),
        version: version + 1,
        saveKey: key,
        saveHash: hash,
        savedAt: this.clock().toISOString(),
        savedBy: staff,
      }).where(eq(drafts.visitId, id)).returning();
      return updated;
    });
  }
  async freeze(id: string, staff: string, input: z.infer<typeof finishInput>) {
    input = finishInput.parse(input);
    const hash = sha256(JSON.stringify(input)), at = this.clock();
    const prepare = async (tx: Tx, mode: "share" | "update") => {
      const { v, me } = await visitScope(tx, id, staff, mode);
      const [prior] = await tx.select({
        id: reports.id,
        visit: reports.visitId,
        by: reports.createdBy,
        hash: reports.inputHash,
      }).from(reports).where(eq(reports.key, input.key));
      if (prior) {
        if (prior.visit !== id || prior.by !== staff || prior.hash !== hash) throw conflict();
        return { existing: prior.id } as const;
      }
      const d = await draft(tx, id), [last] = await latest(tx, id);
      if (!d || d.frozen || d.version !== input.version || last?.purged) {
        throw conflict("점검 내용을 저장한 뒤 완료해 주세요.");
      }
      if (last && (me.role !== "owner" || v.state !== "done" || !input.reason)) {
        throw conflict("대표가 정정 사유를 입력해 주세요.");
      }
      const pictures = await tx.select().from(fieldPhotos).where(
        and(
          eq(fieldPhotos.visitId, id),
          isNull(fieldPhotos.archivedAt),
          activePhoto(),
        ),
      );
      const excluded = new Set(d.excluded.map((e) => e.key));
      if (pictures.some((p) => p.state !== "ready" && !excluded.has(p.key))) {
        throw conflict("미전송 사진을 다시 보내거나 제외 사유를 입력해 주세요.");
      }
      if (
        !d.customerNote || d.items.some((i) =>
          !i.id && !d.generalReason ||
          Object.values(i.answers).some((a) => a.result === "unchecked" && !a.reason)
        )
      ) throw conflict("고객용 조치와 미점검·현장 전체 사유를 확인해 주세요.");
      if (!pictures.some((p) => p.state === "ready") && !d.noPhotoReason) {
        throw conflict("사진이 없는 이유를 입력해 주세요.");
      }
      const actualOn = last ? v.actualOn! : input.actualOn;
      if (!last && actualOn !== seoulDay(at) && !input.reason) {
        throw conflict("실제 방문일과 늦게 입력한 사유를 확인해 주세요.");
      }
      const [client] = await tx.select({ name: erpClients.name }).from(erpClients).where(
        eq(erpClients.id, v.clientId),
      );
      const [site] = await tx.select({ name: erpSites.name }).from(erpSites).where(eq(erpSites.id, v.siteId));
      const [author] = await tx.select({ name: erpStaff.name }).from(erpStaff).where(
        eq(erpStaff.id, v.assignedTo),
      );
      const [next] = await tx.select({ day: visits.dueOn }).from(visits).where(
        and(
          eq(visits.siteId, v.siteId),
          v.contractId ? eq(visits.contractId, v.contractId) : undefined,
          ne(visits.id, id),
          gte(visits.dueOn, seoulDay(at)),
          inArray(visits.state, ["scheduled", "postponed"]),
          isNull(visits.archivedAt),
        ),
      ).orderBy(asc(visits.dueOn)).limit(1);
      const content: PublicReport = {
        client: client.name,
        site: site.name,
        staff: author.name,
        actualOn,
        completedAt: v.completedAt ?? at.toISOString(),
        next: next?.day ?? null,
        items: d.items,
        customerNote: d.customerNote,
        excludedReasons: d.excluded.map((e) => e.reason),
        nextAdvice: d.nextAdvice,
        photos: d.included.map((i) => {
          const p = pictures.find((p) => p.id === i && p.state === "ready" && !excluded.has(p.key));
          if (!p) throw conflict("포함 사진을 다시 확인해 주세요.");
          return {
            id: p.id,
            hash: p.reportHash,
            caption: p.caption,
            stage: p.stage,
            target: d.items.find((i) => i.id === p.itemId)?.name ?? "현장 전체",
          };
        }),
      };
      return { v, me, last, d, actualOn, content, rev: (last?.rev ?? 0) + 1 } as const;
    };
    const plan = await this.db.transaction((tx) => prepare(tx, "share"));
    if (!plan.content) return plan.existing;
    const images = [];
    for (const p of plan.content.photos) images.push(await this.photos.reportBytes(id, staff, p.id, p.hash));
    const pdf = await renderReportPdf(plan.content, plan.rev, images), pdfHash = sha256(pdf);
    return this.db.transaction(async (tx) => {
      const live = await prepare(tx, "update");
      if (!live.content) return live.existing;
      const { v, me, last, d, actualOn, content, rev } = live;
      if (
        v.version !== plan.v.version || rev !== plan.rev ||
        !isDeepStrictEqual(content, plan.content)
      ) throw conflict("점검 내용이 바뀌었습니다. 다시 확인해 주세요.");
      if (!last) {
        await new VisitService(tx, () => at).change(staff, id, {
          action: "complete",
          actualOn,
          expectedVersion: v.version,
        });
      }
      const [row] = await tx.insert(reports).values({
        visitId: id,
        rev: (last?.rev ?? 0) + 1,
        content,
        privateSnapshot: d,
        driveRequested: !!input.connectionId,
        pdf,
        hash: pdfHash,
        createdBy: staff,
        createdAt: at.toISOString(),
        key: input.key,
        inputHash: hash,
        reason: input.reason,
      }).returning({ id: reports.id });
      await tx.update(drafts).set({
        frozen: true,
        savedBy: staff,
        savedAt: at.toISOString(),
        version: d.version + 1,
      }).where(eq(drafts.visitId, id));
      if (last) await closeReportRequests(tx, last.id, "새 보고서 판");
      for (
        const item of d.items.filter((i) =>
          Object.values(i.answers).some((a) => a.result === "watch" || a.result === "replace")
        )
      ) {
        const eventKey = "visit-check/" + id + "/" + (item.id ?? "site");
        await tx.insert(erpTasks).values({
          entity: "site",
          entityId: v.siteId,
          body: "방문 점검 후속 확인 · /erp/visits/" + id,
          assignedTo: v.assignedTo,
          dueOn: seoulDay(at),
          createdBy: staff,
          creationKey: randomUUID(),
          inputHash: sha256(eventKey),
          eventKey,
        }).onConflictDoNothing();
      }
      await auditVisit(tx, "visit", id, staff, "update", "점검 보고서 " + ((last?.rev ?? 0) + 1) + "판 확정");
      if (input.connectionId) await this.drive.reserveReport(tx, row.id, input.connectionId, me, pdfHash);
      return row.id;
    });
  }
  async pdf(id: string, staff: string, read = false) {
    return this.db.transaction(async (tx) => {
      const { r } = await scopedReport(tx, id, staff, "share");
      if (!r.pdf || !r.hash) throw missing();
      if (read) {
        await auditVisit(
          tx,
          "visit",
          r.visitId,
          staff,
          "read",
          "보고서 PDF 열람 · " + r.id + " · " + r.rev + "판",
        );
      }
      return { pdf: Buffer.from(r.pdf), hash: r.hash, rev: r.rev };
    });
  }
}
