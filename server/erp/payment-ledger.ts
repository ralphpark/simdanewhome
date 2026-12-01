import { accountLock, clearPaypleCandidate, confirmPayple, releasePayple } from "./payple-reconcile";
import { activeBill, audit, releaseRow, touchBank, touchBill } from "./payment-postings";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  erpBankOperations as receipts,
  erpBankTransactions as bank,
  erpBillBankMatches as matches,
  erpBills as bills,
  erpPaymentSettings as settings,
} from "../../shared/erp-schema";
import {
  type AllocationInput,
  classifyInput,
  type DepositQuery,
  historyInput,
  maximumFeeWon,
  type Proposal,
  releaseInput,
  settingsInput,
} from "../../shared/erp-payments";
import { actor, type BillingDb, type BillingTx, lockParties } from "./billing-records";
import { ErpStoreError } from "./error";
import { blockedPartner, eligibleStatuses, matchedAmount, matchingRules, sumWon } from "./payment-rules";
import {
  billFields,
  billPayments,
  choicesFor,
  config,
  deposits,
  finance,
  kstMonth,
  linkFields,
  matchDetail,
  matchFacts,
  snapshotRead,
} from "./payment-reads";

const conflict = (message = "자료가 변경되었습니다. 새로 조회한 뒤 확인해 주세요.") =>
  new ErpStoreError(409, message);
