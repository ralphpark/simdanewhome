import type { PaymentActivityCode, ReleaseReason } from "../../shared/erp-payments";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  erpActivity,
  erpBankTransactions as bank,
  erpBillBankMatches as matches,
  erpBills as bills,
} from "../../shared/erp-schema";
import type { BillingTx } from "./billing-records";
import { ErpStoreError } from "./error";
import { linkFields } from "./payment-reads";

export async function audit(
  tx: BillingTx,
  entity: "bill" | "bank_transaction" | "payment_settings",
  id: string | null,
  staffId: string | null,
  note: PaymentActivityCode,
  matchId?: string,
) {
  await tx.insert(erpActivity).values({
    entity,
    entityId: id,
    action: "update",
    staffId,
    note,
    ...(matchId && { changes: { matchId: [null, matchId] as [null, string] } }),
    createdAt: sql`clock_timestamp()`,
  });
}
export const activeBill = (tx: BillingTx, id: string) =>
  tx.select(linkFields).from(matches).where(and(eq(matches.billId, id), isNull(matches.releasedAt)));
export const touchBill = (tx: BillingTx, id: string) =>
  tx.update(bills).set({ paymentVersion: sql`payment_version + 1` }).where(eq(bills.id, id));
export const touchBank = (tx: BillingTx, id: string) =>
  tx.update(bank).set({ version: sql`version + 1` }).where(eq(bank.id, id));
export async function assertUnallocated(tx: BillingTx, id: string) {
  if ((await activeBill(tx, id)).length) throw new ErpStoreError(409, "입금 연결을 먼저 해제해 주세요.");
}
export async function releaseRow(
  tx: BillingTx,
  l: { id: string; billId: string; bankId: string },
  staffId: string | null,
  reason: ReleaseReason,
) {
  await tx.update(matches).set({ releasedAt: sql`clock_timestamp()`, releasedBy: staffId, releaseReason: reason })
    .where(and(eq(matches.id, l.id), isNull(matches.releasedAt)));
  await touchBank(tx, l.bankId);
  await audit(tx, "bank_transaction", l.bankId, staffId, reason, l.id);
  await audit(tx, "bill", l.billId, staffId, reason, l.id);
}
// Billing callers hold the bill row lock. Lock related deposits in one stable order.
export async function releaseForBill(
  tx: BillingTx,
  id: string,
  staffId: string | null,
  reason: "bill_rejected" | "bill_withdrawn" | "bill_failed",
) {
  const links = await activeBill(tx, id);
  if (!links.length) return;
  await tx.select({ id: bank.id }).from(bank).where(inArray(bank.id, links.map((l) => l.bankId))).orderBy(
    asc(bank.id),
  ).for("update");
  for (const l of links) await releaseRow(tx, l, staffId, reason);
  await touchBill(tx, id);
}
