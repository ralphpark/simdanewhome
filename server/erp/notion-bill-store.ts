import { randomUUID } from "node:crypto";
import { and, eq, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { erpActivity, erpApprovals, erpBillIssueAttempts as attempts, erpBills as bills, erpClients, visitExtras } from "../../shared/erp-schema";
import type { db as appDb } from "../db";
import type { TaxInvoiceEnvironment } from "../bolta-client";
import { fieldSchemaPending } from "./intake-log";
import { importDecision, ImportProblem } from "./notion-import";
import { lockImport } from "./notion-import-store";
import { hasOriginalIssueEvidence } from "./notion-schema";
import { billAmounts, lineAmounts } from "../../shared/erp-billing";
import { formulaWarnings, importedBillStatus, type ImportedBill } from "./notion-bills";

const uniqueFields = { billNo: "청구 번호", ntsTransactionId: "승인번호", boltaKey: "볼타 발행키", boltaReference: "발행 참조번호" } as const;
type UniqueField = keyof typeof uniqueFields;
const fields = Object.keys(uniqueFields) as UniqueField[];
type Identifiers = Pick<ImportedBill, UniqueField> & { sourceId: string | null };

export function checkBillIdentifiers(incoming: ImportedBill[], existing: Identifiers[]) {
  for (const field of fields) {
    const owners = new Map<string, string | null>();
    for (const row of [...existing, ...incoming]) {
      const value = row[field];
      if (value === null) continue;
      if (owners.has(value) && owners.get(value) !== row.sourceId) {
        throw new ImportProblem(`청구 ${row.sourceId ?? "ERP 원장"} · ${uniqueFields[field]} · 다른 청구의 식별자와 중복됩니다.`);
      }
      owners.set(value, row.sourceId);
    }
  }
}

// One bound array per column keeps the full-source import below PostgreSQL's parameter limit.
function inText(column: SQLWrapper, values: string[]) {
  return sql`${column} = ANY(${sql.param(values)}::text[])`;
}
function inUuid(column: SQLWrapper, values: string[]) {
  return sql`${column} = ANY(${sql.param(values)}::uuid[])`;
}

const relationKey = (id: string) => id.replace(/-/g, "").toLowerCase();

function maximumSourceNumber(rows: ImportedBill[]) {
  let maximum: bigint | null = null;
  for (const { billNo } of rows) {
    const match = billNo?.match(/^ERP-([0-9]+)$/);
    if (match) {
      const number = BigInt(match[1]);
      if (maximum === null || number > maximum) maximum = number;
    }
  }
  return maximum;
}

type ImportTx = Parameters<Parameters<typeof appDb.transaction>[0]>[0];

async function planBillSequence(tx: ImportTx, sourceMaximum: bigint) {
  // Plan against pre-import state in both modes, including numbers about to be edited.
  const { rows: [state] } = await tx.execute<{ current_next: string; stored_max: string | null }>(sql`
    SELECT (last_value::numeric + is_called::int)::text AS current_next,
      (SELECT max(substring(bill_no FROM 5)::numeric)::text FROM public.erp_bills
       WHERE bill_no ~ '^ERP-[0-9]+$') AS stored_max
    FROM public.erp_bill_number_seq`);
  const storedMaximum = BigInt(state.stored_max ?? "0");
  const required = (sourceMaximum > storedMaximum ? sourceMaximum : storedMaximum) + BigInt(1);
  const current = BigInt(state.current_next);
  const next = required > current ? required : current;
  if (next > BigInt("9223372036854775807")) throw new ImportProblem("청구번호가 시퀀스 범위를 초과합니다. 원본 번호를 확인해 주세요.");
  return { next: next.toString(), advance: required > current };
}

export async function importBills(db: Pick<typeof appDb, "transaction">, incoming: ImportedBill[], dryRun: boolean, environment: TaxInvoiceEnvironment | null) {
  if (!dryRun) {
    const issues = incoming.flatMap(row => row.sourceWarnings.map(warning => `청구 ${row.sourceId} · ${warning}`));
    if (issues.length) throw new ImportProblem(issues.join("\n"));
  }
  return db.transaction(async tx => {
    await lockImport(tx, dryRun);
    const sourceMaximum = maximumSourceNumber(incoming);
    if (sourceMaximum !== null && !dryRun) await tx.execute(sql`LOCK TABLE public.erp_bills IN SHARE ROW EXCLUSIVE MODE`);
    const sequence = sourceMaximum === null ? null : await planBillSequence(tx, sourceMaximum);
    const values = (field: UniqueField) => incoming.flatMap(b => b[field] === null ? [] : [b[field]]);
    const customers = await tx.select({ id: erpClients.id, sourceId: erpClients.sourceId }).from(erpClients)
      .where(inText(sql`lower(replace(${erpClients.sourceId}, '-', ''))`, incoming.flatMap(b => b.notionCustomerIds.map(relationKey))));
    const clientBySource = new Map<string, string | null>();
    for (const client of customers) {
      if (client.sourceId === null) continue;
      const key = relationKey(client.sourceId);
      clientBySource.set(key, clientBySource.has(key) ? null : client.id);
    }
    const query = tx.select().from(bills).where(or(inText(bills.sourceId, incoming.map(b => b.sourceId)),
      ...fields.map(field => inText(bills[field], values(field))))).orderBy(bills.id);
    const existing = await (dryRun ? query : query.for("update"));
    const bySource = new Map(existing.map(b => [b.sourceId, b]));
    const ids = existing.map(b => b.id);
    const allocated = new Set(ids.length ? await tx.transaction(async unit =>
      (await unit.select({ id: visitExtras.billId }).from(visitExtras).where(inUuid(visitExtras.billId, ids))).map(r => r.id)
    ).catch(err => { if (fieldSchemaPending(err)) return []; throw err; }) : []);
    const history = await tx.select({ id: erpActivity.entityId }).from(erpActivity)
      .where(and(eq(erpActivity.entity, "bill"), inUuid(erpActivity.entityId, ids), notInArray(erpActivity.action, ["import", "note"])));
    const decisions = await tx.select({ id: erpApprovals.billId }).from(erpApprovals).where(inUuid(erpApprovals.billId, ids));
    const oldAttempts = await tx.select({
      reference: attempts.reference, billId: attempts.billId, origin: attempts.origin,
      environment: attempts.environment, key: attempts.issuanceKey, nts: attempts.ntsTransactionId, sourceId: bills.sourceId
    })
      .from(attempts).innerJoin(bills, eq(bills.id, attempts.billId)).where(or(inUuid(attempts.billId, ids),
        inText(attempts.reference, values("boltaReference")), inText(attempts.issuanceKey, values("boltaKey")),
        inText(attempts.ntsTransactionId, values("ntsTransactionId"))));
    checkBillIdentifiers(incoming.filter(r => !allocated.has(bySource.get(r.sourceId)?.id ?? "")), [...existing, ...oldAttempts.map(a => ({
      sourceId: a.sourceId, billNo: null, boltaReference: a.reference,
      boltaKey: a.key, ntsTransactionId: a.nts
    }))]);
    const priorAttempt = new Map(oldAttempts.map(a => [a.reference, a]));
    const protectedIds = new Set([...history, ...decisions].map(row => row.id));
    for (const a of oldAttempts) if (a.origin === "erp") protectedIds.add(a.billId);
    const steps = [];
    for (const row of incoming) {
      const old = bySource.get(row.sourceId);
      if (old && allocated.has(old.id)) {
        steps.push({ sourceId: row.sourceId, action: "protected" as const, status: old.status,
          writtenOn: old.writtenOn, supplyAmount: old.supplyAmount, clientId: old.clientId,
          warnings: ["방문 추가 작업이 배부되어 가져오기를 건너뛰었습니다."] });
        continue;
      }
      const attempt = row.boltaReference ? priorAttempt.get(row.boltaReference) : undefined;
      if (environment && attempt?.environment && attempt.environment !== environment) {
        throw new ImportProblem(`청구 ${row.sourceId} · 기존 발행 시도의 환경이 다릅니다.`);
      }
      const knownEnvironment = attempt?.environment ?? environment;
      const clientId = row.notionCustomerIds.length === 1 ? clientBySource.get(relationKey(row.notionCustomerIds[0])) ?? null : null;
      const status = importedBillStatus(row, knownEnvironment);
      const { formulas, sourceWarnings, ...source } = row;
      const data = { ...source, clientId, status };
      const before = old && { ...old, notionEditedAt: old.notionEditedAt && new Date(old.notionEditedAt).toISOString() };
      const correctedReview = old?.status === "review" && !hasOriginalIssueEvidence(row) && (status === "draft" || status === "failed");
      const evidenceLost = old && (old.boltaReference && old.boltaReference !== row.boltaReference
        || old.boltaKey && old.boltaKey !== row.boltaKey || old.ntsTransactionId && old.ntsTransactionId !== row.ntsTransactionId);
      const result = importDecision(before, data, !!old && (protectedIds.has(old.id) || !!old.reviewedAt || !!old.reviewedBy || (!!evidenceLost && !correctedReview)
        || ["requested", "approved", "cancelled"].includes(old.status)));
      // An imported completion is immutable even if the source still has the same NTS number.
      const action = old?.status === "issued" && result.action === "update" ? "protected" : result.action;
      if (action === "protected" && old && ((row.ntsTransactionId && row.ntsTransactionId !== old.ntsTransactionId)
        || (row.boltaKey && row.boltaKey !== old.boltaKey) || (row.boltaReference && row.boltaReference !== old.boltaReference))) {
        throw new ImportProblem(`청구 ${row.sourceId} · 보호된 ERP 행과 원본의 발행 증거가 다릅니다. 전환 전 대조해 주세요.`);
      }
      const final = action === "protected" && old ? old : data;
      const amounts = final.lineItems ? lineAmounts(final.lineItems,old?.taxType ?? null) : billAmounts(final.supplyAmount, old?.taxType ?? null);
      const warnings = [...sourceWarnings, ...formulaWarnings(formulas, amounts)];
      steps.push({ warnings, sourceId: row.sourceId, action, status: final.status, writtenOn: final.writtenOn, supplyAmount: final.supplyAmount, clientId: final.clientId });
      if (dryRun || action === "unchanged" || action === "protected") continue;
      const id = old?.id ?? randomUUID();
      // The header's current-attempt FK is deferred until commit. The reverse FK is immediate.
      if (old) await tx.update(bills).set({ ...data, updatedAt: sql`now()`, contentVersion: sql`content_version + 1` }).where(eq(bills.id, id));
      else await tx.insert(bills).values({ ...data, id });
      if (correctedReview && old.boltaReference) {
        // Keep the imported reference/key for audit, but release the open-attempt slot.
        await tx.update(attempts).set({ state: "withdrawn", endedAt: sql`now()` }).where(and(
          eq(attempts.billId, id), eq(attempts.reference, old.boltaReference),
          eq(attempts.origin, "notion"), eq(attempts.state, "review")));
      }
      if (row.boltaReference) {
        const state = status === "issued" ? "completed" : status === "issuing" ? "pending" : "review";
        const detail = {
          environment: knownEnvironment, state, issuanceKey: row.boltaKey, ntsTransactionId: row.ntsTransactionId,
          failureReason: row.issueError, endedAt: status === "issued" ? sql`now()` : null
        } as const;
        if (attempt) await tx.update(attempts).set(detail).where(and(eq(attempts.reference, row.boltaReference), eq(attempts.billId, id)));
        else await tx.insert(attempts).values({
          ...detail, reference: row.boltaReference, billId: id, origin: "notion",
          startedAt: sql`greatest(now(), ${row.notionEditedAt}::timestamptz)`
        });
      }
      const changes = result.changes && Object.fromEntries(Object.entries(result.changes).filter(([key]) =>
        ["status", "writtenOn", "supplyAmount", "clientId"].includes(key)));
      await tx.insert(erpActivity).values({ entity: "bill", entityId: id, action: "import", changes, createdAt: sql`clock_timestamp()` });
    }
    if (!dryRun && sequence?.advance) {
      // setval is not undone by rollback. Validate deferred FKs first, then make it the last statement.
      await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
      await tx.execute(sql`SELECT setval('public.erp_bill_number_seq', ${sequence.next}::bigint, false)`);
    }
    return { steps, nextBillNumber: sequence?.next ?? null };
  }, { isolationLevel: dryRun ? "repeatable read" : "read committed" });
}
