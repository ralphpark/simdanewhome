import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  erpApprovals as approvals,
  visitChecks,
  visitDeliveries as deliveries,
  visitRecipients as recipients,
  visitReports as reports,
} from "../../shared/erp-schema";
import { reportText } from "../../shared/erp-visit-report";
import { mailbox, mailConfig, smtpFailure } from "./sign-mail";
import { transporter } from "../email";
import { approvalOwner, type BillingDb, type BillingTx } from "./billing-records";
import { conflict, denied, missing } from "./billing-domain";
import { closeReportRequests, scopedReport } from "./visit-reports";
import { auditVisit } from "./visits";
import { sha256 } from "./quote-pdf";
const email = reportText(254).pipe(mailbox);
export const sendInput = z.object({
  key: z.string().uuid(),
  recipient: email,
  replyTo: email,
  source: reportText(150).pipe(z.string().min(1)),
  subject: reportText(150).pipe(z.string().min(1)),
  mode: z.enum(["manual", "smtp"]),
  verified: z.literal(true),
  includeSurvey: z.literal(false),
}).strict();
export const decision = z.object({
  proof: z.string().regex(/^[a-f0-9]{64}$/),
  reconfirmed: z.boolean(),
  reason: reportText(500),
}).strict();
type Recipient = typeof recipients.$inferSelect;
const fingerprint = (r: Pick<Recipient, "recipient" | "replyTo" | "subject" | "source">) =>
  sha256(JSON.stringify([r.recipient, r.replyTo, r.subject, r.source, false]));
type Snapshot = {
  reportId: string;
  rev: number;
  hash: string;
  mode: "smtp" | "manual";
  recipientId: string;
  digest: string;
};
const proof = (s: Snapshot) =>
  sha256(JSON.stringify([s.reportId, s.rev, s.hash, s.mode, s.recipientId, s.digest]));
