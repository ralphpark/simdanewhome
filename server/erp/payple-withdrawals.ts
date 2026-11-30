import { and, asc, desc, eq, isNull, or, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { erpApprovals as a, erpStaff as s } from "../../shared/erp-schema";
import { paypleSettings as settings, paypleWithdrawals as w } from "../../shared/erp-payple-schema";
import {
  type completionInput,
  type HubEnvironment,
  type preferencesInput,
  type WithdrawalInput,
  type WithdrawalSnapshot,
} from "../../shared/erp-payple";
import { actor, type Approval, type BillingDb, type BillingTx, logBill } from "./billing-records";
import { conflict, type DecisionInput, denied, missing } from "./billing-domain";
import { ErpStoreError } from "./error";
import { checkDm } from "./slack-billing";
import type { SlackInteraction } from "../../shared/erp-slack-billing";
import { accountLock, reconcilePayple } from "./payple-reconcile";

async function locked(tx: BillingTx, id: string) {
  const [hint] = await tx.select({ wid: a.withdrawalId }).from(a).where(eq(a.id, id));
  if (!hint?.wid) throw missing();
  const [row] = await tx.select().from(w).where(eq(w.id, hint.wid)).for("update");
  const [approval] = await tx.select().from(a).where(eq(a.id, id)).for("update");
  if (!row || approval?.kind !== "payple_withdrawal") throw missing();
  return { row, approval };
}
function snapshotOf(row: typeof w.$inferSelect, assignedTo: string): WithdrawalSnapshot {
  return {
    version: row.version,
    amount: row.amount,
    environment: row.environment,
    merchant: "simda.me",
    accountAlias: "주거래",
    printContent: row.printContent,
    reason: row.reason,
    assignedTo,
  };
}
function current(row: typeof w.$inferSelect, a: Approval, version: number) {
  if (
    row.version !== version || a.targetVersion !== version || a.snapshotTotal !== row.amount ||
    row.accountAlias !== "주거래" || row.merchant !== "simda.me" ||
    !isDeepStrictEqual(a.snapshot, snapshotOf(row, a.assignedTo))
  ) throw conflict("신청 내용이 변경되어 다시 결재해야 합니다.");
}
export class PaypleWithdrawals {
  constructor(private db: BillingDb, private now = Date.now) {}
  list(environment: HubEnvironment, approvalId?: string) {
    return this.db.select({
      row: w,
      id: a.id,
      state: a.state,
      assignedTo: a.assignedTo,
      requestedBy: a.requestedBy,
      snapshot: a.snapshot,
      requestedAt: a.requestedAt,
      decisionReason: a.decisionReason,
      closedReason: a.closedReason,
      decidedAt: a.decidedAt,
    })
      .from(a).innerJoin(w, eq(w.id, a.withdrawalId)).where(
        approvalId ? eq(a.id, approvalId) : eq(w.environment, environment),
      )
      .orderBy(desc(a.requestedAt), desc(a.id)).limit(100);
  }
  owners() {
    return this.db.select({ id: s.id, name: s.name }).from(s).where(
      and(
        eq(s.role, "owner"),
        eq(s.active, true),
        isNull(s.archivedAt),
        or(isNull(s.lockedUntil), sql`${s.lockedUntil}<=now()`),
      ),
    ).orderBy(asc(s.name));
  }
  submit(staffId: string, input: WithdrawalInput, revision?: { id: string; expectedVersion: number }) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await actor(tx, input.assignedTo, true);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"payple-submit/" + staffId},0))`);
      const { requestKey, assignedTo, ...fields } = input;
      const version = revision ? revision.expectedVersion + 1 : 1;
      const snapshot: WithdrawalSnapshot = { ...fields, assignedTo, version };
      const [prior] = await tx.select().from(a).where(
        and(eq(a.requestedBy, staffId), eq(a.requestKey, requestKey)),
      );
      if (prior) {
        if (prior.kind !== "payple_withdrawal" || !isDeepStrictEqual(prior.snapshot, snapshot)) {
          throw conflict();
        }
        if (revision && (await locked(tx, revision.id)).row.id !== prior.withdrawalId) throw conflict();
        return { id: prior.id };
      }
      let target: string;
      if (revision) {
        const { row, approval } = await locked(tx, revision.id);
        if (
          row.startedAt || row.version !== revision.expectedVersion ||
          approval.targetVersion !== row.version ||
          row.environment !== input.environment
        ) throw conflict();
        if (["approved", "pending"].includes(approval.state)) {
          await tx.update(a).set({
            state: "closed",
            closedAt: sql`now()`,
            closedReason: "내용 변경 · 새 결재 요청",
          }).where(eq(a.id, approval.id));
          await logBill(tx, approval.id, staffId, "내용 변경 · 새 결재 요청", "close_approval", "approval");
        }
        await tx.update(w).set({ ...fields, version }).where(eq(w.id, row.id));
        target = row.id;
      } else {
        const [row] = await tx.insert(w).values({ ...fields, version }).returning({ id: w.id });
        target = row.id;
      }
      const [approval] = await tx.insert(a).values({
        kind: "payple_withdrawal",
        withdrawalId: target,
        state: "pending",
        targetVersion: version,
        snapshot,
        snapshotTotal: input.amount,
        requestedBy: staffId,
        assignedTo,
        requestKey,
      }).returning({ id: a.id });
      await logBill(tx, approval.id, staffId, "페이플 예치금 꺼내기 신청", "request_approval", "approval");
      return { id: approval.id };
    });
  }
  decide(
    id: string,
    staffId: string,
    decision: "approve" | "reject" | "inspect",
    input: DecisionInput,
    click?: SlackInteraction,
  ) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true, click?.slackUserId);
      const { row, approval } = await locked(tx, id);
      if (approval.assignedTo !== staffId) throw denied();
      if (click) checkDm(approval, click);
      current(row, approval, input.expectedVersion);
      const self = approval.requestedBy === staffId;
      const inspection = { self, withdrawal: snapshotOf(row, staffId) };
      if (decision === "inspect") {
        if (approval.state !== "pending") throw conflict();
        return inspection;
      }
      if (
        (decision === "reject" || self) && !input.reason ||
        (decision === "approve" && self && !input.reconfirmed)
      ) {
        throw new ErpStoreError(400, "내용을 재확인하고 사유를 입력해 주세요.");
      }
      const state = decision === "approve" ? "approved" : "rejected";
      if (approval.state !== "pending") {
        if (
          (approval.state === state || (state === "approved" && approval.state === "consumed")) &&
          approval.decidedBy === staffId && approval.decisionReason === (input.reason ?? null)
        ) return inspection;
        throw conflict();
      }
      await tx.update(a).set({
        state,
        decidedBy: staffId,
        decidedAt: sql`now()`,
        decisionReason: input.reason ?? null,
        decisionVia: click ? "slack" : "web",
      }).where(eq(a.id, id));
      await logBill(
        tx,
        id,
        staffId,
        "페이플 꺼내기 " + (decision === "approve" ? "승인" : "반려"),
        decision,
        "approval",
      );
      return inspection;
    });
  }
  action(id: string, staffId: string, action: "start" | "withdraw", version: number) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      if (action === "start") {
        const [target] = await tx.select({ assigned: a.assignedTo }).from(a).where(eq(a.id, id));
        if (!target) throw missing();
        await actor(tx, target.assigned, true);
      }
      const { row, approval } = await locked(tx, id);
      current(row, approval, version);
      if (action === "withdraw") {
        if (!["pending", "approved"].includes(approval.state) || row.startedAt) throw conflict();
        await tx.update(a).set({ state: "closed", closedAt: sql`now()`, closedReason: "대표 철회" }).where(
          eq(a.id, id),
        );
        await logBill(tx, id, staffId, "페이플 꺼내기 철회", "withdraw", "approval");
      } else {
        if (approval.state === "consumed" && row.startedBy === staffId) return { id };
        if (approval.state !== "approved" || row.startedAt) {
          throw conflict("승인된 신청만 실행을 시작할 수 있습니다.");
        }
        await tx.update(a).set({ state: "consumed" }).where(eq(a.id, id));
        await tx.update(w).set({ startedBy: staffId, startedAt: sql`clock_timestamp()` }).where(
          eq(w.id, row.id),
        );
        await logBill(tx, id, staffId, "승인 사용 · 대표가 페이플 관리자 작업 시작", "update", "approval");
      }
      return { id };
    });
  }
  record(id: string, staffId: string, v: z.infer<typeof completionInput>) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await accountLock(tx);
      const { row, approval } = await locked(tx, id);
      current(row, approval, v.expectedVersion);
      if (approval.state !== "consumed" || !row.startedAt) throw conflict();
      if (row.manualRef) {
        if (
          row.manualRef !== v.manualRef || row.netWon !== v.netWon ||
          Date.parse(row.completedAt!) !== Date.parse(v.completedAt)
        ) throw conflict();
        return { id };
      }
      if (
        Date.parse(v.completedAt) < Date.parse(row.startedAt) || Date.parse(v.completedAt) > this.now() ||
        v.netWon > row.amount
      ) {
        throw conflict("실지급액과 페이플 관리자 완료 시각을 확인해 주세요.");
      }
      await tx.update(w).set({
        manualRef: v.manualRef,
        netWon: v.netWon,
        completedAt: v.completedAt,
        recordedBy: staffId,
        recordedAt: sql`clock_timestamp()`,
      }).where(eq(w.id, row.id));
      await logBill(tx, id, staffId, "페이플 관리자 완료 증빙 기록", "update", "approval");
      if (row.environment === "live") await reconcilePayple(tx, [row.printContent]);
      return { id };
    });
  }
  configure(staffId: string, v: z.infer<typeof preferencesInput>) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await accountLock(tx);
      const [previous] = await tx.select().from(settings).where(eq(settings.id, 1)).for("update");
      if (previous.bankField && v.bankField !== previous.bankField) {
        const [matched] = await tx.select({ id: w.id }).from(w).where(sql`${w.bankId} is not null`).limit(1);
        if (matched) throw conflict("기존 페이플 출금 분류를 해제한 뒤 은행 칸을 변경해 주세요.");
      }
      await tx.update(settings).set(v).where(eq(settings.id, 1));
      if (v.bankField !== previous.bankField) await reconcilePayple(tx);
      return { success: true };
    });
  }
}
