import { matchAfterCommit } from "./payment-ledger";
import { releaseForBill } from "./payment-postings";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  erpBills as b,
  erpApprovals as a,
  erpBillIssueAttempts as t,
  erpClients as c,
  type ErpBill,
} from "../../shared/erp-schema";
import { BoltaApiError, isBoltaPointsShortage, type BoltaClient } from "../bolta-client";
import { deadline, expired, seoulDay, snapshotMatches, unavailable, type Submission } from "./billing-domain";
import { closeApproval, hasOpenAttempt, lockBill, logBill, type BillingDb } from "./billing-records";
import { failureMessage, newReference, notReceived, terminalFailure } from "./tax-invoice-sync";
import type { Deadline } from "../../shared/erp-billing";

export type Runtime = { mode: () => string; bolta: () => BoltaClient | null; now: () => Date };
export type Attempt = typeof t.$inferSelect;
export type Evidence = {
  kind: "pending" | "absent" | "failed" | "accepted" | "issued" | "mismatch";
  key?: string;
  nts?: string;
  issuedAt?: string;
  pointsShortage?: boolean;
  postAcknowledged?: boolean;
  message?: string;
};
export function hasReceipt(evidence: Evidence | null) {
  return !!evidence && (evidence.kind === "issued" || evidence.kind === "accepted" || !!evidence.key);
}
export function confirmedAbsent(evidence: Evidence | null, startedAt: string, received: boolean, now: Date) {
  return evidence?.kind === "absent" && !received && now.getTime() - Date.parse(startedAt) >= 30 * 60_000;
}
export async function inspectAttempt(
  bolta: BoltaClient,
  reference: string | null,
  originalKey: string | null,
): Promise<Evidence> {
  let key = originalKey;
  let pointsShortage = false;
  if (reference) {
    try {
      const status = await bolta.getIssueStatus(reference);
      if (
        (status.clientReferenceId && status.clientReferenceId !== reference) ||
        (key && status.issuanceKey && status.issuanceKey !== key)
      )
        return { kind: "mismatch" };
      key = status.issuanceKey || key;
      const failure = failureMessage(status);
      pointsShortage = /POINT|BALANCE|INSUFFICIENT|포인트.{0,12}부족|잔액.{0,8}부족/i.test(
        [status.failure?.code, status.failure?.message, failure].join(" "),
      );
      if (pointsShortage && !key)
        return { kind: "pending", pointsShortage: true, message: "볼타 포인트 충전 후 접수 상태를 확인해 주세요." };
      if (failure && !pointsShortage)
        return { kind: "failed", key: key ?? undefined, message: "볼타에서 이 참조의 발행 거절을 확인했습니다." };
      if (
        !key &&
        status.clientReferenceId === reference &&
        /^(accepted|processing|pending|received)$/i.test(status.status ?? "")
      )
        return { kind: "accepted" };
    } catch (e) {
      if (isBoltaPointsShortage(e))
        return { kind: "pending", pointsShortage: true, message: "볼타 포인트 충전 후 접수 상태를 확인해 주세요." };
      if (e instanceof BoltaApiError && terminalFailure.test(e.code))
        return { kind: "failed", message: "볼타에서 이 참조의 발행 실패를 확인했습니다." };
      if (!notReceived(e)) return { kind: "pending" };
      if (!key) return { kind: "absent" };
    }
  }
  if (!key) return { kind: "pending" };
  try {
    const detail = await bolta.getTaxInvoice(key);
    if (detail.issuanceKey && detail.issuanceKey !== key) return { kind: "mismatch" };
    if (
      detail.issuanceKey === key &&
      typeof detail.ntsTransactionId === "string" &&
      detail.ntsTransactionId.trim() &&
      Number.isFinite(Date.parse(detail.issuedAt))
    ) {
      return { kind: "issued", key, nts: detail.ntsTransactionId.trim(), issuedAt: new Date(detail.issuedAt).toISOString() };
    }
  } catch {
    /* A key remains evidence of acceptance while details are unavailable. */
  }
  return { kind: "accepted", key, pointsShortage };
}
export type Outcome = "issued" | "completed" | "failed" | "skipped";
type Candidate = Pick<ErpBill, "id" | "status" | "contentVersion" | "writtenOn">;
type Claim = { attempt: Attempt; invoice: Submission["invoice"] };
export interface IssueLedger {
  candidate(id: string): Promise<Candidate | undefined>;
  current(id: string, beforePost?: boolean): Promise<Attempt | undefined>;
  claim(bill: Candidate, due: Deadline, bolta: BoltaClient): Promise<Claim | undefined>;
  record(attempt: Attempt, evidence: Evidence): Promise<Outcome>;
  batch(): Promise<string[]>;
  markChecked(id: string): Promise<void>;
}
export async function processBill(id: string, ledger: IssueLedger, rt: Runtime, reconcileOnly = false): Promise<Outcome> {
  if (rt.mode() !== "erp") return "skipped";
  const item = await ledger.candidate(id);
  if (!item || !["approved", "issuing"].includes(item.status)) return "skipped";
  const bolta = rt.bolta();
  if (!bolta) throw unavailable();
  if (item.status === "issuing") {
    const attempt = await ledger.current(id);
    if (!attempt || attempt.environment !== bolta.environment) return "skipped";
    return ledger.record(attempt, await inspectAttempt(bolta, attempt.reference, attempt.issuanceKey));
  }
  if (reconcileOnly) return "skipped";
  const due = await deadline(bolta, item.writtenOn, rt.now);
  const claim = await ledger.claim(item, due, bolta);
  if (!claim) return "skipped";
  const { attempt, invoice } = claim;
  const current = await ledger.current(id, true);
  const now = rt.now();
  if (
    !current ||
    current.reference !== attempt.reference ||
    current.issuanceKey ||
    rt.mode() !== "erp" ||
    due.today !== seoulDay(now) ||
    now.getTime() - Date.parse(attempt.startedAt) >= 60_000
  )
    return "skipped";
  let key: string;
  try {
    ({ issuanceKey: key } = await bolta.issueTaxInvoice(invoice, attempt.reference));
  } catch (e) {
    if (e instanceof BoltaApiError && e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status)) {
      const result = await inspectAttempt(bolta, attempt.reference, null);
      if (isBoltaPointsShortage(e)) {
        result.pointsShortage = true;
        if (!["issued", "accepted"].includes(result.kind))
          result.message = "볼타 포인트를 충전하고 기존 접수를 확인해 주세요.";
      }
      return ledger.record(attempt, result);
    }
    return ledger.record(attempt, { kind: "pending" });
  }
  return ledger.record(attempt, key?.trim() ? { kind: "accepted", key, postAcknowledged: true } : { kind: "pending" });
}

