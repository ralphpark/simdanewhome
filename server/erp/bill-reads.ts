import { and, asc, desc, eq, gte, ilike, inArray, lte, notExists, or, sql } from "drizzle-orm";
import { billAmounts, lineAmounts } from "../../shared/erp-billing";
import { z } from "zod";
import { billStatuses, billStatusLabels, type BillStatus } from "../../shared/erp-options";
import { erpBills as b, erpClients as c, erpSites, erpApprovals as a, erpBillIssueAttempts as attempts } from "../../shared/erp-schema";
import type { db as appDb } from "../db";

export const billsQuery = z.object({
  q: z.string().trim().max(160).optional(), status: z.enum(billStatuses).optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).refine(s => !s.startsWith("0000")).optional(),
  clientId: z.string().uuid().optional(), group: z.enum(["status", "month", "client"]).optional(),
  sort: z.enum(["date_desc", "date", "amount_desc", "updated"]).default("date_desc"),
  page: z.coerce.number().int().min(1).max(1000000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50),
}).strict();
export const botBillsQuery = z.object({
  customer: z.string().trim().min(1).max(100).optional(), from: z.string().date().optional(), to: z.string().date().optional(),
  workflowStatus: z.enum(billStatuses).optional(), status: z.enum(["미요청", "발행 중", "발행 완료", "실패"]).optional(),
  unissued: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict().refine(q => !q.from || !q.to || q.from <= q.to, { path: ["to"], message: "종료일은 시작일 이후여야 합니다." });
type Amounts = Pick<typeof b.$inferSelect, "taxType" | "supplyAmount" | "taxAmount" | "totalAmount"> & {lineItems?:typeof b.$inferSelect.lineItems};
// The API uses JS numbers. Reject an unsafe value or a mismatched projection at the read boundary.
export function checkedAmounts<T extends Amounts>(row: T): T {
  const { supplyAmount, taxType, taxAmount, totalAmount } = row;
  if (supplyAmount !== null && (!Number.isSafeInteger(supplyAmount) || supplyAmount < 1)) throw new Error("공급가액 범위를 확인해 주세요.");
  const expected = row.lineItems ? lineAmounts(row.lineItems,taxType) : billAmounts(supplyAmount,taxType);
  if ((row.lineItems && lineAmounts(row.lineItems,null).supply !== supplyAmount) ||
      (supplyAmount !== null && taxType && expected.total === null) || taxAmount !== expected.tax || totalAmount !== expected.total)
    throw new Error("청구의 세액과 합계를 확인해 주세요.");
  return row;
}

const listFields = {
  id: b.id, billNo: b.billNo, title: b.title, clientId: b.clientId, clientName: c.name, itemName: b.itemName,
  writtenOn: b.writtenOn, supplyMonth: b.supplyMonth, taxType: b.taxType, supplyAmount: b.supplyAmount,
  taxAmount: b.taxAmount, totalAmount: b.totalAmount, status: b.status, lineItems:b.lineItems
};
const like = (value: string) => "%" + value.replace(/[\\%_]/g, "\\$&") + "%";
// Historical relations may have several customers. Preserve order and nulls for unresolved names.
const related = sql`unnest(${b.notionCustomerIds}) WITH ORDINALITY AS r(source_id, pos)
  LEFT JOIN LATERAL (
    SELECT min(client.name) AS name FROM erp_clients AS client
    WHERE lower(replace(client.source_id, '-', '')) = replace(r.source_id::text, '-', '')
    HAVING count(*) = 1
  ) AS related_client ON true`;
const names = sql<(string | null)[] | null>`CASE WHEN ${b.clientId} IS NOT NULL THEN ARRAY[${c.name}]
  WHEN cardinality(${b.notionCustomerIds}) > 0 THEN ARRAY(SELECT related_client.name FROM ${related} ORDER BY r.pos) END`;
const customerMatches = (search: string) => or(ilike(c.name, search), sql`${b.clientId} IS NULL AND EXISTS
  (SELECT 1 FROM ${related} WHERE related_client.name ILIKE ${search})`);
const newest = sql`${b.writtenOn} DESC NULLS LAST`;
const monthKey = sql<string | null>`to_char(${b.writtenOn}, 'YYYY-MM')`;
const issueStates: Record<"미요청" | "발행 중" | "발행 완료" | "실패", BillStatus[]> = {
  미요청: ["draft", "requested", "approved"], "발행 중": ["issuing"], "발행 완료": ["issued"], 실패: ["failed"],
};
function issueLabel(status: BillStatus) {
  if (status === "review") return "발행 여부 확인 필요";
  if (status === "cancelled") return billStatusLabels[status];
  if (status === "draft" || status === "requested" || status === "approved") return "미요청";
  return billStatusLabels[status];
}

export async function listBills(db: typeof appDb, q: z.infer<typeof billsQuery>) {
  const search = q.q && like(q.q);
  const firstDay = q.month && q.month + "-01";
  const order = q.sort === "date" ? sql`${b.writtenOn} ASC NULLS LAST` : q.sort === "updated" ? desc(b.updatedAt)
    : q.sort === "amount_desc" ? sql`${b.totalAmount} DESC NULLS LAST` : newest;
  const groupOrder = q.group === "status" ? [asc(b.status)] : q.group === "month" ? [sql`${monthKey} DESC NULLS LAST`]
    : q.group === "client" ? [asc(c.name), asc(b.clientId)] : [];
  const result = await db.select(listFields).from(b).leftJoin(c, eq(b.clientId, c.id)).where(and(
    search ? or(ilike(b.title, search), ilike(b.billNo, search), customerMatches(search)) : undefined,
    q.status && eq(b.status, q.status), q.clientId ? eq(b.clientId, q.clientId) : undefined,
    firstDay ? and(gte(b.writtenOn, firstDay), sql`${b.writtenOn} < (${firstDay}::date + interval '1 month')`) : undefined,
  )).orderBy(...groupOrder, order, asc(b.id)).limit(q.pageSize + 1).offset((q.page - 1) * q.pageSize);
  const items = result.slice(0, q.pageSize).map(checkedAmounts);
  const groups = new Map<string | null, { key: string | null; label: string; ids: string[] }>();
  if (q.group) for (const bill of items) {
    const key = q.group === "status" ? bill.status : q.group === "month" ? bill.writtenOn?.slice(0, 7) ?? null : bill.clientId;
    const label = q.group === "status" ? billStatusLabels[bill.status] : q.group === "month" ? key ?? "날짜 없음" : bill.clientName ?? "거래처 미연결";
    const group = groups.get(key) ?? { key, label, ids: [] };
    group.ids.push(bill.id);
    groups.set(key, group);
  }
  return { items, page: q.page, pageSize: q.pageSize, hasMore: result.length > items.length, groups: Array.from(groups.values()) };
}

export async function billDetail(db: typeof appDb, id: string) {
  return db.transaction(async tx => {
    const [bill] = await tx.select({
      ...listFields, memo: b.memo, customerNames: names, siteId: b.siteId, siteName: erpSites.name,
      industry: b.industry, contentVersion: b.contentVersion, notionRequested: b.notionRequested, notionStatus: b.notionStatus,
      notionInvoiced: b.notionInvoiced, ntsTransactionId: b.ntsTransactionId, issuedAt: b.issuedAt,
      hasIssuanceKey: sql<boolean>`${b.boltaKey} IS NOT NULL`, issueError: b.issueError, lastCheckedAt: b.lastCheckedAt,
    }).from(b).leftJoin(c, eq(c.id, b.clientId)).leftJoin(erpSites, eq(erpSites.id, b.siteId)).where(eq(b.id, id));
    if (!bill) return undefined;
    const [latestApproval] = await tx.select({
      id: a.id, state: a.state, requestedBy: a.requestedBy, requestedAt: a.requestedAt,
      assignedTo: a.assignedTo, decidedBy: a.decidedBy, decidedAt: a.decidedAt, decisionReason: a.decisionReason,
      closedAt: a.closedAt, closedReason: a.closedReason
    }).from(a).where(eq(a.billId, id)).orderBy(desc(a.requestedAt), desc(a.id)).limit(1);
    const [currentAttempt] = await tx.select({
      state: attempts.state, origin: attempts.origin, startedAt: attempts.startedAt,
      endedAt: attempts.endedAt
    }).from(attempts).innerJoin(b, and(eq(b.id, attempts.billId), eq(b.boltaReference, attempts.reference)))
      .where(eq(b.id, id));
    return { ...checkedAmounts(bill), latestApproval: latestApproval ?? null, currentAttempt: currentAttempt ?? null };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function botBills(db: typeof appDb, q: z.infer<typeof botBillsQuery>, offset = 0) {
  const rows = await db.select({
    billNo: b.billNo, customerNames: names, itemName: b.itemName, supplyAmount: b.supplyAmount,
    writtenOn: b.writtenOn, taxType: b.taxType, taxAmount: b.taxAmount, totalAmount: b.totalAmount, workflowStatus: b.status,
    hasApprovalNumber: sql<boolean>`${b.ntsTransactionId} IS NOT NULL`,
    id: b.id, contentVersion: b.contentVersion,
    lastApprovalState: sql<string | null>`(select ${a.state} from ${a} where ${a.billId} = ${b.id} order by ${a.requestedAt} desc, ${a.id} desc limit 1)`, lineItems:b.lineItems,
  }).from(b).leftJoin(c, eq(c.id, b.clientId)).where(and(
    q.customer ? customerMatches(like(q.customer)) : undefined, q.from ? gte(b.writtenOn, q.from) : undefined, q.to ? lte(b.writtenOn, q.to) : undefined,
    q.workflowStatus && eq(b.status, q.workflowStatus), q.status && inArray(b.status, issueStates[q.status]),
    q.unissued === "true" ? and(inArray(b.status, ["draft", "requested", "approved", "failed"]), notExists(db.select({ one: sql`1` })
      .from(attempts).where(and(eq(attempts.billId, b.id), inArray(attempts.state, ["pending", "review"]))))) : undefined,
  )).orderBy(newest, asc(b.id)).limit(q.limit + 1).offset(offset);
  return { items: rows.slice(0, q.limit).map(checkedAmounts).map(row => ({ ...row, status: issueLabel(row.workflowStatus) })), hasMore: rows.length > q.limit };
}
