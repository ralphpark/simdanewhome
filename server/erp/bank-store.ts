import { codesIn, reconcilePayple } from "./payple-reconcile";
import {matchAfterCommit} from "./payment-ledger";
import { and, asc, desc, eq, isNotNull, or, gt, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import type { db } from "../db";
import type { BankFilters, BankItem, BankSummary } from "../../shared/erp-bank";
import {
  erpBankImports as batches,
  erpBankReviews as reviews,
  erpBankTransactions as ledger,
  erpBankOperations as operations,
  erpActivity,
  erpStaff,
} from "../../shared/erp-schema";
import { BankImports, requiresOwner, type BankActor, type RunBank } from "./bank-import";
import { ErpStoreError } from "./error";

const pageSize = 50;
const rowFields = {
  sourceRow: ledger.sourceRow,
  tradedOn: ledger.tradedOn,
  tradedTime: ledger.tradedTime,
  timePrecision: ledger.timePrecision,
  direction: ledger.direction,
  amount: ledger.amount,
  partyLabel: ledger.partyLabel,
  memoMasked: ledger.memoMasked,
};
const batchFields = {
  id: batches.id,
  accountAlias: batches.accountAlias,
  confirmedAt: batches.confirmedAt,
  confirmedByName: erpStaff.name,
  sourceLabel: batches.sourceLabel,
  periodFrom: batches.periodFrom,
  periodTo: batches.periodTo,
  insertedCount: batches.insertedCount,
  duplicateCount: batches.duplicateCount,
  skippedCount: batches.skippedCount,
  insertedInWon: batches.insertedInWon,
};
const sourceNames = { xlsx: "국민은행 거래내역.xlsx", csv: "국민은행 거래표", paste: "붙여넣은 거래표" };
function page<T>(rows: T[]) {
  return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}
export function visibleDirection(actor: BankActor, direction?: "in" | "out") {
  if (actor.role === "owner") return direction;
  if (direction === "out") throw new ErpStoreError(403, "출금 내역은 대표만 조회할 수 있습니다.");
  return "in";
}

export class BankStore {
  readonly imports: BankImports;
  constructor(private readonly database: typeof db, previewSecret?: () => string | undefined) {
    this.imports = new BankImports(this.run, previewSecret, Date.now, batchId=>matchAfterCommit(this.database,{batchId}));
  }

  private readonly run: RunBank = (actor, alias, key, write, work) =>
    this.database.transaction(async (tx) => {
      const [current] = await tx
        .select({ role: erpStaff.role })
        .from(erpStaff)
        .where(and(eq(erpStaff.id, actor.id), eq(erpStaff.active, true)))
        .for("share");
      if (!current || current.role !== actor.role) throw new ErpStoreError(403, "직원 권한을 다시 확인해 주세요.");
      if (write) {
        // All import writers lock in this order. Read committed then sees the previous writer's receipt and rows.
        const lock = (resource: string) =>
          tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${resource}, 0))`);
        await lock("bank-request/" + key);
        const account =
          alias ??
          (await tx.select({ alias: reviews.accountAlias }).from(reviews).where(eq(reviews.id, key)))[0]?.alias;
        if (!account) throw new ErpStoreError(404, "검수 요청을 찾을 수 없습니다.");
        await lock("bank-account/" + account);
      }
      return work({
        review: async (id) => (await tx.select().from(reviews).where(eq(reviews.id, id)))[0],
        pending: async (account, hash) =>
          (
            await tx
              .select({ id: reviews.id })
              .from(reviews)
              .where(
                and(eq(reviews.accountAlias, account), eq(reviews.sourceSha256, hash), eq(reviews.status, "pending"))
              )
          )[0],
        enqueue: async (value) => {
          await tx.insert(reviews).values(value);
        },
        finish: async (id, status, importId, decisionDigest) => {
          const [updated] = await tx
            .update(reviews)
            .set({ status, importId, decisionDigest, snapshot: null, decidedBy: actor.id, decidedAt: sql`now()` })
            .where(and(eq(reviews.id, id), eq(reviews.status, "pending")))
            .returning({ id: reviews.id });
          if (!updated) throw new ErpStoreError(409, "이미 처리된 검수 요청입니다.");
        },
        previous: async (requestKey) =>
          (
            await tx
              .select({
                staffId: operations.staffId,
                inputDigest: operations.inputDigest,
                resultIds: operations.resultIds,
              })
              .from(operations)
              .where(eq(operations.requestKey, requestKey))
          )[0],
        batch: async (account, hash) =>
          (
            await tx
              .select({ id: batches.id, submittedBy: batches.submittedBy })
              .from(batches)
              .where(and(eq(batches.accountAlias, account), eq(batches.sourceSha256, hash)))
          )[0],
        captureLedger: async (account, first, last) => {
          const fields = {
            id: ledger.id, tradedOn: ledger.tradedOn, tradedTime: ledger.tradedTime,
            balanceAfter: ledger.balanceAfter, direction: ledger.direction, amount: ledger.amount,
          };
          const active = and(eq(ledger.accountAlias, account), isNull(ledger.voidedAt));
          const before = or(lt(ledger.tradedOn, first.tradedOn),
            first.tradedTime ? and(eq(ledger.tradedOn, first.tradedOn), lt(ledger.tradedTime, first.tradedTime)) : undefined);
          const prior = await tx.select(fields).from(ledger).where(and(active, before))
            .orderBy(desc(ledger.tradedOn), desc(ledger.tradedTime), asc(ledger.id)).limit(2);

          // Keep undated times on the boundary days so an ambiguous intervening row requires original review.
          const within = await tx.select(fields).from(ledger).where(and(active,
            gte(ledger.tradedOn, first.tradedOn), lte(ledger.tradedOn, last.tradedOn),
            first.tradedTime ? or(gt(ledger.tradedOn, first.tradedOn), isNull(ledger.tradedTime), gte(ledger.tradedTime, first.tradedTime)) : undefined,
            last.tradedTime ? or(lt(ledger.tradedOn, last.tradedOn), isNull(ledger.tradedTime), lte(ledger.tradedTime, last.tradedTime)) : undefined,
          )).orderBy(asc(ledger.tradedOn), asc(ledger.tradedTime), asc(ledger.id)).limit(121);
          return { prior, within };
        },
        sheetPeriods: (account,from,to) => tx.select({from:batches.periodFrom,to:batches.periodTo}).from(batches)
          .where(and(eq(batches.accountAlias,account),inArray(batches.inputKind,["sheet","csv"]),lte(batches.periodFrom,to),gte(batches.periodTo,from))),
        candidates: (account, days) =>
          tx
            .select({
              ...rowFields,
              id: ledger.id,
              balanceAfter: ledger.balanceAfter,
              baseKey: ledger.baseKey,
              occurrence: ledger.occurrence,
            })
            .from(ledger)
            .where(and(isNull(ledger.voidedAt), eq(ledger.accountAlias, account), inArray(ledger.tradedOn, days))),
        insert: async (input, parsed, plan, submission) => {
          const [batch] = await tx
            .insert(batches)
            .values({
              accountAlias: input.alias,
              origin: input.source ? "slack" : "web",
              slackFileId: input.source?.fileId,
              imageCheck: input.source?.kind==="image" ? (plan.preview.chain==="ok" ? "chain_ok" : "owner_original") : null,
              inputKind: input.source?.kind==="image" ? "image" : input.kind === "xlsx" ? "sheet" : input.kind,
              requiresOwnerReview: requiresOwner(parsed) || input.source?.kind==="image" && plan.preview.chain!=="ok",
              sourceLabel: input.source?.kind==="image" ? "슬랙 은행 캡처" : sourceNames[input.kind],
              sourceSha256: parsed.hash,
              parserVersion: submission.version,
              submittedBy: submission.staffId,
              submittedAt: submission.at,
              confirmedBy: actor.id,
              periodFrom: plan.preview.period[0],
              periodTo: plan.preview.period[1],
              seenCount: parsed.rows.length,
              insertedCount: plan.inserts.length,
              duplicateCount: plan.duplicates,
              skippedCount: plan.skipped,
              insertedInWon: plan.addedIn,
              insertedOutWon: plan.addedOut,
            })
            .returning({ id: batches.id });
          for (let offset = 0; offset < plan.inserts.length; offset += 200) {
            const group = plan.inserts.slice(offset, offset + 200);
            await tx
              .insert(ledger)
              .values(group.map((row) => ({ ...row, autoBlocked: input.decisions[row.sourceRow] === "separate", accountAlias: input.alias, importId: batch.id })));
          }
          await reconcilePayple(tx, codesIn(plan.inserts));
          const separate = Object.entries(input.decisions)
            .filter(([, value]) => value === "separate")
            .map(([n]) => n);
          const note = separate.length ? "원본 대조 후 별개로 확인한 행 " + separate.join(", ") : null;
          await tx
            .insert(erpActivity)
            .values({ entity: "bank_import", entityId: batch.id, action: "import", staffId: actor.id, note });
          return batch.id;
        },
        receipt: async (requestKey, inputDigest, id) => {
          await tx
            .insert(operations)
            .values({ requestKey, inputDigest, staffId: actor.id, action: "bank_import", resultIds: [id] });
        },
      });
    });

  async reviewOwner() {
    const [owner] = await this.database.select({user:erpStaff.slackUserId}).from(erpStaff)
      .where(and(eq(erpStaff.role,"owner"),eq(erpStaff.active,true),isNull(erpStaff.archivedAt),isNotNull(erpStaff.slackUserId),
        or(isNull(erpStaff.lockedUntil),sql`${erpStaff.lockedUntil} <= now()`)))
      .orderBy(asc(erpStaff.id)).limit(1);
    return owner?.user ?? null;
  }

  async transactions(actor: BankActor, filters: BankFilters, id?: string) {
    const direction = visibleDirection(actor, filters.direction);
    const rows: BankItem[] = await this.database
      .select({
        ...rowFields,
        id: ledger.id,
        accountAlias: ledger.accountAlias,
        ...(actor.role === "owner" && { balanceAfter: ledger.balanceAfter }),
      })
      .from(ledger)
      .where(
        and(
          isNull(ledger.voidedAt),
          id ? eq(ledger.id, id) : undefined,
          direction ? eq(ledger.direction, direction) : undefined,
          filters.alias ? eq(ledger.accountAlias, filters.alias) : undefined,
          filters.from ? gte(ledger.tradedOn, filters.from) : undefined,
          filters.to ? lte(ledger.tradedOn, filters.to) : undefined
        )
      )
      .orderBy(desc(ledger.tradedOn), desc(ledger.tradedTime), desc(ledger.id))
      .limit(pageSize + 1)
      .offset((filters.page - 1) * pageSize);
    return page(rows);
  }
  async reviews(actor: BankActor, pageNumber: number) {
    const rows = await this.database
      .select({
        id: reviews.id,
        accountAlias: reviews.accountAlias,
        submittedAt: reviews.submittedAt,
        submittedByName: erpStaff.name,
        status: reviews.status,
      })
      .from(reviews)
      .innerJoin(erpStaff, eq(erpStaff.id, reviews.submittedBy))
      .where(actor.role === "member" ? eq(reviews.submittedBy, actor.id) : undefined)
      .orderBy(desc(sql`${reviews.status} = 'pending'`), desc(reviews.submittedAt), desc(reviews.id))
      .limit(pageSize + 1)
      .offset((pageNumber - 1) * pageSize);
    return page(rows);
  }
  async history(actor: BankActor, pageNumber: number, id?: string) {
    const rows: BankSummary[] = await this.database
      .select({
        ...batchFields,
        ...(actor.role === "owner" && { insertedOutWon: batches.insertedOutWon }),
      })
      .from(batches)
      .innerJoin(erpStaff, eq(erpStaff.id, batches.confirmedBy))
      .where(
        and(
          id ? eq(batches.id, id) : undefined,
          actor.role === "member"
            ? and(eq(batches.submittedBy, actor.id), eq(batches.requiresOwnerReview, false))
            : undefined
        )
      )
      .orderBy(desc(batches.confirmedAt), desc(batches.id))
      .limit(pageSize + 1)
      .offset((pageNumber - 1) * pageSize);
    return page(rows);
  }
}