export class DbIssueLedger implements IssueLedger {
  constructor(
    private db: BillingDb,
    private rt: Runtime,
  ) {}
  async candidate(id: string) {
    return (
      await this.db
        .select({ id: b.id, status: b.status, contentVersion: b.contentVersion, writtenOn: b.writtenOn })
        .from(b)
        .where(eq(b.id, id))
    )[0];
  }
  async current(id: string, beforePost = false) {
    const attempts = this.db
      .select({ attempt: t })
      .from(t)
      .innerJoin(b, and(eq(b.id, t.billId), eq(b.boltaReference, t.reference)));
    const eligible = beforePost
      ? attempts.innerJoin(c, and(eq(c.id, b.clientId), eq(c.status, "진행중"), isNull(c.archivedAt)))
      : attempts;
    return (
      await eligible.where(and(eq(b.id, id), eq(b.status, "issuing"), isNull(b.ntsTransactionId), eq(t.state, "pending")))
    )[0]?.attempt;
  }
  async claim(candidate: Candidate, due: Deadline, bolta: BoltaClient) {
    return this.db.transaction(async (tx) => {
      const ctx = await lockBill(tx, candidate.id),
        bill = ctx.bill,
        now = this.rt.now();
      if (
        this.rt.mode() !== "erp" ||
        bill.status !== "approved" ||
        bill.ntsTransactionId ||
        bill.boltaKey ||
        bill.boltaReference ||
        bill.contentVersion !== candidate.contentVersion ||
        due.date !== bill.writtenOn ||
        due.today !== seoulDay(now) ||
        (await hasOpenAttempt(tx, bill.id))
      )
        return;
      const [approval] = await tx
        .select()
        .from(a)
        .where(and(eq(a.kind, "tax_invoice_issue"), eq(a.billId, bill.id), eq(a.state, "approved")))
        .for("update");
      if (!approval) return;
      const submission = approval.snapshot as Submission;
      if (
        due.days < 0 ||
        approval.targetVersion !== bill.contentVersion ||
        !snapshotMatches(submission, ctx, bolta.environment)
      ) {
        const why = due.days < 0 ? expired : "승인 당시 발행 내용 또는 환경이 변경되었습니다.";
        await closeApproval(tx, bill.id, null, why);
        await tx
          .update(b)
          .set({ status: "draft", contentVersion: sql`content_version+1`, updatedAt: sql`now()` })
          .where(eq(b.id, bill.id));
        await logBill(tx, bill.id, null, why, "close_approval");
        return;
      }
      const previous = await tx
        .select({ reference: t.reference })
        .from(t)
        .where(eq(t.billId, bill.id))
        .orderBy(sql`${t.startedAt} desc`, sql`${t.reference} desc`)
        .limit(1);
      let reference = newReference({ id: bill.id, reference: previous[0]?.reference ?? "" }, now);
      for (let collision = 0; collision < 20; collision++) {
        const [attempt] = await tx
          .insert(t)
          .values({
            reference,
            billId: bill.id,
            approvalId: approval.id,
            origin: "erp",
            environment: bolta.environment,
            state: "pending",
            startedAt: now.toISOString(),
          })
          .onConflictDoNothing({ target: t.reference })
          .returning();
        if (!attempt) {
          reference = newReference({ id: bill.id, reference }, now);
          continue;
        }
        await tx.update(a).set({ state: "consumed" }).where(eq(a.id, approval.id));
        await tx
          .update(b)
          .set({
            status: "issuing",
            boltaReference: reference,
            issueError: null,
            lastCheckedAt: null,
            updatedAt: sql`now()`,
          })
          .where(eq(b.id, bill.id));
        await logBill(tx, bill.id, null, "승인된 계산서 발행 시작", "issue", "bill", {
          approvalId: [null, approval.id],
          status: ["approved", "issuing"],
        });
        await logBill(tx, approval.id, null, "결재를 발행에 사용", "issue", "approval");
        return { attempt, invoice: submission.invoice };
      }
      throw unavailable();
    });
  }
  async record(original: Attempt, e: Evidence): Promise<Outcome> {
    const outcome:Outcome=await this.db.transaction(async (tx) => {
      const [bill] = await tx.select().from(b).where(eq(b.id, original.billId)).for("update");
      if (
        !bill ||
        bill.status !== "issuing" ||
        bill.ntsTransactionId ||
        bill.boltaReference !== original.reference ||
        bill.boltaKey !== original.issuanceKey
      )
        return "skipped";
      const [attempt] = await tx.select().from(t).where(eq(t.reference, original.reference)).for("update");
      if (
        !attempt ||
        attempt.state !== "pending" ||
        attempt.issuanceKey !== original.issuanceKey ||
        attempt.environment !== original.environment
      )
        return "skipped";
      const now = this.rt.now(),
        at = now.toISOString();
      const seenReceipt = !!attempt.acceptedAt || !!attempt.postAcknowledged || !!bill.boltaKey;
      const pointsShortage = !!attempt.pointsShortage || !!e.pointsShortage;
      const absent = confirmedAbsent(e, attempt.startedAt, seenReceipt, now);
      // A lookup can report FAILED even when the POST itself was rejected or its outcome was lost.
      // Only a positively acknowledged POST has an independent terminal rejection path.
      const acknowledged = !!attempt.postAcknowledged || !!e.postAcknowledged;
      const failed = absent || (e.kind === "failed" && !pointsShortage && (acknowledged || attempt.origin === "notion")),
        completed = e.kind === "issued";
      const key = e.key ?? bill.boltaKey;
      const message = absent
        ? "30분 이상 경과 후 볼타 미접수 확인"
        : ((pointsShortage && !failed && !completed && !["accepted", "issued"].includes(e.kind)
            ? "볼타 포인트를 충전하고 기존 접수를 확인해 주세요."
            : e.message) ?? (e.kind === "mismatch" ? "볼타 식별자가 달라 확인이 필요합니다." : null));
      await tx
        .update(t)
        .set({
          issuanceKey: key,
          pointsShortage,
          postAcknowledged: acknowledged,
          nonReceiptConfirmedAt: absent ? at : null,
          acceptedAt: attempt.acceptedAt ?? (e.kind === "accepted" || completed ? at : null),
          lastCheckedAt: at,
          state: completed ? "completed" : failed ? "failed" : "pending",
          endedAt: completed || failed ? at : null,
          ntsTransactionId: e.nts ?? null,
          failureReason: message,
        })
        .where(eq(t.reference, original.reference));
      await tx
        .update(b)
        .set({
          status: completed ? "issued" : failed ? "failed" : "issuing",
          lastCheckedAt: at,
          updatedAt: at,
          boltaKey: key,
          ntsTransactionId: e.nts ?? null,
          issuedAt: e.issuedAt ?? null,
          issueError: message,
        })
        .where(eq(b.id, bill.id));
      const accepted = !!key && !bill.boltaKey;
      await logBill(
        tx,
        bill.id,
        null,
        completed
          ? "국세청 승인번호 확인 · 발행 완료"
          : failed
            ? message!
            : accepted
              ? "볼타 발행 접수"
              : (message ?? "기존 발행 상태 대조 · 결과 대기"),
        "reconcile",
      );
      if (failed) await releaseForBill(tx,bill.id,null,"bill_failed");
      return completed ? "completed" : failed ? "failed" : accepted ? "issued" : "skipped";
    });
    if(outcome==="completed") await matchAfterCommit(this.db,{billId:original.billId});
    return outcome;
  }
  async markChecked(id: string) {
    await this.db
      .update(b)
      .set({ lastCheckedAt: this.rt.now().toISOString() })
      .where(and(eq(b.id, id), inArray(b.status, ["approved", "issuing"])));
  }
  async batch() {
    const rows = async (status: "approved" | "issuing") =>
      this.db
        .select({ id: b.id })
        .from(b)
        .where(and(eq(b.status, status), isNull(b.ntsTransactionId)))
        .orderBy(sql`${b.lastCheckedAt} asc nulls first`, asc(b.updatedAt), asc(b.id))
        .limit(20);
    const [pending, approved] = await Promise.all([rows("issuing"), rows("approved")]);
    return [...pending.slice(0, 10), ...approved.slice(0, 10), ...pending.slice(10), ...approved.slice(10)]
      .slice(0, 20)
      .map((r) => r.id);
  }
}
export async function syncErpBills(ledger: IssueLedger, rt: Runtime) {
  const bolta = rt.bolta();
  if (!bolta) throw unavailable();
  const result = { issued: 0, completed: 0, failed: 0, skipped: 0, environment: bolta.environment };
  if (rt.mode() !== "erp") return result;
  for (const id of Array.from(new Set(await ledger.batch()))) {
    try {
      result[await processBill(id, ledger, rt)]++;
    } catch {
      result.skipped++;
    }
    await ledger.markChecked(id);
  }
  return result;
}
