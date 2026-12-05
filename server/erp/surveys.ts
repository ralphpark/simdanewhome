import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  erpApprovals,
  erpSites,
  erpTasks,
  erpVisits,
  signContracts,
  surveyOptOuts as opts,
  visitDeliveries,
  visitRecipients,
  visitSurveys as invites,
} from "../../shared/erp-schema";
import { surveyAnswer } from "../../shared/erp-requests";
import { plusDays } from "../../shared/erp-subscriptions";
import { reportText } from "../../shared/erp-visit-report";
import { actor, approvalOwner, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { denied, missing, seoulDay } from "./billing-domain";
import { ErpStoreError } from "./error";
import { sha256 } from "./quote-pdf";
import { mailbox } from "./sign-mail";
import { holidayNotice, holidays } from "./visit-calendar";
import { auditVisit } from "./visits";

type Visit = typeof erpVisits.$inferSelect;
export const surveyUnavailable = () => new ErpStoreError(410, "이 설문 링크를 사용할 수 없습니다.");
export const optCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("record"), siteId: z.string().uuid(), address: mailbox }).strict(),
  z.object({
    action: z.literal("release"),
    siteId: z.string().uuid(),
    address: mailbox,
    reason: reportText(500).pipe(z.string().min(1)),
  }).strict(),
  z.object({ action: z.literal("revoke"), id: z.string().uuid() }).strict(),
]);
export class Surveys {
  constructor(
    private db: BillingDb,
    private secret = () => process.env.ERP_SURVEY_HMAC_KEY,
    private clock = () => new Date(),
  ) {}
  enabled() {
    return /^[0-9a-f]{64}$/i.test(this.secret() ?? "");
  }
  mac(purpose: "recipient" | "session", value: string) {
    if (!this.enabled()) throw surveyUnavailable();
    return createHmac("sha256", Buffer.from(this.secret()!, "hex")).update("survey-v1/" + purpose + "/" + value)
      .digest("hex");
  }
  private async opted(tx: Tx, site: string, address: string) {
    const hash = this.mac("recipient", mailbox.parse(address).toLowerCase());
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${site + "/" + hash}))`);
    const [row] = await tx.select().from(opts).where(
      and(eq(opts.siteId, site), eq(opts.fingerprint, hash), isNull(opts.releasedAt)),
    );
    return { hash, row };
  }
  async slot(tx: Tx, v: Visit, address: string, mode: string) {
    let contractId: string | null = null, month: string | null = null, reason = "";
    if (mode !== "smtp") reason = "수동 전달은 PDF만 전달합니다.";
    else if (!address) reason = "업무 수신 주소를 확인해 주세요.";
    else if (!this.enabled()) reason = "설문 기능이 꺼져 있습니다.";
    else if (!v.surveyEligible || !v.actualOn || v.state !== "done") {
      reason = "설문 도입 후 완료한 방문만 초대합니다.";
    } else {
      if (v.contractId) {
        const [c] = await tx.select({ kind: signContracts.serviceKind }).from(signContracts).where(
          eq(signContracts.id, v.contractId),
        );
        if (c?.kind === "monthly") {
          contractId = v.contractId;
          month = v.actualOn.slice(0, 7) + "-01";
        }
      }
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${
          "survey/" + (contractId ? contractId + "/" + month : v.id)
        }))`,
      );
      if ((await this.opted(tx, v.siteId, address)).row) reason = "설문 수신 거부가 등록되어 있습니다.";
      else {
        const [used] = await tx.select({ id: invites.id }).from(invites).where(
          and(
            ne(invites.state, "released"),
            or(
              eq(invites.visitId, v.id),
              contractId && month
                ? and(eq(invites.contractId, contractId), eq(invites.month, month))
                : undefined,
            ),
          ),
        );
        if (used) reason = "이미 예약하거나 초대한 방문 또는 계약월입니다.";
      }
    }
    return { contractId, month, reason };
  }
  async issue(approvalId: string) {
    return this.db.transaction(async (tx) => {
      const [row] = await tx.select({ s: invites, site: erpVisits.siteId, address: visitRecipients.recipient })
        .from(invites)
        .innerJoin(erpVisits, eq(erpVisits.id, invites.visitId)).innerJoin(
          erpApprovals,
          eq(erpApprovals.id, invites.approvalId),
        )
        .innerJoin(visitRecipients, eq(visitRecipients.id, erpApprovals.visitRecipientId)).innerJoin(
          visitDeliveries,
          eq(visitDeliveries.approvalId, erpApprovals.id),
        )
        .where(
          and(
            eq(invites.approvalId, approvalId),
            eq(invites.state, "reserved"),
            eq(erpApprovals.state, "consumed"),
            eq(visitDeliveries.mode, "smtp"),
            eq(visitDeliveries.state, "sending"),
          ),
        );
      if (!row) return;
      const blocked = !row.address || !this.enabled() || (await this.opted(tx, row.site, row.address)).row;
      const token = blocked ? null : randomBytes(32).toString("base64url");
      const updated = await tx.update(invites).set(
        token
          ? {
            state: "open",
            tokenHash: sha256(token),
            expiresAt: new Date(this.clock().getTime() + 7 * 86400000).toISOString(),
          }
          : { state: "released" },
      )
        .where(and(eq(invites.id, row.s.id), eq(invites.state, "reserved"))).returning({ id: invites.id });
      if (updated.length && token) return "https://simda.kr/survey#" + token;
    });
  }
  async open(hash: string) {
    const [s] = await this.db.select({ state: invites.state, expires: invites.expiresAt }).from(invites).where(
      eq(invites.tokenHash, hash),
    );
    if (
      !this.enabled() || !s?.expires || Date.parse(s.expires) <= this.clock().getTime() ||
      !["open", "answered"].includes(s.state)
    ) throw surveyUnavailable();
    return { until: Date.parse(s.expires), done: s.state === "answered" };
  }
  submit(hash: string, raw: unknown) {
    const answer = surveyAnswer.parse(raw);
    return this.db.transaction(async (tx) => {
      const [s] = await tx.select().from(invites).where(eq(invites.tokenHash, hash)).for("update");
      if (
        !this.enabled() || !s?.expiresAt || Date.parse(s.expiresAt) <= this.clock().getTime() ||
        !["answered", "open"].includes(s.state)
      ) throw surveyUnavailable();
      if (s.state === "answered") return;
      let taskId: string | null = null;
      if (answer.score <= 2) {
        const owner = await approvalOwner(tx),
          [v] = await tx.select({ site: erpVisits.siteId }).from(erpVisits).where(eq(erpVisits.id, s.visitId));
        let day = plusDays(seoulDay(this.clock()), 1);
        while (holidayNotice(day, await holidays(day, plusDays(day, 1), tx), day).closed) {
          day = plusDays(day, 1);
        }
        const [t] = await tx.insert(erpTasks).values({
          creationKey: randomUUID(),
          inputHash: sha256(s.id),
          eventKey: s.id,
          entity: "site",
          entityId: v.site,
          assignedTo: owner.id,
          createdBy: owner.id,
          dueOn: day,
          body: "방문 만족도 확인 · /erp/surveys/" + s.id,
        }).returning({ id: erpTasks.id });
        taskId = t.id;
      }
      await tx.update(invites).set({
        state: "answered",
        score: answer.score,
        comment: answer.comment || null,
        answeredAt: this.clock().toISOString(),
        taskId,
      }).where(eq(invites.id, s.id));
    });
  }
  async dashboard(staff: string, id?: string, exporting = false) {
    return this.db.transaction(async (tx) => {
      if ((await actor(tx, staff)).role !== "owner") throw denied();
      const rows = await tx.select({
        id: invites.id,
        visitId: invites.visitId,
        site: erpSites.name,
        day: erpVisits.actualOn,
        state: invites.state,
        score: invites.score,
        comment: invites.comment,
        delivery: visitDeliveries.state,
      }).from(invites)
        .innerJoin(erpVisits, eq(erpVisits.id, invites.visitId)).innerJoin(
          erpSites,
          eq(erpSites.id, erpVisits.siteId),
        ).leftJoin(visitDeliveries, eq(visitDeliveries.approvalId, invites.approvalId)).where(
          id ? eq(invites.id, id) : ne(invites.state, "released"),
        ).orderBy(desc(erpVisits.actualOn));
      if (id && !rows.length) throw missing();
      await auditVisit(
        tx,
        "visit_survey",
        id ?? staff,
        staff,
        "read",
        exporting ? "설문 집계 내보내기" : "설문 결과 열람",
      );
      const scores = rows.flatMap((r) => r.score === null ? [] : [r.score]);
      const optOuts = await tx.select({
        id: opts.id,
        site: erpSites.name,
        recorded: opts.recordedAt,
        fingerprint: opts.fingerprint,
      }).from(opts).innerJoin(erpSites, eq(erpSites.id, opts.siteId)).where(isNull(opts.releasedAt));
      return {
        rows: rows.map((r) => ({ ...r, score: id ? r.score : undefined, comment: id ? r.comment : undefined })),
        responses: scores.length,
        average: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
        unconfirmed: rows.filter((r) => r.delivery === "review" || r.delivery === "sending").length,
        optOuts: optOuts.map((o) => ({ ...o, fingerprint: o.fingerprint.slice(0, 10) })),
        enabled: this.enabled(),
      };
    });
  }
  manage(staff: string, raw: unknown) {
    const input = optCommand.parse(raw);
    return this.db.transaction(async (tx) => {
      if ((await actor(tx, staff)).role !== "owner") throw denied();
      if (input.action === "record") {
        const { hash, row } = await this.opted(tx, input.siteId, input.address);
        if (!row) await tx.insert(opts).values({ siteId: input.siteId, fingerprint: hash, recordedBy: staff });
        const pending = await tx.select({
          id: invites.id,
          state: invites.state,
          address: visitRecipients.recipient,
        }).from(invites)
          .innerJoin(erpVisits, eq(erpVisits.id, invites.visitId)).innerJoin(
            erpApprovals,
            eq(erpApprovals.id, invites.approvalId),
          ).innerJoin(visitRecipients, eq(visitRecipients.id, erpApprovals.visitRecipientId))
          .where(
            and(
              eq(erpVisits.siteId, input.siteId),
              or(eq(invites.state, "reserved"), eq(invites.state, "open")),
            ),
          );
        for (const s of pending) {
          if (s.address && this.mac("recipient", s.address.toLowerCase()) === hash) {
            await tx.update(invites).set({ state: s.state === "reserved" ? "released" : "revoked" }).where(
              and(eq(invites.id, s.id), eq(invites.state, s.state)),
            );
          }
        }
      } else if (input.action === "release") {
        const { row } = await this.opted(tx, input.siteId, input.address);
        if (!row) throw new ErpStoreError(404, "해당 현장과 수신 주소에 등록된 거부 기록이 없습니다.");
        const changed = await tx.update(opts).set({
          releasedBy: staff,
          releaseReason: input.reason,
          releasedAt: this.clock().toISOString(),
        }).where(and(eq(opts.id, row.id), isNull(opts.releasedAt))).returning({ id: opts.id });
        if (!changed.length) throw missing();
      } else {
        const updated = await tx.update(invites).set({ state: "revoked" }).where(
          and(eq(invites.id, input.id), eq(invites.state, "open")),
        ).returning({ id: invites.id });
        if (!updated.length) throw missing();
      }
    });
  }
}
