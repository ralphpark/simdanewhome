import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  paypleWithdrawals as withdrawals,
  erpActivity,
  erpBankImports as imports,
  erpBankPayerAliases as aliases,
  erpBankTransactions as bank,
  erpBillBankMatches as matches,
  erpBills as bills,
  erpClients as clients,
  erpPaymentSettings as settings,
  erpStaff,
} from "../../shared/erp-schema";
import type { BillPayment, DepositQuery, MatchDetail, PaymentLink } from "../../shared/erp-payments";
import type { BillingDb, BillingTx } from "./billing-records";
import {
  type BankFact,
  billChoice,
  deposit,
  eligibleStatuses,
  financeReport,
  matchedAmount,
  type MatchFacts,
  matchingRules,
} from "./payment-rules";
import { ErpStoreError } from "./error";

export const billFields = {
  id: bills.id,
  billNo: bills.billNo,
  title: bills.title,
  clientId: bills.clientId,
  status: bills.status,
  total: bills.totalAmount,
  supplyMonth: bills.supplyMonth,
  writtenOn: bills.writtenOn,
  sourceId: bills.sourceId,
  checkedAt: bills.paymentHistoryCheckedAt,
  paymentVersion: bills.paymentVersion,
  contentVersion: bills.contentVersion,
};
const clientFields = {
  id: clients.id,
  name: clients.name,
  legalName: clients.legalName,
  representative: clients.representative,
  payerNames: clients.payerNames,
};
export const linkFields = {
  id: matches.id,
  bankId: matches.bankId,
  billId: matches.billId,
  amount: matches.allocatedAmount,
  fee: matches.feeWon,
  method: matches.method,
  confirmedAt: matches.confirmedAt,
  releasedAt: matches.releasedAt,
  releaseReason: matches.releaseReason,
};
const bankFields = {
  id: bank.id,
  tradedOn: bank.tradedOn,
  direction: bank.direction,
  amount: bank.amount,
  partyLabel: bank.partyLabel,
  bankVersion: bank.version,
  memo: bank.memoMasked,
  nonBillReason: bank.nonBillReason,
  autoBlocked: bank.autoBlocked,
  correctsId: bank.correctsId,
  occurrence: bank.occurrence,
  payerAliasId: bank.payerAliasId,
  inputKind: imports.inputKind,
};
export type Reader = BillingTx | BillingDb;
export const kstMonth = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7);
export async function config(tx: Reader) {
  const [row] = await tx.select().from(settings).where(eq(settings.id, 1));
  if (!row) throw new ErpStoreError(503, "은행 수납 설정을 초기화해 주세요.");
  return row;
}
async function coverage(tx: Reader) {
  const [latest] = await tx.select({ day: imports.periodTo }).from(imports).orderBy(desc(imports.periodTo)).limit(
    1,
  );
  return latest?.day ?? null;
}
export function snapshotRead<T>(db: BillingDb, fn: (tx: BillingTx) => Promise<T>) {
  return db.transaction(fn, { isolationLevel: "repeatable read", accessMode: "read only" });
}
export async function finance(tx: Reader, month: string, clientId?: string) {
  const list = await tx.select(billFields).from(bills).where(
    and(eq(bills.supplyMonth, month + "-01"), clientId ? eq(bills.clientId, clientId) : undefined),
  )
    .orderBy(asc(bills.writtenOn), asc(bills.id));
  const ids = list.map((b) => b.id), clientIds = list.flatMap((b) => b.clientId ? [b.clientId] : []);
  const active = ids.length
    ? await tx.select(linkFields).from(matches).where(
      and(isNull(matches.releasedAt), inArray(matches.billId, ids)),
    )
    : [];
  const people = clientIds.length
    ? await tx.select({ id: clients.id, name: clients.name }).from(clients).where(
      inArray(clients.id, Array.from(new Set(clientIds))),
    )
    : [];
  return financeReport(list, active, people, (await config(tx)).startOn, await coverage(tx), month);
}
export async function deposits(tx: Reader, role: "owner" | "member", q: DepositQuery, offset = (q.page - 1) * q.limit) {
  if (q.direction === "out" && role !== "owner") {
    throw new ErpStoreError(403, "출금 내역은 대표만 조회할 수 있습니다.");
  }
  if (q.includeBalance && role !== "owner") throw new ErpStoreError(403, "잔액은 대표만 조회할 수 있습니다.");
  const cash = sql`coalesce(paid.cash,0)`;
  const state =
    sql`case when ${bank.nonBillReason} is not null then '청구 아님' when ${cash}<>${bank.amount} then '확인 필요' when paid.manual then '수동 연결' else '자동 연결' end`;
  const paid =
    sql`(select bank_id, sum(allocated_amount) cash, bool_or(method='manual') manual from erp_bill_bank_matches where released_at is null group by bank_id) paid`;
  const filters = and(
    isNull(bank.voidedAt),
    eq(bank.direction, q.direction ?? "in"),
    q.amount ? eq(bank.amount, q.amount) : undefined,
    q.from ? gte(bank.tradedOn, q.from) : undefined,
    q.to ? lte(bank.tradedOn, q.to) : undefined,
    q.state ? sql`${state}=${q.state}` : undefined,
  );
  const [stats] = await tx.select({
    count: sql<number>`count(*)`.mapWith(Number),
    total: sql<number>`coalesce(sum(${bank.amount}),0)`.mapWith(Number),
  }).from(bank).leftJoin(paid, sql`paid.bank_id=${bank.id}`).where(filters);
  if (!Number.isSafeInteger(stats.total)) throw new ErpStoreError(422, "합계 금액을 확인해 주세요.");
  const items = await tx.select({
    id: bank.id,
    tradedOn: bank.tradedOn,
    tradedTime: bank.tradedTime,
    direction: bank.direction,
    amount: bank.amount,
    partyLabel: bank.partyLabel,
    bankVersion: bank.version,
    state: sql<import("../../shared/erp-payments").MatchState>`${state}`,
    paypleWithdrawal: sql<boolean>`coalesce(${bank.nonBillReason}='payple_withdrawal',false)`,
    remaining: sql<number>`${bank.amount}-${cash}`.mapWith(Number),
    ...(role === "owner" && q.includeBalance && { balanceAfter: bank.balanceAfter }),
    ...(role === "owner" && {
      hasPaypleCandidate: sql<boolean>`exists(select 1 from ${withdrawals} where ${withdrawals.candidateBankId}=${bank.id})`,
    }),
  })
    .from(bank).leftJoin(paid, sql`paid.bank_id=${bank.id}`).where(filters).orderBy(
      desc(bank.tradedOn),
      desc(bank.tradedTime),
      desc(bank.id),
    ).limit(q.limit).offset(offset);
  return {
    items,
    total: stats.total,
    count: stats.count,
    hasMore: offset + q.limit < stats.count,
    lastTradedOn: await coverage(tx),
    hasStatement: !!(await tx.select({id:imports.id}).from(imports).where(and(
      q.from ? gte(imports.periodTo,q.from) : undefined, q.to ? lte(imports.periodFrom,q.to) : undefined
    )).limit(1))[0],
  };
}
function bankFact<
  T extends { autoBlocked: boolean; correctsId: string | null; occurrence: number; inputKind: string },
