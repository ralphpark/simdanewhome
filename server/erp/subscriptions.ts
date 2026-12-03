import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../../shared/schema";
import { z } from "zod";
import {
  contractBills as links,
  contractEvents as events,
  erpActivity,
  erpBills as bills,
  erpClients,
  erpQuoteFiles as files,
  erpQuoteRevisions as revisions,
  erpQuotes as quotes,
  erpStaff,
  erpTasks,
  signContracts as c,
  signEvidence,
  subscriptionTerms as t,
} from "../../shared/erp-schema";
import {
  alignedTerm,
  contractDraft,
  contractStop,
  elapsedMonths,
  lastSupplyDay,
  monthOf,
  nextMonth,
  plusDays,
  renewedEnd,
  subscriptionRow,
  subscriptionState,
} from "../../shared/erp-subscriptions";
import { lineAmounts, monthEnd } from "../../shared/erp-billing";
import { cleanErpText, publicLabel, publicText } from "../../shared/erp-validation";
import { sha256 } from "./quote-pdf";
import { actor, approvalOwner, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, createBillInput, denied, missing, seoulDay } from "./billing-domain";
import { BillingService } from "./billing-service";

type Terms = typeof t.$inferSelect;
type Command = z.infer<typeof contractDraft>;
type EventFields = Partial<Pick<typeof events.$inferInsert, "newEnd" | "oldEnd" | "dmState" | "taskId">>;
type Reader = Pick<typeof erpStaff.$inferSelect, "id" | "role">;
function readableContracts(staff: Reader) {
  return and(isNull(c.archivedAt), staff.role === "owner" ? undefined : eq(c.assignedTo, staff.id));
}
async function load(tx: Tx, id: string, lock = true) {
  const query = tx.select().from(c).where(eq(c.id, id));
  const [contract] = await (lock ? query.for("update") : query);
  if (!contract || contract.archivedAt) throw missing();
  const [rev] = await tx.select().from(revisions).where(eq(revisions.id, contract.revisionId));
  const [quote] = await tx.select().from(quotes).where(eq(quotes.id, contract.quoteId));
  const [proof] = await tx.select().from(signEvidence).where(eq(signEvidence.requestId, contract.requestId));
  const hashes = await tx.select({ kind: files.kind, hash: files.sha256Sum }).from(files).where(
    eq(files.revisionId, rev.id),
  );
  if (
    !rev.frozenAt || rev.clientId !== contract.clientId || rev.siteId !== contract.siteId ||
    rev.terms.serviceKind !== contract.serviceKind ||
    !proof || proof.revisionId !== rev.id || !["original", "signed"].every((kind) => {
      const file = hashes.find((row) => row.kind === kind);
      return file?.hash &&
        Buffer.from(file.hash).toString("hex") ===
          (kind === "signed" ? proof.completedHash : proof.originalHash);
    })
  ) throw conflict("계약과 서명 원본을 확인해 주세요.");
  const [period] = await tx.select().from(t).where(eq(t.contractId, id));
  return {
    contract,
    quote,
    rev,
    period,
    managerId: contract.assignedTo,
    signedOn: seoulDay(new Date(proof.signedAt)),
  };
}
type Context = Awaited<ReturnType<typeof load>>;
async function manager(tx: Tx, ctx: Context, now: Date) {
  const [staff] = await tx.select().from(erpStaff).where(eq(erpStaff.id, ctx.contract.assignedTo)).for("share");
  if (
    staff?.active && !staff.archivedAt && (!staff.lockedUntil || Date.parse(staff.lockedUntil) <= now.getTime())
  ) {
    return staff;
  }
  const owner = await approvalOwner(tx);
  const [replacement] = await tx.select().from(erpStaff).where(eq(erpStaff.id, owner.id));
  ctx.managerId = owner.id;
  if (staff?.active && !staff.archivedAt) return replacement;
  await tx.update(c).set({ assignedTo: owner.id }).where(eq(c.id, ctx.contract.id));
  await tx.update(erpTasks).set({ assignedTo: owner.id, version: sql`version+1` }).where(and(
    inArray(
      erpTasks.id,
      (await tx.select({ id: events.taskId }).from(events).where(eq(events.contractId, ctx.contract.id)))
        .flatMap(
          (v) => v.id ? [v.id] : [],
        ),
    ),
    isNull(erpTasks.completedAt),
    isNull(erpTasks.archivedAt),
  ));
  ctx.contract.assignedTo = owner.id;
  const today = seoulDay(now);
  await task(tx, ctx, "reassign", today, "담당자 재배정 확인", today, owner.id);
  return replacement;
}
async function record(
  tx: Tx,
  ctx: Pick<Context, "contract" | "quote">,
  event: string,
  effectiveOn: string,
  note: string,
  staffId: string | null,
  extra: EventFields = {},
) {
  const [prior] = await tx.select().from(events).where(
    and(eq(events.contractId, ctx.contract.id), eq(events.event, event), eq(events.effectiveOn, effectiveOn)),
  );
  if (prior) return prior;
  const [row] = await tx.insert(events).values({
    contractId: ctx.contract.id,
    event,
    effectiveOn,
    note,
    staffId,
    ...extra,
  }).returning();
  await tx.insert(erpActivity).values({
    entity: "quote",
    entityId: ctx.quote.id,
    action: "update",
    staffId,
    note: publicText(note),
  });
  return row;
}
async function task(
  tx: Tx,
  ctx: Pick<Context, "contract" | "quote">,
  event: string,
  date: string,
  label: string,
  dueOn: string,
  assignedTo: string,
  notify = false,
) {
  const row = await record(tx, ctx, event, date, label, null);
  const body = ctx.quote.quoteNo + " · " + label;
  if (row.taskId) {
    if (event === "backlog" || event === "sync_failure") {
      await tx.update(erpTasks).set({
        completedAt: null,
        completedBy: null,
        assignedTo,
        body,
        dueOn,
        version: sql`version+1`,
      }).where(
        and(
          eq(erpTasks.id, row.taskId),
          isNull(erpTasks.archivedAt),
          or(isNotNull(erpTasks.completedAt), ne(erpTasks.body, body), ne(erpTasks.assignedTo, assignedTo)),
        ),
      );
    } else if (event === "review") {
      await tx.update(erpTasks).set({ assignedTo, body, version: sql`version+1` }).where(and(
        eq(erpTasks.id, row.taskId),
        isNull(erpTasks.completedAt),
        isNull(erpTasks.archivedAt),
        or(ne(erpTasks.assignedTo, assignedTo), ne(erpTasks.body, body)),
      ));
    }
    return row.taskId;
  }
  const key = "contract/" + ctx.contract.id + "/" + event + "/" + date;
  const [job] = await tx.insert(erpTasks).values({
    entity: "client",
    entityId: ctx.contract.clientId,
    assignedTo,
    dueOn,
    body,
    creationKey: randomUUID(),
    createdBy: assignedTo,
    eventKey: key,
    inputHash: sha256(key),
  }).returning({ id: erpTasks.id });
  const [recipient] = notify
    ? await tx.select({ slack: erpStaff.slackUserId }).from(erpStaff).where(eq(erpStaff.id, assignedTo))
    : [];
  await tx.update(events).set({
    taskId: job.id,
    dmState: notify ? (recipient?.slack ? "pending" : "off") : null,
  })
    .where(eq(events.id, row.id));
  return job.id;
}
async function completeGroup(
  tx: Tx,
  contractId: string,
  event: "backlog" | "sync_failure",
  staffId: string,
  now: Date,
) {
  const [group] = await tx.select({ task: events.taskId }).from(events).where(and(
    eq(events.contractId, contractId),
    eq(events.event, event),
  ));
  if (group?.task) {
    await tx.update(erpTasks).set({
      completedAt: now.toISOString(),
      completedBy: staffId,
      version: sql`version+1`,
    }).where(and(eq(erpTasks.id, group.task), isNull(erpTasks.completedAt)));
  }
}
async function permit(tx: Tx, ctx: Context, id: string, owner = false) {
  const staff = await actor(tx, id, owner);
  if (staff.role !== "owner" && ctx.contract.assignedTo !== id) throw denied();
  return staff;
}
async function activate(tx: Tx, ctx: Context, today: string, staffId: string | null) {
  if (ctx.period) return ctx.period;
  const q = ctx.rev.terms, st = q.serviceTerms;
  if (ctx.contract.serviceKind !== "monthly") throw conflict("월정액 계약을 선택해 주세요.");
  if (
    !ctx.contract.siteId || !st.startOn || !st.endOn || !st.visitCycle || !q.total || st.endOn < st.startOn ||
    (st.autoRenew && !alignedTerm(st.startOn, st.endOn))
  ) {
    await task(
      tx,
      ctx,
      "conditions",
      ctx.signedOn,
      "서명한 계약의 현장·기간·금액 확인",
      today,
      ctx.managerId,
    );
    return null;
  }
  const [period] = await tx.insert(t).values({
    contractId: ctx.contract.id,
    startOn: st.startOn,
    signedEndOn: st.endOn,
    currentEndOn: st.endOn,
    activatedOn: today,
    monthlyTotal: q.total,
    visitCycle: st.visitCycle,
    noticeDays: st.noticeDays,
    autoRenew: st.autoRenew,
    renewMonths: st.autoRenew ? st.renewMonths : null,
    partialMonthRule: st.partialMonthRule ?? "confirm",
  }).returning();
  await record(tx, ctx, "activate", today, "정기관리 구독 활성화", staffId);
  ctx.period = period;
  return period;
}
async function periods(tx: Tx, ctx: Context, period: Terms, today: string) {
  const target = period.stopOn && period.stopOn <= today ? plusDays(period.stopOn, -1) : today;
  for (let n = 1; period.autoRenew && period.currentEndOn < target; n++) {
    const old = period.currentEndOn, interval = period.renewMonths!;
    let end = renewedEnd(period.startOn, old, interval);
    if (end <= old) throw conflict("서명한 갱신 기준일을 확인해 주세요.");
    if (n === 3 && end < target) {
      // 남은 동일 조건 기간은 기준일에서 바로 계산하고 한 범위로 대조한다.
      const jumps = Math.max(1, Math.floor(elapsedMonths(old, target) / interval));
      end = renewedEnd(period.startOn, old, interval * jumps);
      if (end < target) end = renewedEnd(period.startOn, end, interval);
      await task(
        tx,
        ctx,
        "renew_backlog",
        plusDays(old, 1),
        "자동 갱신 이력 대조 · " + plusDays(old, 1) + " ~ " + end,
        today,
        (await approvalOwner(tx)).id,
      );
    }
    await tx.update(t).set({ currentEndOn: end }).where(eq(t.contractId, ctx.contract.id));
    await record(tx, ctx, "renew", plusDays(old, 1), "동일 조건 자동 갱신", null, { oldEnd: old, newEnd: end });
    period.currentEndOn = end;
  }
  const end = lastSupplyDay(period.currentEndOn, period.stopOn);
  if (end < today) {
    await record(tx, ctx, "ended", end, period.stopOn ? "정기관리 해지" : "정기관리 만료", null);
    const retainThrough = (Number((period.stopOn ?? end).slice(0, 4)) + 10) + "-12-31";
    if (ctx.contract.retainThrough !== retainThrough) {
      await tx.update(c).set({ retainThrough }).where(eq(c.id, ctx.contract.id));
    }
  } else {
    const n = today >= plusDays(end, -7) ? 7 : today >= plusDays(end, -30) ? 30 : null;
    if (n && !period.stopOn && !(n === 30 && period.autoRenew && period.renewMonths === 1)) {
      await task(
        tx,
        ctx,
        "notice" + n,
        end,
        (period.autoRenew ? "구독 갱신" : "구독 만료") + " " + n + "일 전 알림 · " + end,
        today,
        ctx.managerId,
        true,
      );
    }
  }
  return end;
}
async function candidates(tx: Tx, clientId: string, siteId: string | null, month: string) {
  return tx.select({
    id: bills.id,
    no: bills.billNo,
    siteId: bills.siteId,
    status: bills.status,
    total: bills.totalAmount,
    contractId: links.contractId,
  })
    .from(bills).leftJoin(links, eq(links.billId, bills.id)).where(
      and(
        eq(bills.clientId, clientId),
        eq(bills.supplyMonth, month),
        ne(bills.status, "cancelled"),
        or(isNull(bills.siteId), siteId ? eq(bills.siteId, siteId) : undefined),
      ),
    ).orderBy(asc(bills.id));
}
function historicalMonth(ctx: Context, p: Terms, month: string, today: string) {
  return month < monthOf(p.activatedOn) || month < monthOf(ctx.signedOn) ||
    (month === monthOf(ctx.signedOn) && p.startOn < ctx.signedOn && ctx.signedOn > month) ||
    today > nextMonth(month).slice(0, 8) + "10";
}
async function draft(
  tx: Tx,
  billing: BillingService,
  ctx: Context,
  cmd: Command,
  today: string,
  staffId: string | null,
  owner: boolean,
) {
  const monthly = ctx.contract.serviceKind === "monthly", month = monthOf(cmd.supplyDate), period = ctx.period;
  const existing = await tx.select().from(links).where(
    and(eq(links.contractId, ctx.contract.id), monthly ? eq(links.supplyMonth, month) : undefined),
  );
  if (existing.length) return { billId: existing[0].billId, created: false };
  if ((monthly && (!period || month !== cmd.supplyDate)) || cmd.supplyDate > today) {
    throw conflict("공급일과 계약 기간을 확인해 주세요.");
  }
  const last = monthEnd(month.slice(0, 7));
  const end = period && lastSupplyDay(
    period.autoRenew && period.currentEndOn < last ? last : period.currentEndOn,
    period.stopOn,
  );

  if (
    period &&
    (today < period.startOn || month < monthOf(period.startOn) || month > monthOf(end!) ||
      end! < period.startOn)
  ) throw conflict("계약 기간 밖의 공급월입니다.");
  if (!monthly && cmd.supplyDate < ctx.signedOn) {
    if (!owner) throw denied();
    if (!cmd.reason) throw conflict("서명 전 공급일의 근거를 입력해 주세요.");
  }
  // 수기 초안의 거래처 공유 잠금과 직렬화해 이미 저장된 수기 청구를 빠뜨리지 않는다.
  await tx.select({ id: erpClients.id }).from(erpClients).where(eq(erpClients.id, ctx.contract.clientId)).for(
    "update",
  );
  const matches = await candidates(tx, ctx.contract.clientId, ctx.contract.siteId, month);
  const [successor] = monthly
    ? await tx.select({ id: t.contractId, start: t.startOn }).from(t).where(eq(t.previousId, ctx.contract.id))
    : [];
  const overlap = !!period &&
    (!!period.previousId && period.startOn !== monthOf(period.startOn) && month === monthOf(period.startOn) ||
      !!successor && successor.start !== monthOf(successor.start) && month === monthOf(successor.start));
  const partial = !!period && (month < period.startOn || last > end!);
  const signed = ctx.rev.terms;
  let lines = signed.lines.map((v) => ({ name: cleanErpText(v.name), supplyAmount: v.supplyAmount }));
  const amounts = lineAmounts(lines, signed.taxType);
  if (amounts.total !== signed.total || amounts.tax !== signed.tax || amounts.supply !== signed.supply) {
    throw conflict("서명 견적의 품목과 세액을 확인해 주세요.");
  }
  if (partial && period.partialMonthRule === "prorate") {
    const from = month < period.startOn ? period.startOn : month, through = last > end! ? end! : last;
    const days = Number(through.slice(8)) - Number(from.slice(8)) + 1, divisor = Number(last.slice(8));
    lines = lines.map((line) => ({
      ...line,
      supplyAmount: Number(
        (BigInt(line.supplyAmount) * BigInt(days) + BigInt(Math.floor(divisor / 2))) / BigInt(divisor),
      ),
    }))
      .filter((line) => line.supplyAmount > 0);
  }
  const confirmAmount = partial && period.partialMonthRule === "confirm";
  const historical = !!period && historicalMonth(ctx, period, month, today);
  const [review] = await tx.select().from(events).where(
    and(eq(events.contractId, ctx.contract.id), eq(events.event, "review"), eq(events.effectiveOn, month)),
  );
  const needsOwner = overlap || matches.length > 0 || historical ||
    review?.note.includes("대조") === true;
  if (
    cmd.candidateIds &&
    [...cmd.candidateIds].sort().join() !== matches.map((v) => v.id).sort().join()
  ) throw conflict("기존 청구 목록이 바뀌었습니다. 다시 확인해 주세요.");
  if (
    !lines.length || (needsOwner && (!owner || !cmd.reason || (matches.length && !cmd.candidateIds))) ||
    (confirmAmount && (!staffId || !cmd.reason || (!cmd.lines && !cmd.linkBillId)))
  ) {
    const label = [
      month.slice(0, 7),
      needsOwner ? "청구 대조 필요" : "",
      !lines.length ? "일할 공급가 0원 · 청구 대상 확인" : "",
      confirmAmount ? "일부 월 합의 품목·금액 확인" : "",
    ].filter(Boolean).join(" · ");
    if (!historical) {
      await task(
        tx,
        ctx,
        "review",
        month,
        label,
        today,
        needsOwner ? (await approvalOwner(tx)).id : ctx.managerId,
      );
    }
    return { review: label, candidates: matches };
  }
  if (cmd.lines && !confirmAmount) throw conflict("일부 월만 합의 품목을 입력할 수 있습니다.");
  let billId: string;
  if (cmd.linkBillId) {
    if (!owner || !cmd.reason) throw denied();
    const match = matches.find((v) =>
      v.id === cmd.linkBillId && !v.contractId && (!v.siteId || v.siteId === ctx.contract.siteId)
    );
    if (!match) throw conflict("같은 거래처·현장·공급월의 미연결 청구를 선택해 주세요.");
    billId = match.id;
  } else {
    const input = createBillInput.parse({
      title: cleanErpText(signed.title),
      requestKey: randomUUID(),
      clientId: ctx.contract.clientId,
      siteId: ctx.contract.siteId,
      supplyMonth: month,
      writtenOn: monthly ? monthEnd(month.slice(0, 7)) : cmd.supplyDate,
      industry: signed.industry,
      taxType: signed.taxType,
      lineItems: cmd.lines ?? lines,
    });
    billId = (await billing.createDraftIn(
      tx,
      staffId ?? ctx.managerId,
      input,
      undefined,
      staffId ? undefined : ctx.quote.quoteNo,
    )).id;
  }
  await tx.insert(links).values({
    contractId: ctx.contract.id,
    supplyMonth: month,
    serviceKind: ctx.contract.serviceKind,
    billId,
    origin: cmd.linkBillId ? "linked" : staffId ? "staff" : "automatic",
    staffId,
    reason: cmd.reason,
  });
  const [bill] = await tx.select({ no: bills.billNo }).from(bills).where(eq(bills.id, billId));
  await record(
    tx,
    ctx,
    "bill",
    month,
    (cmd.linkBillId ? "기존 청구 연결" : staffId ? "청구 초안 등록" : "정기 청구 초안 자동 등록") + " · " +
      bill.no,
    staffId,
  );
  if (review?.taskId) {
    await tx.update(erpTasks).set({
      completedAt: new Date().toISOString(),
      completedBy: staffId ?? ctx.managerId,
      version: sql`version+1`,
    })
      .where(and(eq(erpTasks.id, review.taskId), isNull(erpTasks.completedAt)));
  }
  return { billId, created: !cmd.linkBillId };
}