async function current(tx: BillingTx, r: typeof reports.$inferSelect) {
  const [latest] = await tx.select({ id: reports.id }).from(reports).where(eq(reports.visitId, r.visitId))
    .orderBy(desc(reports.rev)).limit(1);
  const [draft] = await tx.select({ frozen: visitChecks.frozen }).from(visitChecks).where(
    eq(visitChecks.visitId, r.visitId),
  );
  if (latest?.id !== r.id || !draft?.frozen || !r.pdf || !r.hash || sha256(Buffer.from(r.pdf)) !== r.hash) {
    throw conflict("최신 보고서와 PDF를 다시 확인해 주세요.");
  }
}
async function post(recipient: Recipient, pdf: Buffer, id: string, rev: number) {
  const cfg = mailConfig();
  if (!cfg.enabled || !transporter) return "off";
  try {
    const result = await transporter.sendMail({
      from: { name: "심다", address: cfg.from! },
      to: { name: "", address: mailbox.parse(recipient.recipient) },
      replyTo: { name: "", address: mailbox.parse(recipient.replyTo) },
      subject: recipient.subject!,
      text: "현장 방문 보고서를 첨부합니다.",
      messageId: id,
      attachments: [{ filename: "현장방문-" + rev + "판.pdf", content: pdf, contentType: "application/pdf" }],
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return result.accepted?.length === 1 ? "accepted" : result.rejected?.length ? "failed" : "review";
  } catch (e) {
    return smtpFailure(e);
  }
}
export class ReportSending {
  constructor(private db: BillingDb, private send = post, private config = mailConfig) {}
  enabled() {
    return this.config().enabled;
  }
  request(id: string, staff: string, input: z.infer<typeof sendInput>) {
    input = sendInput.parse(input);
    return this.db.transaction(async (tx) => {
      const { r } = await scopedReport(tx, id, staff);
      await current(tx, r);
      const digest = fingerprint(input);
      const [prior] = await tx.select().from(approvals).where(
        and(eq(approvals.requestKey, input.key), eq(approvals.requestedBy, staff)),
      );
      if (prior) {
        const s = prior.snapshot as Snapshot;
        if (prior.visitReportId !== id || s.digest !== digest || s.mode !== input.mode) throw conflict();
        return { id: prior.id };
      }
      if (input.mode === "smtp" && !this.enabled()) {
        throw conflict("메일 전송이 꺼져 있습니다. 수동 전달을 선택해 주세요.");
      }
      const owner = await approvalOwner(tx);
      await closeReportRequests(tx, id, "수신처·발송 조건 다시 확인");
      const [rec] = await tx.insert(recipients).values({
        reportId: id,
        recipient: input.recipient,
        replyTo: input.replyTo,
        source: input.source,
        subject: input.subject,
        includeSurvey: false,
        verifiedBy: staff,
        fingerprint: digest,
      }).returning();
      const snapshot: Snapshot = {
        reportId: id,
        rev: r.rev,
        hash: r.hash!,
        mode: input.mode,
        recipientId: rec.id,
        digest,
      };
      const [a] = await tx.insert(approvals).values({
        kind: "visit_report_send",
        visitReportId: id,
        visitRecipientId: rec.id,
        requestedBy: staff,
        assignedTo: owner.id,
        requestKey: input.key,
        targetVersion: r.rev,
        snapshotTotal: 0,
        snapshot,
        state: "pending",
      }).returning({ id: approvals.id });
      await auditVisit(tx, "visit", r.visitId, staff, "update", "보고서 " + r.rev + "판 발송 승인 요청");
      return a;
    });
  }
  private async scoped(tx: BillingTx, id: string, staff: string, mode:"share"|"update"="update") {
    const [hint] = await tx.select({ report: approvals.visitReportId }).from(approvals).where(
      eq(approvals.id, id),
    );
    if (!hint?.report) throw missing();
    const { r, me } = await scopedReport(tx, hint.report, staff,mode);
    if (me.role !== "owner") throw denied();
    const [a] = await tx.select().from(approvals).where(eq(approvals.id, id)).for(mode);
    if (a.assignedTo !== staff || !a.visitRecipientId) throw denied();
    const [rec] = await tx.select().from(recipients).where(eq(recipients.id, a.visitRecipientId));
    const s = a.snapshot as Snapshot;
    if (
      !rec?.recipient || rec.reportId !== r.id || s.reportId !== r.id || s.rev !== r.rev ||
      s.hash !== r.hash || s.recipientId !== rec.id || s.digest !== fingerprint(rec)
    ) throw conflict("발송 조건이 변경되었습니다.");
    const [delivery] = await tx.select().from(deliveries).where(eq(deliveries.approvalId, a.id));
    return { r, a, rec, s, delivery, self: r.createdBy === staff || a.requestedBy === staff };
  }
  detail(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const { a, r, rec, s, delivery, self } = await this.scoped(tx, id, staff,"share");
      return {
        id,
        state: a.state,
        self,
        reportId: r.id,
        visitId: r.visitId,
        rev: r.rev,
        hash: r.hash,
        recipient: rec.recipient,
        replyTo: rec.replyTo,
        subject: rec.subject,
        source: rec.source,
        mode: s.mode,
        proof: proof(s),
        delivery: delivery?.state,
        reason: a.decisionReason ?? a.closedReason,
      };
    });
  }
  async decide(id: string, staff: string, approve: boolean, input: z.infer<typeof decision>) {
    input = decision.parse(input);
    const work = await this.db.transaction(async (tx) => {
      const { a, r, rec, s, delivery, self } = await this.scoped(tx, id, staff);
      if (input.proof !== proof(s)) throw conflict();
      if (a.state !== "pending") {
        if (
          a.decidedBy === staff && ((approve && delivery) || (!approve && a.state === "rejected")) &&
          a.decisionReason === (input.reason || null)
        ) return;
        throw conflict();
      }
      await current(tx, r);
      if (!input.reconfirmed || ((self || !approve) && !input.reason)) {
        throw conflict("PDF와 수신처를 다시 확인하고 사유를 입력해 주세요.");
      }
      const stamp = new Date().toISOString();
      await tx.update(approvals).set({
        state: approve ? "consumed" : "rejected",
        decidedBy: staff,
        decidedAt: stamp,
        decisionVia: "web",
        decisionReason: input.reason || null,
      }).where(eq(approvals.id, id));
      await auditVisit(
        tx,
        "visit",
        r.visitId,
        staff,
        "update",
        "보고서 " + r.rev + "판 발송 " + (approve ? "승인" : "반려"),
      );
      if (!approve) return;
      const messageId = "<" + randomUUID() + "@simda.kr>";
      const [d] = await tx.insert(deliveries).values({
        reportId: r.id,
        approvalId: id,
        mode: s.mode,
        state: s.mode === "smtp" ? "sending" : "pending",
        messageId: s.mode === "smtp" ? messageId : null,
        claimedAt: stamp,
        attempts: s.mode === "smtp" ? 1 : 0,
      }).returning({ id: deliveries.id });
      if (s.mode === "smtp") {
        return { id: d.id, rec, bytes: Buffer.from(r.pdf!), rev: r.rev, visitId: r.visitId, messageId };
      }
    });
    if (work) {
      let state: string;
      try {
        state = await this.send(work.rec, work.bytes, work.messageId, work.rev);
      } catch {
        state = "review";
      }
      await this.db.transaction(async (tx) => {
        const changed = await tx.update(deliveries).set({ state, resultAt: new Date().toISOString() }).where(
          and(eq(deliveries.id, work.id), eq(deliveries.state, "sending")),
        ).returning({ id: deliveries.id });
        if (changed.length) {
          await auditVisit(
            tx,
            "visit",
            work.visitId,
            staff,
            "update",
            "보고서 " + work.rev + "판 " +
              ({ accepted: "메일 서버 접수", failed: "메일 거절", off: "메일 꺼짐" }[state] ??
                "메일 접수 확인 필요"),
          );
        }
      });
    }
    return this.detail(id, staff);
  }
  async manual(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const [a] = await tx.select().from(approvals).where(eq(approvals.id, id));
      if (!a?.visitReportId || a.state !== "consumed") throw missing();
      const { r } = await scopedReport(tx, a.visitReportId, staff);
      const [d] = await tx.select().from(deliveries).where(eq(deliveries.approvalId, id)).for("update");
      if (d?.mode !== "manual" || !["pending", "manual_done"].includes(d.state)) throw conflict();
      if (d.state === "pending") {
        await auditVisit(tx, "visit", r.visitId, staff, "update", "보고서 " + r.rev + "판 수동 전달");
        await tx.update(deliveries).set({
          state: "manual_done",
          resultAt: new Date().toISOString(),
          deliveredBy: staff,
        }).where(eq(deliveries.id, d.id));
      }
      return { id };
    });
  }
}
