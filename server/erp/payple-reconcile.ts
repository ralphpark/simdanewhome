import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { erpBankTransactions as b, erpBillBankMatches as matches } from "../../shared/erp-schema";
import { paypleSettings as settings, paypleWithdrawals as w } from "../../shared/erp-payple-schema";
import { conflict } from "./billing-domain";
import type { BillingTx } from "./billing-records";

export const accountLock = (tx: BillingTx) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('bank-account/주거래',0))`);
export function codesIn(rows: { partyLabel: string | null; memoMasked: string | null }[]) {
  return Array.from(
    new Set(
      rows.flatMap((r) => [r.partyLabel, r.memoMasked]).filter((s): s is string =>
        !!s && /^심다[A-Z0-9]{4}$/.test(s)
      ),
    ),
  );
}
export function bankWindow(completedAt: string) {
  const first = new Date(Date.parse(completedAt) + 9 * 3600000).toISOString().slice(0, 10);
  const end = new Date(first + "T00:00:00Z");
  for (let weekdays = 0; weekdays < 3;) {
    end.setUTCDate(end.getUTCDate() + 1);
    if (end.getUTCDay() !== 0 && end.getUTCDay() !== 6) weekdays++;
  }
  return { first, last: end.toISOString().slice(0, 10) };
}
type BankEvidence = Pick<
  typeof b.$inferSelect,
  "direction" | "amount" | "tradedOn" | "accountAlias" | "memoMasked" | "partyLabel" | "voidedAt"
>;
type Proof = Pick<
  typeof w.$inferSelect,
  "completedAt" | "netWon" | "environment" | "manualRef" | "accountAlias" | "printContent"
>;
export function exactEvidence(row: BankEvidence, proof: Proof, field: "memo" | "party") {
  if (
    proof.environment !== "live" || !proof.manualRef || !proof.completedAt || row.voidedAt ||
    row.direction !== "in" ||
    row.accountAlias !== proof.accountAlias || row.amount !== proof.netWon ||
    (field === "memo" ? row.memoMasked : row.partyLabel) !== proof.printContent
  ) return false;
  const { first, last } = bankWindow(proof.completedAt);
  return row.tradedOn >= first && row.tradedOn <= last;
}
// The account lock serializes imports, withdrawal evidence, field changes and owner classification.
async function candidateFor(tx: BillingTx, proof: typeof w.$inferSelect, field: "memo" | "party" | null) {
  if (!field || !proof.completedAt || !proof.manualRef || proof.bankId || proof.unlinkedAt) return null;
  const rows = await tx.select().from(b).where(and(
    eq(field === "memo" ? b.memoMasked : b.partyLabel, proof.printContent),
    eq(b.accountAlias, proof.accountAlias),
    eq(b.amount, proof.netWon!),
    eq(b.direction, "in"),
    isNull(b.voidedAt),
  ));
  const candidates = rows.filter((row) => exactEvidence(row, proof, field));
  const [row] = candidates;
  if (candidates.length !== 1 || row.nonBillReason || row.autoBlocked) return null;
  const [prior] = await tx.select({ id: matches.id }).from(matches).where(eq(matches.bankId, row.id)).limit(
    1,
  );
  return prior ? null : row.id;
}
export async function reconcilePayple(tx: BillingTx, codes?: string[]) {
  if (codes && !codes.length) return;
  const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1));
  const proofs = await tx.select().from(w).where(
    and(
      eq(w.environment, "live"),
      isNull(w.bankId),
      isNull(w.unlinkedAt),
      codes ? inArray(w.printContent, codes) : undefined,
    ),
  ).orderBy(w.id).for("update");
  for (const proof of proofs) {
    const candidateBankId = await candidateFor(tx, proof, cfg?.bankField ?? null);
    if (candidateBankId !== proof.candidateBankId) {
      await tx.update(w).set({ candidateBankId }).where(eq(w.id, proof.id));
    }
  }
}
// PaymentService.classify holds the owner's staff lock, account lock and the target bank row lock.
export async function confirmPayple(tx: BillingTx, bankId: string, withdrawalId: string) {
  const [proof] = await tx.select().from(w).where(eq(w.id, withdrawalId)).for("update");
  const [cfg] = await tx.select().from(settings).where(eq(settings.id, 1));
  if (
    !proof || proof.candidateBankId !== bankId ||
    await candidateFor(tx, proof, cfg?.bankField ?? null) !== bankId
  ) {
    throw conflict("페이플 출금 후보가 달라졌습니다. 원본과 다시 대조해 주세요.");
  }
  await tx.update(w).set({ candidateBankId: null, bankId }).where(eq(w.id, proof.id));
}
export async function clearPaypleCandidate(tx: BillingTx, bankId: string) {
  await tx.update(w).set({ candidateBankId: null }).where(eq(w.candidateBankId, bankId));
}
export async function releasePayple(tx: BillingTx, bankId: string) {
  await tx.update(w).set({ bankId: null, unlinkedAt: sql`now()` }).where(eq(w.bankId, bankId));
}