>(row: T) {
  return {
    ...row,
    autoBlocked: row.autoBlocked || !!row.correctsId || row.occurrence > 1,
    image: row.inputKind === "image",
  };
}
export async function getBank(tx: Reader, id: string) {
  const [row] = await tx.select(bankFields).from(bank).innerJoin(imports, eq(imports.id, bank.importId)).where(
    and(eq(bank.id, id), isNull(bank.voidedAt)),
  );
  if (!row) throw new ErpStoreError(404, "은행 거래를 찾을 수 없습니다.");
  return bankFact(row);
}
export async function matchFacts(tx: Reader, target?: BankFact, amounts?: number[]): Promise<MatchFacts> {
  const cfg = await config(tx);
  const links = await tx.select(linkFields).from(matches);
  const refundIds = target?.direction === "out"
    ? links.filter((l) => !l.releasedAt && l.amount === target.amount).map((l) => l.bankId)
    : [];
  const scope = target
    ? or(
      eq(bank.id, target.id),
      eq(bank.amount, target.amount),
      refundIds.length ? inArray(bank.id, refundIds) : undefined,
    )
    : undefined;
  const bankRows = await tx.select(bankFields).from(bank).innerJoin(imports, eq(imports.id, bank.importId)).where(
    and(isNull(bank.voidedAt), scope, amounts ? inArray(bank.amount, amounts) : undefined),
  );
  return {
    banks: bankRows.map(bankFact),
    bills: await tx.select(billFields).from(bills).where(inArray(bills.status, [...eligibleStatuses])),
    clients: await tx.select(clientFields).from(clients),
    links,
    ownerNames: (await tx.select({ name: erpStaff.name }).from(erpStaff).where(eq(erpStaff.role, "owner"))).map(
      (s) => s.name,
    ),
    aliases: await tx.select({ id: aliases.id, clientId: aliases.clientId }).from(aliases).where(
      isNull(aliases.disabledAt),
    ),
    partners: cfg.partnerPhrases,
    feeLimitWon: cfg.feeLimitWon,
    autoEnabled: cfg.autoEnabled,
  };
}
export function groupLinks(links: PaymentLink[], field: "billId" | "bankId") {
  const result = new Map<string, PaymentLink[]>();
  for (const l of links) {
    const group = result.get(l[field]) ?? [];
    group.push(l);
    result.set(l[field], group);
  }
  return result;
}
export function choicesFor(f: MatchFacts) {
  const byBill = groupLinks(f.links, "billId"), names = new Map(f.clients.map((c) => [c.id, c.name]));
  return f.bills.map((b) => billChoice(b, byBill.get(b.id) ?? [], names.get(b.clientId ?? "") ?? null));
}
export async function matchDetail(
  tx: Reader,
  id: string,
  role: "owner" | "member",
  query: string,
): Promise<MatchDetail> {
  const row = await getBank(tx, id);
  if (row.direction === "out" && role !== "owner") {
    throw new ErpStoreError(403, "출금은 대표만 조회할 수 있습니다.");
  }
  const facts = await matchFacts(tx, row),
    all = choicesFor(facts),
    links = facts.links.filter((l) => l.bankId === id);
  const { proposals, matched, excluded } = matchingRules(row, facts, all);
  const proposalIds = new Set(proposals.flatMap((p) => p.billIds));
  const search = query.trim().toLocaleLowerCase("ko");
  const paired = new Set(links.filter((l) => !l.releasedAt).map((l) => l.billId));
  const canChoose = row.direction === "in" && (!excluded || role === "owner") && !row.nonBillReason &&
    !links.some((l) => !l.releasedAt && l.fee > 0);
  const choices = all.filter((b) =>
    !paired.has(b.id) &&
    b.remaining !== null && b.remaining > 0 &&
    (search ? [b.billNo, b.title, b.clientName].some((v) => v?.toLocaleLowerCase("ko").includes(search)) : true)
  )
    .sort((a, b) =>
      Number(proposalIds.has(b.id)) - Number(proposalIds.has(a.id)) ||
      (a.supplyMonth ?? "").localeCompare(b.supplyMonth ?? "") || a.id.localeCompare(b.id)
    );
  const visible = new Set([
    ...choices.slice(0, 80).map((b) => b.id),
    ...(!search ? proposals.filter((p) => p.billIds.length > 1).flatMap((p) => p.billIds) : []),
  ]);
  const refunds: MatchDetail["refunds"] = [];
  if (row.direction === "out" && matched.size === 1 && !excluded) {
    const bankById = new Map(facts.banks.map((b) => [b.id, b])), billById = new Map(all.map((b) => [b.id, b]));
    for (const l of facts.links) {
      const incoming = bankById.get(l.bankId), bill = billById.get(l.billId);
      if (
        !l.releasedAt && l.amount === row.amount && incoming?.direction === "in" && bill?.clientId &&
        matched.has(bill.clientId)
      ) {
        refunds.push({
          link: l,
          bankVersion: incoming.bankVersion,
          paymentVersion: bill.paymentVersion,
          billNo: bill.billNo,
        });
      }
    }
  }
  const events = await tx.select({
    id: erpActivity.id,
    note: erpActivity.note,
    at: erpActivity.createdAt,
    staffId: erpActivity.staffId,
  }).from(erpActivity)
    .where(and(eq(erpActivity.entity, "bank_transaction"), eq(erpActivity.entityId, id))).orderBy(
      desc(erpActivity.createdAt),
      desc(erpActivity.id),
    ).limit(30);
  const staffIds = events.flatMap((e) => e.staffId ? [e.staffId] : []);
  const actors = staffIds.length
    ? await tx.select({ id: erpStaff.id, name: erpStaff.name }).from(erpStaff).where(
      inArray(erpStaff.id, staffIds),
    )
    : [];
  const linkedBills = links.length
    ? await tx.select({ id: bills.id, billNo: bills.billNo, paymentVersion: bills.paymentVersion }).from(bills)
      .where(inArray(bills.id, links.map((l) => l.billId)))
    : [];
  const byId = new Map(linkedBills.map((b) => [b.id, b]));
  const [paypleCandidate] = role === "owner" && !row.nonBillReason && !links.length
    ? await tx.select({
      id: withdrawals.id,
      printContent: withdrawals.printContent,
      manualRef: withdrawals.manualRef,
      completedAt: withdrawals.completedAt,
    }).from(withdrawals).where(eq(withdrawals.candidateBankId, id))
    : [];
  return {
    paypleCandidate,
    bank: deposit(row, links),
    events: events.map((e) => ({
      id: e.id,
      at: e.at,
      note: e.note,
      actor: e.staffId ? actors.find((a) => a.id === e.staffId)?.name ?? "직원" : "시스템",
    })),
    memo: row.memo,
    links: links.map((l) => ({
      ...l,
      billNo: byId.get(l.billId)!.billNo,
      paymentVersion: byId.get(l.billId)!.paymentVersion,
    })),
    proposals: proposals.filter((p) => p.billIds.every((id) => visible.has(id))),
    choices: canChoose ? choices.filter((c) => visible.has(c.id)) : [],
    moreChoices: canChoose && choices.length > visible.size,
    refunds,
    excluded,
    feeLimitWon: facts.feeLimitWon,
    autoEnabled: facts.autoEnabled,
  };
}
export async function billPayments(tx: Reader, id: string): Promise<BillPayment> {
  const [b] = await tx.select(billFields).from(bills).where(eq(bills.id, id));
  if (!b) throw new ErpStoreError(404, "청구를 찾을 수 없습니다.");
  const links = await tx.select({ ...linkFields, tradedOn: bank.tradedOn }).from(matches).innerJoin(
    bank,
    eq(bank.id, matches.bankId),
  ).where(eq(matches.billId, id)).orderBy(desc(matches.confirmedAt), desc(matches.id));
  const { startOn } = await config(tx);
  return {
    total: b.total,
    remaining: b.total === null ? null : b.total - matchedAmount(links, true),
    links,
    checkedAt: b.checkedAt,
    paymentVersion: b.paymentVersion,
    needsCheck: b.status === "issued" && !!startOn && !b.checkedAt &&
      (!!b.sourceId || !b.writtenOn || b.writtenOn < startOn),
  };
}
