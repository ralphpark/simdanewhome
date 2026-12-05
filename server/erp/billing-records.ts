import { releaseForBill } from "./payment-postings";
import { and, asc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import {
  erpBills as b,
  erpApprovals as a,
  erpBillIssueAttempts as attempts,
  erpClients,
  erpSites,
  erpStaff,
  erpActivity,
  type ActivityChanges,
  type ActivityEntry,
  type ErpBill,
} from "../../shared/erp-schema";
import { redactBoltaSensitiveText } from "../bolta-client";
import type { db as appDb } from "../db";
import { conflict, denied, missing, type BillContext } from "./billing-domain";
import { BillingRuleError, ErpStoreError } from "./error";

export type BillingDb = typeof appDb;
export type BillingTx = Parameters<Parameters<BillingDb["transaction"]>[0]>[0];
export type Approval = typeof a.$inferSelect;
export async function actor(tx: BillingTx, id: string, owner = false, slackUserId?: string) {
  const [staff] = await tx
    .select({ id: erpStaff.id, role: erpStaff.role })
    .from(erpStaff)
    .where(
      and(
        eq(erpStaff.id, id),
        slackUserId ? eq(erpStaff.slackUserId, slackUserId) : undefined,
        eq(erpStaff.active, true),
        isNull(erpStaff.archivedAt),
        or(isNull(erpStaff.lockedUntil), sql`${erpStaff.lockedUntil} <= now()`),
      ),
    )
    .for("share");
  if (!staff) throw new ErpStoreError(403, "활성 직원만 이용할 수 있습니다.");
  if (owner && staff.role !== "owner") throw denied();
  return staff;
}
export async function lockParties(
  tx: BillingTx,
  clientIds: (string | null | undefined)[],
  siteIds: (string | null | undefined)[],
) {
  const ids = (values: (string | null | undefined)[]) => values.filter((v): v is string => !!v);
  const clients = await tx
    .select()
    .from(erpClients)
    .where(inArray(erpClients.id, ids(clientIds)))
    .orderBy(asc(erpClients.id))
    .for("share");
  const sites = await tx
    .select()
    .from(erpSites)
    .where(inArray(erpSites.id, ids(siteIds)))
    .orderBy(asc(erpSites.id))
    .for("share");
  return { clients, sites };
}
export async function lockBill(
  tx: BillingTx,
  id: string,
  target: { clientId?: string | null; siteId?: string | null } = {},
) {
  const [before] = await tx.select({ clientId: b.clientId, siteId: b.siteId }).from(b).where(eq(b.id, id));
  if (!before) throw missing();
  const parties = await lockParties(tx, [before.clientId, target.clientId], [before.siteId, target.siteId]);
  const [bill] = await tx.select().from(b).where(eq(b.id, id)).for("update");
  if (!bill || before.clientId !== bill.clientId || before.siteId !== bill.siteId) throw conflict();
  return {
    bill,
    ...parties,
    client: parties.clients.find((c) => c.id === bill.clientId),
    site: parties.sites.find((s) => s.id === bill.siteId),
  };
}
export function validParties(
  clientId: string | null | undefined,
  siteId: string | null | undefined,
  parties: Awaited<ReturnType<typeof lockParties>>,
) {
  if (clientId && !parties.clients.some((c) => c.id === clientId && !c.archivedAt))
    throw conflict("사용 중인 거래처를 선택해 주세요.");
  if (siteId && !parties.sites.some((s) => s.id === siteId && s.clientId === clientId && !s.archivedAt))
    throw conflict("거래처에 속한 현장을 선택해 주세요.");
}
export async function logBill(
  tx: BillingTx,
  entityId: string,
  staffId: string | null,
  note: string,
  action: ActivityEntry["action"],
  entity: "bill" | "approval" = "bill",
  changes?: ActivityChanges,
) {
  await tx.insert(erpActivity).values({
    entity,
    entityId,
    staffId,
    note: redactBoltaSensitiveText(note),
    action,
    changes,
    createdAt: sql`clock_timestamp()`,
  });
}
export async function closeApproval(tx: BillingTx, id: string, staff: string | null, reason: string) {
  const closed = await tx
    .update(a)
    .set({ state: "closed", closedReason: reason, closedAt: sql`now()` })
    .where(and(eq(a.billId, id), inArray(a.state, ["pending", "approved"])))
    .returning({ id: a.id });
  if (closed.length) await releaseForBill(tx,id,staff,"bill_withdrawn");
  for (const row of closed) await logBill(tx, row.id, staff, reason, "close_approval", "approval");
}
export async function invalidateMasterBills(
  tx: BillingTx,
  entity: string,
  id: string,
  changes: object | null,
  staffId: string | null,
) {
  const fields =
    entity === "client"
      ? [
          "name",
          "legalName",
          "businessNumber",
          "representative",
          "invoiceEmail",
          "businessType",
          "businessItem",
          "address",
          "archivedAt",
        ]
      : entity === "site"
        ? ["name", "clientId", "archivedAt"]
        : [];
  const statusChange = changes && "status" in changes ? changes.status : null;
  const stoppedClient = entity === "client" && Array.isArray(statusChange) && statusChange[1] !== "진행중";
  if (!stoppedClient && !fields.some((k) => changes && Object.hasOwn(changes, k))) return;
  const affected = await tx
    .select({ id: b.id })
    .from(b)
    .where(and(eq(entity === "client" ? b.clientId : b.siteId, id), inArray(b.status, ["draft", "requested", "approved"])))
    .orderBy(asc(b.id))
    .for("update");
  for (const row of affected) {
    const reason = entity === "client" ? "거래처 발행정보 변경" : "현장 정보 변경";
    await closeApproval(tx, row.id, staffId, reason);
    await tx
      .update(b)
      .set({ status: "draft", contentVersion: sql`content_version + 1`, updatedAt: sql`now()` })
      .where(eq(b.id, row.id));
    await logBill(tx, row.id, staffId, reason, "update");
  }
}
export async function invalidateOwnerBills(tx: BillingTx, ownerId: string, staffId: string) {
  const withdrawn = await tx.update(a).set({state:"closed",closedReason:"지정 승인자 권한 변경",closedAt:sql`now()`})
    .where(and(inArray(a.kind,["payple_withdrawal","quote_send","visit_report_send"]),eq(a.assignedTo,ownerId),inArray(a.state,["approved","pending"]))).returning({id:a.id});
  for (const row of withdrawn) await logBill(tx,row.id,staffId,"지정 승인자 권한 변경","close_approval","approval");
  const rows = await tx
    .select({ id: b.id })
    .from(b)
    .innerJoin(a, eq(a.billId, b.id))
    .where(
      and(
        eq(a.assignedTo, ownerId),
        inArray(a.state, ["pending", "approved"]),
        inArray(b.status, ["requested", "approved"]),
      ),
    )
    .orderBy(asc(b.id))
    .for("update", { of: b });
  for (const row of rows) {
    const reason = "지정 승인자 권한 변경 · 새 승인 요청 필요";
    await closeApproval(tx, row.id, staffId, reason);
    await tx
      .update(b)
      .set({ status: "draft", contentVersion: sql`content_version + 1`, updatedAt: sql`now()` })
      .where(eq(b.id, row.id));
    await logBill(tx, row.id, staffId, reason, "update");
  }
}
export async function duplicates(tx: BillingTx, bill: Pick<ErpBill, "clientId" | "supplyMonth" | "supplyAmount" | "totalAmount"> & {id?:string}) {
  if (!bill.clientId || !bill.supplyMonth || bill.supplyAmount === null) return [];
  return tx
    .select({ id: b.id, billNo: b.billNo, writtenOn: b.writtenOn, supplyAmount: b.supplyAmount, totalAmount: b.totalAmount })
    .from(b)
    .where(
      and(
        bill.id ? ne(b.id, bill.id) : undefined,
        eq(b.status, "issued"),
        eq(b.clientId, bill.clientId),
        eq(b.supplyMonth, bill.supplyMonth),
        or(
          eq(b.supplyAmount, bill.supplyAmount),
          bill.totalAmount !== null ? eq(b.totalAmount, bill.totalAmount) : undefined,
        ),
      ),
    )
    .orderBy(b.id);
}
export async function hasOpenAttempt(tx: BillingTx, id: string) {
  return !!(
    await tx
      .select({ id: attempts.reference })
      .from(attempts)
      .where(and(eq(attempts.billId, id), inArray(attempts.state, ["pending", "review"])))
      .limit(1)
  )[0];
}
export function checkVersion(bill: BillContext["bill"], expected: number) {
  if (bill.contentVersion !== expected) throw new BillingRuleError("version_changed");
}

export async function approvalOwner(tx: BillingTx, assignedTo?: string | null) {
  const [owner] = await tx
    .select({ id: erpStaff.id, name: erpStaff.name })
    .from(erpStaff)
    .where(
      and(
        eq(erpStaff.role, "owner"),
        eq(erpStaff.active, true),
        isNull(erpStaff.archivedAt),
        or(isNull(erpStaff.lockedUntil), sql`${erpStaff.lockedUntil} <= now()`),
        assignedTo ? eq(erpStaff.id, assignedTo) : undefined,
      ),
    )
    .orderBy(asc(erpStaff.id))
    .limit(1)
    .for("share");
  if (!owner) throw new BillingRuleError("owner_missing");
  return owner;
}