type RunDb = Pick<BillingDb, "select" | "update" | "transaction">;
type SyncCounts = { locked: boolean; processed: number; drafts: number; failed: number };
type RunLocked = (db: BillingDb, run: (session: RunDb) => Promise<SyncCounts>) => Promise<SyncCounts>;
const emptyRun = (locked: boolean): SyncCounts => ({ locked, processed: 0, drafts: 0, failed: 0 });
export const withSubscriptionLock: RunLocked = async (db, run) => {
  const client = await db.$client.connect();
  let acquired = false, discard = true;
  try {
    const lock = await client.query(
      "SELECT pg_try_advisory_lock(hashtextextended('erp-subscriptions/sync',0)) AS locked",
    );
    acquired = lock.rows[0].locked;
    discard = false;
    if (!acquired) return emptyRun(false);
    return await run(drizzle(client, { schema }));
  } finally {
    try {
      if (acquired) {
        discard = true;
        const unlock = await client.query(
          "SELECT pg_advisory_unlock(hashtextextended('erp-subscriptions/sync',0)) AS unlocked",
        );
        discard = unlock.rows[0]?.unlocked !== true;
      }
    } finally {
      client.release(discard);
    }
  }
};

export class SubscriptionService {
  private billing: BillingService;
  constructor(
    private db: BillingDb,
    private clock = () => new Date(),
    private runLocked: RunLocked = withSubscriptionLock,
  ) {
    this.billing = new BillingService(db);
  }
  private today() {
    return seoulDay(this.clock());
  }
  async activate(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      const ctx = await load(tx, id), today = this.today();
      await manager(tx, ctx, this.clock());
      await permit(tx, ctx, staffId);
      return { active: !!await activate(tx, ctx, today, staffId) };
    });
  }
  async makeDraft(id: string, staffId: string, raw: unknown) {
    const cmd = contractDraft.parse(raw);
    return this.db.transaction(async (tx) => {
      const ctx = await load(tx, id), today = this.today();
      await manager(tx, ctx, this.clock());
      const staff = await permit(tx, ctx, staffId);
      if (ctx.period) await periods(tx, ctx, ctx.period, today);
      return draft(tx, this.billing, ctx, cmd, today, staffId, staff.role === "owner");
    });
  }
  async stop(id: string, staffId: string, raw: unknown) {
    const cmd = contractStop.parse(raw);
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      if (cmd.replacementId === id) throw conflict("다른 서명 계약을 선택해 주세요.");
      const ids = [id, ...(cmd.replacementId ? [cmd.replacementId] : [])].sort();
      await tx.select({ id: c.id }).from(c).where(inArray(c.id, ids)).orderBy(asc(c.id)).for("update");
      const ctx = await load(tx, id), p = ctx.period, today = this.today();
      if (!p || cmd.stopOn < p.startOn || cmd.stopOn > plusDays(p.currentEndOn, 1)) {
        throw conflict("구독 기간 안의 공급 중단일을 선택해 주세요.");
      }
      if (p.stopOn && (p.stopOn !== cmd.stopOn || p.stopReason !== cmd.reason)) {
        throw conflict("이미 등록한 해지 내역을 확인해 주세요.");
      }
      const [existing] = await tx.select().from(t).where(eq(t.previousId, id));
      if (p.stopOn && (existing?.contractId ?? null) !== (cmd.replacementId ?? null)) {
        throw conflict("이미 중단한 계약입니다.");
      }
      if (cmd.replacementId) {
        const next = await load(tx, cmd.replacementId);
        if (
          next.contract.clientId !== ctx.contract.clientId || next.contract.siteId !== ctx.contract.siteId ||
          next.rev.terms.serviceTerms.startOn !== cmd.stopOn ||
          next.contract.serviceKind !== "monthly" || next.period?.stopOn ||
          next.period?.previousId && next.period.previousId !== id || p.previousId === next.contract.id
        ) {
          throw conflict("같은 거래처·현장과 중단일에 시작하는 새 서명 계약을 선택해 주세요.");
        }
        if (!await activate(tx, next, today, staffId)) throw conflict("교체 계약 조건을 확인해 주세요.");
        await tx.update(t).set({ previousId: id }).where(eq(t.contractId, next.contract.id));
        await record(
          tx,
          next,
          "replacement",
          cmd.stopOn,
          "이전 계약 " + ctx.quote.quoteNo + " 교체 · " + cmd.reason,
          staffId,
        );
      }
      await tx.update(t).set({ stopOn: cmd.stopOn, stopBy: staffId, stopReason: cmd.reason }).where(
        eq(t.contractId, id),
      );
      await record(tx, ctx, "stop", cmd.stopOn, "공급 중단 · " + cmd.reason, staffId);
      const rows = await tx.select({ month: links.supplyMonth, status: bills.status, no: bills.billNo }).from(
        links,
      )
        .innerJoin(bills, eq(bills.id, links.billId)).where(eq(links.contractId, id));
      for (const row of rows) {
        if (row.month >= monthOf(cmd.stopOn) && !["issued", "cancelled"].includes(row.status)) {
          await task(
            tx,
            ctx,
            "stop_bill",
            row.month,
            "공급 중단에 따른 청구 검토 · " + row.no,
            today,
            ctx.managerId,
          );
        }
      }
      return { ok: true };
    });
  }
  async sync() {
    const today = this.today();
    return this.runLocked(this.db, async (session) => {
      const result = emptyRun(true);
      await session.update(events).set({ dmState: "review" }).where(
        and(
          eq(events.dmState, "claimed"),
          lte(events.dmClaimedAt, new Date(this.clock().getTime() - 5 * 60000).toISOString()),
        ),
      );
      const signed = await session.select({ id: c.id }).from(c).where(
        and(eq(c.serviceKind, "monthly"), isNull(c.archivedAt)),
      ).orderBy(asc(c.id));
      for (const { id } of signed) {
        try {
          const made = await session.transaction(async (unit) => {
            const ctx = await load(unit, id);
            await manager(unit, ctx, this.clock());
            if (ctx.contract.syncFailures) {
              await unit.update(c).set({ syncFailures: 0 }).where(eq(c.id, id));
              await completeGroup(unit, id, "sync_failure", ctx.managerId, this.clock());
            }
            const p = await activate(unit, ctx, today, null);
            if (!p) return 0;
            const end = await periods(unit, ctx, p, today);
            const processed = await unit.select({ month: links.supplyMonth }).from(links).where(
              eq(links.contractId, id),
            );
            const completed = new Set(processed.map((v) => v.month));
            const reviews = await unit.select({ month: events.effectiveOn }).from(events).where(
              and(eq(events.contractId, id), eq(events.event, "review")),
            );
            const held = new Set(reviews.map((v) => v.month));
            let count = 0, eligible = 0, oldest = "", newest = "", backlog = 0;
            if (today < p.startOn || end < p.startOn) return 0;
            const first = monthOf(p.startOn), final = monthOf(end < today ? end : today);
            for (let month = final; month >= first; month = nextMonth(month, -1)) {
              if (completed.has(month) || held.has(month)) continue;
              if (historicalMonth(ctx, p, month, today) || eligible >= 3) {
                oldest = month;
                newest ||= month;
                backlog++;
              } else {
                eligible++;
                const outcome = await draft(unit, this.billing, ctx, { supplyDate: month }, today, null, false);
                if (outcome.created) count++;
              }
            }
            if (backlog) {
              await task(
                unit,
                ctx,
                "backlog",
                first,
                "미연결 공급월 대조 · " + oldest.slice(0, 7) + " ~ " + newest.slice(0, 7) + " 중 " + backlog +
                  "개월",
                today,
                (await approvalOwner(unit)).id,
              );
            } else {
              await completeGroup(unit, id, "backlog", ctx.managerId, this.clock());
            }
            return count;
          });
          result.processed++;
          result.drafts += made;
        } catch (error) {
          result.failed++;
          console.error("[구독 동기화]", id, error instanceof Error ? error.constructor.name : "Error");
          try {
            await session.transaction(async (unit) => {
              const [contract] = await unit.select().from(c).where(eq(c.id, id)).for("update");
              if (!contract || contract.archivedAt) return;
              const failures = (contract.syncFailures ?? 0) + 1;
              await unit.update(c).set({ syncFailures: failures }).where(eq(c.id, id));
              if (failures < 2) return;
              const [quote] = await unit.select().from(quotes).where(eq(quotes.id, contract.quoteId));
              await task(
                unit,
                { contract, quote },
                "sync_failure",
                seoulDay(new Date(contract.createdAt)),
                "계약 동기화 반복 실패 · 서명 자료와 거래처·현장 상태 확인",
                today,
                (await approvalOwner(unit)).id,
              );
            });
          } catch (reportError) {
            console.error(
              "[구독 실패 기록]",
              id,
              reportError instanceof Error ? reportError.constructor.name : "Error",
            );
          }
        }
      }
      return result;
    });
  }
  async list(staff: Reader) {
    const rows = await this.db.select({
      contract: c,
      period: t,
      terms: revisions.terms,
      number: quotes.quoteNo,
      revision: revisions.revision,
    })
      .from(c).innerJoin(revisions, eq(revisions.id, c.revisionId)).innerJoin(quotes, eq(quotes.id, c.quoteId))
      .leftJoin(t, eq(t.contractId, c.id)).where(readableContracts(staff)).orderBy(
        desc(c.createdAt),
        asc(c.id),
      );
    return rows.map(({ contract, period, terms, number, revision }) => ({
      id: contract.id,
      title: terms.title,
      client: terms.clientName,
      site: terms.siteName,
      number,
      revision,
      kind: contract.serviceKind,
      monthlyTotal: period?.monthlyTotal ?? null,
      visitCycle: period?.visitCycle ?? null,
      startOn: period?.startOn ?? null,
      endOn: period ? lastSupplyDay(period.currentEndOn, period.stopOn) : null,
      status: period
        ? subscriptionState(period.startOn, period.currentEndOn, period.stopOn, this.today())
        : contract.serviceKind === "once"
        ? "단건"
        : "활성화 대기",
    }));
  }
  async toolRows(staff: Reader, name: string | undefined, offset: number, limit: number) {
    const term = cleanErpText(name ?? "").trim();
    const pattern = "%" + term.replace(/[\\%_]/g, "\\$&") + "%";
    const rows = await this.db.select({ id: c.id, terms: revisions.terms, period: t }).from(t)
      .innerJoin(c, eq(c.id, t.contractId)).innerJoin(revisions, eq(revisions.id, c.revisionId))
      .where(
        and(
          readableContracts(staff),
          term
            ? or(
              ilike(sql`${revisions.terms}->>'title'`, pattern),
              ilike(sql`${revisions.terms}->>'siteName'`, pattern),
              ilike(sql`${revisions.terms}->>'clientName'`, pattern),
            )
            : undefined,
        ),
      )
      .orderBy(asc(c.id)).offset(offset).limit(limit + 1);
    return {
      items: rows.slice(0, limit).map(({ id, terms, period: p }) =>
        subscriptionRow.parse({
          id,
          title: terms.title,
          client: terms.clientName,
          site: terms.siteName,
          monthlyTotal: p.monthlyTotal,
          visitCycle: p.visitCycle,
          startOn: p.startOn,
          endOn: lastSupplyDay(p.currentEndOn, p.stopOn),
          status: subscriptionState(p.startOn, p.currentEndOn, p.stopOn, this.today()),
        })
      ),
      hasMore: rows.length > limit,
    };
  }
  async billSource(billId: string, staff: Reader) {
    const [row] = await this.db.select({
      contractId: links.contractId,
      month: links.supplyMonth,
      origin: links.origin,
    }).from(links).innerJoin(c, eq(c.id, links.contractId)).where(
      and(eq(links.billId, billId), readableContracts(staff)),
    );
    return row ?? null;
  }
  async detail(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      const ctx = await load(tx, id, false), p = ctx.period;
      await permit(tx, ctx, staffId);
      const charges = await tx.select({
        billId: bills.id,
        no: bills.billNo,
        status: bills.status,
        month: links.supplyMonth,
        total: bills.totalAmount,
        origin: links.origin,
      })
        .from(links).innerJoin(bills, eq(bills.id, links.billId)).where(eq(links.contractId, id)).orderBy(
          desc(links.supplyMonth),
        );
      const history = await tx.select().from(events).where(eq(events.contractId, id)).orderBy(desc(events.at));
      const created = new Set(charges.map((v) => v.month));
      const end = p && lastSupplyDay(p.currentEndOn, p.stopOn);
      let next: string | null = null;
      if (p && end && end >= p.startOn) {
        for (let month = monthOf(p.startOn); month <= end; month = nextMonth(month)) {
          if (!created.has(month)) {
            next = month;
            break;
          }
          if (month === monthOf(end)) break;
        }
      }
      return {
        id,
        quoteId: ctx.quote.id,
        quoteNo: ctx.quote.quoteNo,
        revision: ctx.rev.revision,
        requestId: ctx.contract.requestId,
        assignedTo: ctx.contract.assignedTo,
        clientId: ctx.contract.clientId,
        siteId: ctx.contract.siteId,
        terms: ctx.rev.terms,
        period: p ?? null,
        status: p ? subscriptionState(p.startOn, p.currentEndOn, p.stopOn, this.today()) : null,
        nextMonth: next,
        today: this.today(),
        charges,
        history: history.map(({ event, effectiveOn, note, oldEnd, newEnd, dmState }) => ({
          event,
          effectiveOn,
          note,
          oldEnd,
          newEnd,
          dmState,
        })),
      };
    });
  }
  async claimNotice() {
    return this.db.transaction(async (tx) => {
      const [notice] = await tx.select().from(events).where(
        and(
          eq(events.dmState, "pending"),
          or(isNull(events.dmNextAttemptAt), lte(events.dmNextAttemptAt, this.clock().toISOString())),
        ),
      ).orderBy(
        asc(events.at),
        asc(events.id),
      ).limit(1);
      if (!notice) return null;
      const ctx = await load(tx, notice.contractId);
      const [pending] = await tx.select({ attempts: events.dmAttempts }).from(events).where(
        and(
          eq(events.id, notice.id),
          eq(events.dmState, "pending"),
          or(isNull(events.dmNextAttemptAt), lte(events.dmNextAttemptAt, this.clock().toISOString())),
        ),
      ).for("update");
      if (!pending) return null;
      const staff = await manager(tx, ctx, this.clock());
      const attempt = (pending.attempts ?? 0) + 1;
      await tx.update(events).set({
        dmAttempts: attempt,
        dmNextAttemptAt: null,
        dmState: staff.slackUserId ? "claimed" : "off",
        dmClaimedAt: this.clock().toISOString(),
      }).where(eq(events.id, notice.id));
      return staff.slackUserId
        ? {
          id: notice.id,
          user: staff.slackUserId,
          staffId: staff.id,
          contractId: ctx.contract.id,
          attempt,
          text: ctx.quote.quoteNo + " · " + publicLabel(ctx.rev.terms.clientName) + " · " +
            publicText(notice.note),
        }
        : null;
    });
  }
  async finishNotice(id: string, attempt: number, state: "sent" | "off" | "review" | "pending") {
    const retry = state === "pending" && attempt < 4;
    await this.db.update(events).set({
      dmState: state === "pending" && !retry ? "review" : state,
      dmNextAttemptAt: retry
        ? new Date(this.clock().getTime() + 60000 * 2 ** (attempt - 1)).toISOString()
        : null,
    }).where(
      and(eq(events.id, id), eq(events.dmState, "claimed"), eq(events.dmAttempts, attempt)),
    );
  }
}
