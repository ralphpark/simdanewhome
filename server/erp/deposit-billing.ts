import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  erpBankTransactions as bank,
  erpBillBankMatches as matches,
  erpBills as bills,
  erpClients as clients,
} from "../../shared/erp-schema";
import type { DepositSource } from "../../shared/erp-slack-bank";
import type { BillingTx } from "./billing-records";
import { conflict } from "./billing-domain";
import { audit, touchBank, touchBill } from "./payment-postings";
import { config } from "./payment-reads";
import { blockedPartner, eligibleStatuses } from "./payment-rules";

export function depositFingerprint(base: string, source?: DepositSource) {
  return source
    ? createHash("sha256").update(JSON.stringify([base, source.bankId, source.bankVersion, source.amount])).digest(
      "hex",
    )
    : base;
}
export async function availableDeposit(tx: BillingTx, id: string, lock=false) {
  const query=tx.select().from(bank).where(and(eq(bank.id,id),isNull(bank.voidedAt)));
  const [row]=await (lock?query.for("update"):query);
  if (
    !row || row.direction !== "in" || row.nonBillReason ||
    blockedPartner({ partyLabel: row.partyLabel, memo: row.memoMasked }, (await config(tx)).partnerPhrases)
  ) {
    throw conflict("청구에 연결할 수 있는 입금을 다시 선택해 주세요.");
  }
  const links = await tx.select().from(matches).where(and(eq(matches.bankId, id), isNull(matches.releasedAt)));
  const remaining = row.amount - links.reduce((sum, l) => sum + l.allocatedAmount, 0);
  if (remaining <= 0 || links.some((l) => l.feeWon > 0)) {
    throw conflict("이미 배분된 입금입니다. 기존 청구 연결을 확인해 주세요.");
  }
  return { id: row.id, bankVersion: row.version, remaining, partyLabel: row.partyLabel };
}
export async function depositPayers(tx: BillingTx, id: string) {
  const row = await availableDeposit(tx, id);
  const payer = row.partyLabel?.trim().normalize("NFC");
  const list = payer
    ? await tx.select({ id: clients.id, name: clients.name, payerNames: clients.payerNames }).from(clients).where(
      isNull(clients.archivedAt),
    )
    : [];
  const matched = list.filter((c) => c.payerNames?.split(",").some((n) => n.trim().normalize("NFC") === payer))
    .map(({ id, name }) => ({ id, name }));
  const open = matched.length
    ? await tx.select({ id: bills.id, billNo: bills.billNo, total: bills.totalAmount }).from(bills)
      .where(and(inArray(bills.clientId, matched.map((c) => c.id)), inArray(bills.status, [...eligibleStatuses])))
    : [];
  const active = open.length
    ? await tx.select({ id: matches.billId, amount: matches.allocatedAmount, fee: matches.feeWon }).from(matches)
      .where(and(inArray(matches.billId, open.map((b) => b.id)), isNull(matches.releasedAt)))
    : [];
  const paid = new Map<string, number>();
  for (const l of active) paid.set(l.id, (paid.get(l.id) ?? 0) + l.amount + l.fee);
  const existing = open.filter((b) => b.total !== null && b.total - (paid.get(b.id) ?? 0) === row.remaining);
  return { ...row, clients: matched, existing: existing.slice(0, 10).map((b) => b.billNo ?? b.id) };
}
export async function checkDeposit(tx: BillingTx, source: DepositSource, total: number | null, lock=false) {
  const row = await availableDeposit(tx, source.bankId,lock);
  if (row.bankVersion !== source.bankVersion || row.remaining !== source.amount || total !== source.amount) {
    throw conflict("입금 잔여액이나 청구 합계가 달라졌습니다. 입금을 다시 조회해 주세요.");
  }
}
export async function attachDeposit(
  tx: BillingTx,
  source: DepositSource,
  billId: string,
  approvalId: string,
  staffId: string,
) {
  const [link] = await tx.insert(matches).values({
    bankId: source.bankId,
    billId,
    allocatedAmount: source.amount,
    feeWon: 0,
    origin: "deposit_bill",
    originApprovalId: approvalId,
    method: "manual",
    confirmedBy: staffId,
  }).returning({ id: matches.id });
  await touchBank(tx, source.bankId);
  await touchBill(tx, billId);
  await audit(tx, "bill", billId, staffId, "manual_match", link.id);
  await audit(tx, "bank_transaction", source.bankId, staffId, "manual_match", link.id);
}