const denied = () => new ErpStoreError(403, "대표만 처리할 수 있습니다.");
async function lockedBank(tx: BillingTx, id: string, version: number) {
  const [row] = await tx.select().from(bank).where(and(eq(bank.id, id), isNull(bank.voidedAt))).for("update");
  if (!row || row.version !== version) throw conflict();
  if (row.direction !== "in") throw conflict("입금만 청구에 연결할 수 있습니다.");
  return row;
}
async function addLink(
  tx: BillingTx,
  row: { id: string },
  line: AllocationInput["lines"][number],
  staffId: string | null,
  evidence: Proposal["autoEvidence"],
) {
  const [l] = await tx.insert(matches).values({
    bankId: row.id,
    billId: line.billId,
    allocatedAmount: line.amount,
    feeWon: line.fee,
    method: evidence ? "auto" : "manual",
    confirmedBy: staffId,
    evidence,
    ruleVersion: evidence ? "1C-2.1" : null,
  }).returning({ id: matches.id });
  await touchBill(tx, line.billId);
  const note = evidence ?? "manual_match";
  await audit(tx, "bill", line.billId, staffId, note, l.id);
  await audit(tx, "bank_transaction", row.id, staffId, note, l.id);
  return l.id;
}
async function writeOnce(
  db: BillingDb,
  staffId: string,
  owner: boolean,
  action: string,
  input: { requestKey: string } & Record<string, unknown>,
  work: (tx: BillingTx, role: "owner" | "member") => Promise<string[]>,
) {
  const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  return db.transaction(async (tx) => {
    const staff = await actor(tx, staffId, owner);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"bank-request/" + input.requestKey},0))`);
    const [receipt] = await tx.select().from(receipts).where(eq(receipts.requestKey, input.requestKey));
    if (receipt) {
      if (receipt.staffId !== staffId || receipt.action !== action || receipt.inputDigest !== digest) {
        throw conflict("이미 다른 작업에 사용한 요청입니다.");
      }
      return { ids: receipt.resultIds };
    }
    const ids = await work(tx, staff.role);
    await tx.insert(receipts).values({
      requestKey: input.requestKey,
      inputDigest: digest,
      staffId,
      action,
      resultIds: ids,
    });
    return { ids };
  });
}
export class PaymentService {
  constructor(private db: BillingDb) {}
  finance(month = kstMonth(), clientId?: string) {
    return snapshotRead(this.db, (tx) => finance(tx, month, clientId));
  }
  deposits(role: "owner" | "member", query: DepositQuery, offset?: number) {
    return snapshotRead(this.db, (tx) => deposits(tx, role, query, offset));
  }
  today(dayKst: string) {
    return snapshotRead(this.db, async tx => {
      const query: DepositQuery = {from:dayKst,to:dayKst,limit:1,page:1,direction:"in",includeBalance:false};
      const all = await deposits(tx, "member", query);
      const review = await deposits(tx, "member", {...query,state:"확인 필요"});
      const {month,total,included,historical,unknown} = await finance(tx,dayKst.slice(0,7));
      return {dayKst,month,hasStatement:all.hasStatement,lastTradedOn:all.lastTradedOn,
        depositCount:all.hasStatement ? all.count : null, depositTotal:all.hasStatement ? all.total : null,
        needsCheckDepositCount:all.hasStatement ? review.count : null, receivableTotal:total,included,historical,unknown};
    });
  }
  detail(id: string, role: "owner" | "member", search: string) {
    return snapshotRead(this.db, (tx) => matchDetail(tx, id, role, search));
  }
  bill(id: string) {
    return snapshotRead(this.db, (tx) => billPayments(tx, id));
  }
  sweep(staffId: string) {
    return autoMatch(this.db, { staffId });
  }
  settings() {
    return config(this.db);
  }
  async configure(id: string, v: z.infer<typeof settingsInput>) {
    return this.db.transaction(async (tx) => {
      await actor(tx, id, true);
      const [previous] = await tx.select().from(settings).where(eq(settings.id, 1)).for("update");
      if (!previous || previous.version !== v.version) throw conflict();
      if (v.autoEnabled && !previous.startOn) throw conflict("첫 은행 자료를 대조한 뒤 켤 수 있습니다.");
      const [next] = await tx.update(settings).set({
        autoEnabled: v.autoEnabled,
        feeLimitWon: v.feeLimitWon ?? previous.feeLimitWon,
        partnerPhrases: Array.from(new Set(v.partnerPhrases)),
        version: previous.version + 1,
      }).where(eq(settings.id, 1)).returning();
      await audit(tx, "payment_settings", null, id, "payment_settings_updated");
      return next;
    });
  }
  confirm(staffId: string, v: AllocationInput) {
    return writeOnce(this.db, staffId, false, "match_confirm", v, async (tx, role) => {
      await accountLock(tx);
      const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1)).for("share");
      if (!cfg) throw conflict();
      const keys = v.lines.map((l) => l.billId);
      const before = await tx.select({ id: bills.id, clientId: bills.clientId }).from(bills).where(
        inArray(bills.id, keys),
      );
      await lockParties(tx, before.map((b) => b.clientId), []);
      const selected = await tx.select(billFields).from(bills).where(
        inArray(bills.id, v.lines.map((l) => l.billId)),
      ).orderBy(asc(bills.id)).for("update");
      if (selected.some((b) => before.find((x) => x.id === b.id)?.clientId !== b.clientId)) throw conflict();
      const row = await lockedBank(tx, v.bankId, v.bankVersion);
      if (row.nonBillReason) throw conflict("청구 아님 분류를 먼저 해제해 주세요.");
      if (
        role !== "owner" &&
        blockedPartner({ partyLabel: row.partyLabel, memo: row.memoMasked }, cfg.partnerPhrases)
      ) {
        throw denied();
      }
      await clearPaypleCandidate(tx, row.id);
      const history = await tx.select(linkFields).from(matches).where(
        and(eq(matches.bankId, row.id), isNull(matches.releasedAt)),
      );
      if (history.some((l) => l.fee > 0)) {
        throw conflict("수수료가 확정된 입금입니다. 기존 연결을 먼저 해제해 주세요.");
      }
      const cashRemaining = row.amount - matchedAmount(history, false);
      if (sumWon(v.lines.map((l) => l.amount)) > cashRemaining) {
        throw conflict("입금의 미배분액을 확인해 주세요.");
      }
      const previous = history.length
        ? await tx.select({ clientId: bills.clientId }).from(bills).where(
          inArray(bills.id, history.map((l) => l.billId)),
        )
        : [];
      if (role !== "owner" && new Set([...previous, ...selected].map((b) => b.clientId)).size > 1) throw denied();
      const ids: string[] = [];
      for (const l of v.lines) {
        const b = selected.find((x) => x.id === l.billId);
        if (
          !b?.clientId || b.total === null || b.paymentVersion !== l.paymentVersion ||
          b.contentVersion !== l.contentVersion || !eligibleStatuses.some((s) => s === b.status)
        ) throw conflict();
        if (history.some((x) => x.billId === b.id)) {
          throw conflict("기존 배분을 해제한 뒤 금액을 다시 입력해 주세요.");
        }
        const remaining = b.total - matchedAmount(await activeBill(tx, b.id), true);
        if (l.amount > remaining) throw conflict("청구의 남은 금액을 확인해 주세요.");
        if (l.fee > maximumFeeWon(v.lines.length, l.amount, cashRemaining, remaining, cfg.feeLimitWon)) {
          throw conflict(
            "수수료는 미배분 입금 전액을 청구 한 건에 배분할 때 청구 부족분과 설정 한도 안에서 입력해 주세요.",
          );
        }
        ids.push(await addLink(tx, row, l, staffId, null));
      }
      await touchBank(tx, row.id);
      return ids;
    });
  }
  release(staffId: string, v: z.infer<typeof releaseInput>) {
    return writeOnce(this.db, staffId, v.reason === "refund", "match_release", v, async (tx, role) => {
      const [l] = await tx.select(linkFields).from(matches).where(eq(matches.id, v.matchId));
      if (!l || l.bankId !== v.bankId) throw conflict();
      const [b] = await tx.select(billFields).from(bills).where(eq(bills.id, l.billId)).for("update");
      const row = await lockedBank(tx, v.bankId, v.bankVersion);
      if (
        role !== "owner" &&
        blockedPartner({ partyLabel: row.partyLabel, memo: row.memoMasked }, (await config(tx)).partnerPhrases)
      ) {
        throw denied();
      }
      if (l.releasedAt || b.paymentVersion !== v.paymentVersion) throw conflict();
      await releaseRow(tx, l, staffId, v.reason);
      await touchBill(tx, b.id);
      return [l.id];
    });
  }
  classify(staffId: string, v: z.infer<typeof classifyInput>) {
    return writeOnce(this.db, staffId, true, "match_classify", v, async (tx) => {
      await accountLock(tx);
      const row = await lockedBank(tx, v.bankId, v.bankVersion);
      const active = await tx.select({ id: matches.id }).from(matches).where(
        and(eq(matches.bankId, row.id), isNull(matches.releasedAt)),
      ).limit(1);
      if (active.length) throw conflict("입금 연결을 먼저 해제해 주세요.");
      if (v.reason === "payple_withdrawal") {
        await confirmPayple(tx, row.id, v.withdrawalId);
      } else {
        if (row.nonBillReason === "payple_withdrawal") await releasePayple(tx, row.id);
        await clearPaypleCandidate(tx, row.id);
      }
      await tx.update(bank).set({ nonBillReason: v.reason, autoBlocked: true, version: row.version + 1 }).where(
        eq(bank.id, row.id),
      );
      await audit(
        tx,
        "bank_transaction",
        row.id,
        staffId,
        v.reason ? `non_bill_${v.reason}` : "non_bill_reverted",
      );
      return [row.id];
    });
  }
  checkHistory(staffId: string, id: string, v: z.infer<typeof historyInput>) {
    return writeOnce(this.db, staffId, true, "match_history", { ...v, billId: id }, async (tx) => {
      const [b] = await tx.select(billFields).from(bills).where(eq(bills.id, id)).for("update");
      const { startOn } = await config(tx);
      if (
        !b || !startOn || b.checkedAt || b.status !== "issued" || b.paymentVersion !== v.paymentVersion ||
        (!b.sourceId && b.writtenOn && b.writtenOn >= startOn)
      ) throw conflict();
      await tx.update(bills).set({
        paymentHistoryCheckedAt: sql`clock_timestamp()`,
        paymentVersion: b.paymentVersion + 1,
      }).where(eq(bills.id, id));
      await audit(tx, "bill", id, staffId, "payment_history_checked");
      return [id];
    });
  }
}
// Serializable isolation also covers competing deposits or bills inserted during the match.
export async function autoMatch(db: BillingDb, scope: { batchId?: string; billId?: string; staffId?: string }) {
  const maxAttempts = 3;
  for (let attempt = 1;; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        if (scope.staffId) await actor(tx, scope.staffId, true);
        const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1)).for("share");
        if (!cfg?.autoEnabled || !cfg.startOn) return { count: 0 };
        const [bill] = scope.billId
          ? await tx.select({ total: bills.totalAmount, status: bills.status }).from(bills).where(
            eq(bills.id, scope.billId),
          )
          : [];
        if (scope.billId && (!bill?.total || bill.status !== "issued")) return { count: 0 };
        const candidates = await tx.select({ id: bank.id, amount: bank.amount }).from(bank).where(and(
          eq(bank.direction, "in"),
          isNull(bank.nonBillReason),
          isNull(bank.voidedAt),
          scope.batchId ? eq(bank.importId, scope.batchId) : undefined,
          bill?.total ? eq(bank.amount, bill.total) : undefined,
        ));
        if (!candidates.length) return { count: 0 };
        const ids = new Set(candidates.map((c) => c.id));
        const facts = await matchFacts(
            tx,
            undefined,
            scope.batchId || scope.billId ? Array.from(new Set(candidates.map((c) => c.amount))) : undefined,
          ),
          choices = choicesFor(facts);
        const wanted = facts.banks.flatMap((row) => {
          if (!ids.has(row.id)) return [];
          return matchingRules(row, facts, choices).proposals.filter((p) =>
            p.autoEvidence && (!scope.billId || p.billIds[0] === scope.billId)
          ).map((p) => ({ row, billId: p.billIds[0], evidence: p.autoEvidence }));
        }).sort((a, b) => a.billId.localeCompare(b.billId) || a.row.id.localeCompare(b.row.id));
        const counts = new Map<string, number>();
        for (const w of wanted) counts.set(w.billId, (counts.get(w.billId) ?? 0) + 1);
        let count = 0;
        for (const w of wanted) {
          if (counts.get(w.billId) !== 1) continue;
          const bill = choices.find((b) => b.id === w.billId)!;
          await tx.select({ id: bills.id }).from(bills).where(eq(bills.id, w.billId)).for("update");
          await lockedBank(tx, w.row.id, w.row.bankVersion);
          await addLink(
            tx,
            w.row,
            {
              billId: bill.id,
              contentVersion: bill.contentVersion,
              paymentVersion: bill.paymentVersion,
              amount: w.row.amount,
              fee: 0,
            },
            null,
            w.evidence,
          );
          await touchBank(tx, w.row.id);
          count++;
        }
        return { count };
      }, { isolationLevel: "serializable" });
    } catch (error) {
      const e = error as { code?: string; cause?: { code?: string } };
      const retryable = (error instanceof ErpStoreError && error.status === 409) ||
        ["40001", "40P01"].includes(e.cause?.code ?? e.code ?? "");
      if (!retryable || attempt >= maxAttempts) throw error;
    }
  }
}

// The bank import or issuance is already committed here. The owner can retry the same matching rules from the workspace.
export async function matchAfterCommit(
  db: BillingDb,
  scope: { batchId?: string; billId?: string },
): Promise<{ warning?: string }> {
  try {
    await autoMatch(db, scope);
    return {};
  } catch {
    console.warn("[erp] 수납 자동 대조 재시도 필요");
    return {
      warning: "자동 연결을 완료하지 못했습니다. 대표가 짝 맞추기에서 기존 자료 자동 대조를 실행해 주세요.",
    };
  }
}
