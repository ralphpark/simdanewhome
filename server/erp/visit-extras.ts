import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  contractBills as sources,
  erpActivity,
  erpBills as bills,
  erpClients,
  erpSiteAssets,
  erpSites,
  erpStaff,
  erpVisits as visits,
  signContracts,
  subscriptionTerms,
  visitExtras as x,
} from "../../shared/erp-schema";
import {
  changeExtra,
  extraAmounts,
  extraApprovalLimit,
  extraLine,
  extraLabelIssue,
  mismatchedExtraLine,
  settleExtra,
  type Settlement,
  targetMonth,
} from "../../shared/erp-visit-extras";
import { type BillLine, lineAmounts, singleLine } from "../../shared/erp-billing";
import { lastSupplyDay, monthOf } from "../../shared/erp-subscriptions";
import { ErpStoreError } from "./error";
import { actor, type BillingDb, type BillingTx as Tx, lockBill, validParties } from "./billing-records";
import { BillingService } from "./billing-service";
import { conflict, createBillInput, denied, missing, seoulDay } from "./billing-domain";
import { activeBill } from "./payment-postings";
import { sha256 } from "./quote-pdf";
import { visitScope } from "./field-photos";
import { fieldSchemaPending } from "./intake-log";
type Row = typeof x.$inferSelect;
type Visit = typeof visits.$inferSelect;
type Bill = typeof bills.$inferSelect;
type Locked = Awaited<ReturnType<typeof lockBill>>;
type Contract = typeof signContracts.$inferSelect;
type Source = typeof sources.$inferSelect;
const stamp = () => new Date().toISOString();
const billLines = (b: Bill) => b.lineItems ?? singleLine(b.itemName, b.supplyAmount) ?? [];
const editable = (rows: Row[]) => rows.filter((r) => !r.billId && !r.archivedAt);
const versionOf = (rows: Row[]) => rows.reduce((n, r) => Math.max(n, r.batchVersion), 0);
function effectiveRows(rows: Row[]) {
  const active = rows.filter((r) => !r.archivedAt);
  const corrected = new Set(active.map((r) => r.correctsId));
  return active.filter((r) => !corrected.has(r.id));
}
function totalOf(rows: Pick<Row, "quantity" | "unitSupply" | "taxType">[]) {
  try {
    const total = rows.reduce((n, r) => n + extraAmounts(r).total, 0);
    if (Number.isSafeInteger(total)) return total;
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
  }
  throw conflict("추가 작업 합계가 안전한 원 단위 범위를 넘었습니다.");
}
async function history(
  tx: Tx,
  visitId: string,
  staffId: string | null,
  action: "create" | "update" | "read",
  note: string,
) {
  await tx.insert(erpActivity).values({ entity: "visit_extra", entityId: visitId, staffId, action, note });
}
async function context(tx: Tx, id: string, staffId: string,mode:"share"|"update"="update") {
  const [user] = await tx.select({ role: erpStaff.role }).from(erpStaff).where(eq(erpStaff.id, staffId));
  if (!user) throw denied();
  const [hint] = await tx.select({ contractId: visits.contractId }).from(visits).where(
    and(eq(visits.id, id), user.role === "owner" ? undefined : eq(visits.assignedTo, staffId)),
  );
  if (!hint) throw missing();
  const [contract] = hint.contractId
    ? await tx.select().from(signContracts).where(eq(signContracts.id, hint.contractId)).for(mode)
    : [];
  const { v, me } = await visitScope(tx, id, staffId,mode);
  if (v.contractId !== hint.contractId) throw conflict();
  return { v, me, contract };
}
const rowsFor = (tx: Tx, id: string) =>
  tx.select().from(x).where(eq(x.visitId, id)).orderBy(asc(x.createdAt), asc(x.id));
const billSource = (tx: Tx, c: Contract, day: string) =>
  tx.select().from(sources).where(
    and(
      eq(sources.contractId, c.id),
      c.serviceKind === "monthly" ? eq(sources.supplyMonth, targetMonth(day)) : undefined,
    ),
  ).then((rs) => rs[0]);
async function candidates(tx: Tx, v: Visit, month: string, includeCancelled = true) {
  return tx.select({
    id: bills.id,
    no: bills.billNo,
    status: bills.status,
    version: bills.contentVersion,
    siteId: bills.siteId,
    month: bills.supplyMonth,
    date: bills.writtenOn,
    taxType: bills.taxType,
    lines: bills.lineItems,
    itemName: bills.itemName,
    supply: bills.supplyAmount,
    contractId: sources.contractId,
  })
    .from(bills).leftJoin(sources, eq(sources.billId, bills.id)).where(
      and(
        eq(bills.clientId, v.clientId),
        eq(bills.supplyMonth, month),
        or(eq(bills.siteId, v.siteId), isNull(bills.siteId)),
        includeCancelled ? undefined : ne(bills.status, "cancelled"),
      ),
    ).orderBy(asc(bills.id));
}
async function mark(tx: Tx, rows: Row[], reason: string | null) {
  const ids = rows.filter((r) => r.holdReason !== reason).map((r) => r.id);
  if (ids.length) await tx.update(x).set({ holdReason: reason }).where(inArray(x.id, ids));
}
async function assignLine(
  tx: Tx,
  r: Row,
  billId: string,
  version: number,
  number: number,
  line: BillLine,
  command?: { input: Settlement; staff: string },
) {
  const updated = await tx.update(x).set({
    billId,
    billVersion: version,
    lineNo: number,
    billedLine: line,
    allocatedAt: stamp(),
    holdReason: null,
    ...(command && {
      resolutionBy: command.staff,
      resolutionKey: command.input.key,
      resolutionHash: sha256(JSON.stringify(command.input)),
      resolutionReason: command.input.reason,
    }),
  }).where(and(eq(x.id, r.id), isNull(x.billId))).returning({ id: x.id });
  if (updated.length !== 1) throw conflict("이미 배부된 줄입니다.");
}
function appendIssue(lines: BillLine[], row: Row, b: Bill, actual: string) {
  if (row.taxType !== b.taxType) return "문서 세율 불일치";
  if (lines.length >= 16) return "품목 16줄 한도";
  const line = extraLine(row, actual);
  const issue = extraLabelIssue(line);
  if (issue) return issue;
  // 구분자 도입 전에 확인한 표기가 거절되던 줄은 담당자가 새 표기를 확인한다.
  const oldName = actual.slice(5).replace("-", "/") + " " + row.item + " " + row.quantity + "개";
  if (row.confirmedLabel ? row.confirmedLabel !== line.name : extraLabelIssue({ ...line, name: oldName })) {
    return "청구 품목 표시가 바뀌었습니다. 줄을 수정하고 다시 확인해 주세요.";
  }
  if (lineAmounts([...lines, line], b.taxType).total === null) return "청구 합계 한도";
  return null;
}
async function append(
  tx: Tx,
  billing: BillingService,
  ctx: Locked,
  v: Visit,
  rows: Row[],
  staff: string,
  cmd?: Settlement,
  automatic = false,
) {
  const b = ctx.bill, lines = [...billLines(b)], plan: { r: Row; n: number; line: BillLine }[] = [];
  for (const r of rows) {
    const issue = appendIssue(lines, r, b, v.actualOn!);
    if (issue) {
      if (cmd) throw conflict(issue);
      await mark(tx, [r], issue);
      continue;
    }
    const line = extraLine(r, v.actualOn!);
    lines.push(line);
    plan.push({ r, n: lines.length, line });
  }
  if (!plan.length) return;
  await billing.patchIn(tx, ctx, staff, {
    expectedVersion: b.contentVersion,
    expectedStatus: "draft",
    lineItems: lines,
  }, automatic);
  for (const p of plan) {
    await assignLine(
      tx,
      p.r,
      b.id,
      b.contentVersion + 1,
      p.n,
      p.line,
      cmd ? { input: cmd, staff } : undefined,
    );
  }
  await history(
    tx,
    v.id,
    automatic ? null : staff,
    "update",
    (automatic ? "자동 처리 · " : "") + (cmd ? "대표 대조" : "계약 자동 배부") + " · 청구 " + b.billNo + " · " + plan.length + "줄",
  );
}
function fullyConfirmed(rows: Row[], total: number, v: Visit) {
  return rows.every((r) =>
    (r.confirmedBy === v.assignedTo || !!r.proxyReason) && !!r.confirmedAt && (total < extraApprovalLimit || !!r.ownerAt)
  );
}
async function autoVisit(
  tx: Tx,
  billing: BillingService,
  v: Visit,
  c: Contract | undefined,
  src: Source | undefined,
  staff: string,
  today: string,
  ctx?: Locked,
  automatic = false,
) {
  if (!v.actualOn || v.state !== "done") return;
  const bill = ctx ?? (src ? await lockBill(tx, src.billId) : undefined);
  const all = await rowsFor(tx, v.id).for("update"), pending = editable(all);
  if (!pending.length || !fullyConfirmed(pending, totalOf(effectiveRows(all)), v)) return;
  const month = targetMonth(v.actualOn), b = bill?.bill;
  let reason: string | null = null;
  if (!c) reason = "무계약 · 실제 공급일과 거래처 확인";
  else if (c.archivedAt) reason = "종료·보관 계약 확인";
  else if (c.serviceKind === "monthly") {
    const [period] = await tx.select().from(subscriptionTerms).where(eq(subscriptionTerms.contractId, c.id));
    const [next] = await tx.select({ start: subscriptionTerms.startOn }).from(subscriptionTerms).where(
      eq(subscriptionTerms.previousId, c.id),
    );
    if (
      !period || month < monthOf(period.startOn) ||
      month > lastSupplyDay(period.currentEndOn, period.stopOn) || next && next.start <= month
    ) reason = "목표 공급월의 계약 종료·교체 또는 기간 확인";
  }
  if (!reason && !src) {
    if (!c || c.serviceKind === "once") reason = "단건 공급일·초안 확인";
    else if ((await candidates(tx, v, month, false)).length) reason = "수기 유사 청구 대조";
    else if (month <= today) reason = "구독 월 초안 생성·대조 대기";
  }
  if (!reason && b && src) {
    if (src.origin === "linked") reason = "기존 수기 청구의 품목 대조";
    else if (b.status !== "draft") reason = "편집 불가 청구 · " + (b.billNo ?? "");
    else if (
      b.clientId !== v.clientId || b.siteId !== v.siteId || !b.taxType || !billLines(b).length ||
      (c?.serviceKind === "once" ? b.writtenOn !== v.actualOn : b.supplyMonth !== month)
    ) reason = "거래처·현장·공급일·품목 대조";
    else if ((await activeBill(tx, b.id)).length) reason = "입금 배분된 청구";
    else {
      const versions = await tx.select({ version: x.billVersion }).from(x).where(eq(x.billId, b.id));
      if (b.contentVersion !== versions.reduce((n, r) => Math.max(n, r.version ?? 0), 1)) {
        reason = "청구 수동 편집·버전 대조";
      }
    }
  }
  if (reason || !bill) {
    await mark(tx, pending, reason);
    return;
  }
  const regular = pending.filter((r) => !r.correctsId);
  await mark(tx, pending.filter((r) => !!r.correctsId), "취소 청구 정정 · 대표 대조");
  for (const r of regular) {
    try {
      await tx.transaction(async unit => {
        const locked = await lockBill(unit, bill.bill.id);
        await append(unit, billing, locked, v, [r], staff, undefined, automatic);
      });
    } catch (err) {
      await mark(tx, [r], allocationFailure(err));
    }
  }
}
// 월 청구는 독립적으로 커밋한다. 실패한 방문의 청구 변경과 출처 배부만 함께 되돌린다.
function allocationFailure(err: unknown) {
  return err instanceof ErpStoreError && err.status < 500 ? err.message : "추가 작업 배부 오류 · 품목·공급 정보 대조 필요";
}
async function tryAllocation(tx: Tx, visitId: string, run: (unit: Tx) => Promise<void>) {
  try {
    await tx.transaction(run);
  } catch (err) {
    await mark(tx, editable(await rowsFor(tx, visitId)).filter((r) => r.confirmedAt), allocationFailure(err));
  }
}
export async function contractExtras(
  tx: Tx,
  billing: BillingService,
  c: Contract,
  staff: string,
  today: string,
  only?: Source,
  automatic = false,
) {
  try {
    await tx.transaction(async (n) => {
      const pending = await n.select({ v: visits }).from(x).innerJoin(visits, eq(visits.id, x.visitId))
        .where(
          and(
            eq(visits.contractId, c.id),
            isNull(x.billId),
            isNull(x.archivedAt),
            isNotNull(x.confirmedAt),
            only && c.serviceKind === "monthly" ? eq(x.targetMonth, only.supplyMonth) : undefined,
          ),
        ).orderBy(asc(x.visitId));
      const seen = new Set<string>();
      for (const { v } of pending) {
        if (seen.has(v.id) || !v.actualOn) continue;
        seen.add(v.id);
        await tryAllocation(n, v.id, async (unit) => {
          const source = only ?? await billSource(unit, c, v.actualOn!);
          await autoVisit(unit, billing, v, c, source, staff, today, undefined, automatic);
        });
      }
    });
  } catch (err) {
    if (!fieldSchemaPending(err)) console.error("[erp] 추가 작업 배부 단계 보류", c.id);
  }
}
async function inactiveAssignee(tx: Tx, id: string) {
  const [s] = await tx.select({ active: erpStaff.active, archived: erpStaff.archivedAt })
    .from(erpStaff).where(eq(erpStaff.id, id)).for("share");
  return !!s && (!s.active || !!s.archived);
}
export class VisitExtras {
  constructor(
    private db: BillingDb,
    private billing = new BillingService(db),
    private clock = () => new Date(),
  ) {}
  info(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const { v, me, contract } = await context(tx, id, staff,"share"), rows = await rowsFor(tx, id);
      const assets = await tx.select({ id: erpSiteAssets.id, name: erpSiteAssets.name }).from(erpSiteAssets)
        .where(
          and(
            eq(erpSiteAssets.siteId, v.siteId),
            isNull(erpSiteAssets.archivedAt),
            ne(erpSiteAssets.state, "retired"),
          ),
        ).orderBy(asc(erpSiteAssets.name));
      const ids = Array.from(new Set(rows.flatMap((r) => r.billId ? [r.billId] : [])));
      const linked = ids.length
        ? await tx.select({ id: bills.id, no: bills.billNo, state: bills.status }).from(bills).where(
          inArray(bills.id, ids),
        )
        : [];
      const [client] = await tx.select({ name: erpClients.name }).from(erpClients).where(
        eq(erpClients.id, v.clientId),
      );
      const [site] = await tx.select({ name: erpSites.name }).from(erpSites).where(eq(erpSites.id, v.siteId));
      const proxy = me.role === "owner" && me.id !== v.assignedTo && await inactiveAssignee(tx, v.assignedTo);
      return {
        siteName: site.name,
        proxy,
        clientName: client.name,
        rows,
        linked,
        assets,
        version: versionOf(rows),
        total: totalOf(effectiveRows(rows)),
        actualOn: v.actualOn,
        monthly: contract?.serviceKind === "monthly",
        clientId: v.clientId,
        canConfirm: v.state === "done" && (me.id === v.assignedTo || proxy),
        owner: me.role === "owner",
        canEdit: ["scheduled", "postponed", "done"].includes(v.state),
      };
    });
  }
  async change(id: string, staff: string, raw: unknown) {
    const cmd = changeExtra.parse(raw);
    await this.db.transaction(async (tx) => {
      const { v, me, contract } = await context(tx, id, staff);
      const confirming = cmd.action === "confirm" || cmd.action === "owner";
      const src = confirming && v.actualOn && contract ? await billSource(tx, contract, v.actualOn) : undefined;
      const correcting = cmd.action === "add" && cmd.correctsId;
      if (correcting && me.role !== "owner") throw denied();
      const [original] = correcting ? await tx.select({ billId: x.billId }).from(x)
        .where(and(eq(x.visitId, id), eq(x.id, correcting))) : [];
      const targetId = src?.billId ?? original?.billId;
      const target = targetId ? await lockBill(tx, targetId) : undefined;
      const rows = await rowsFor(tx, id).for("update"),
        pending = editable(rows),
        version = versionOf(rows),
        active = rows.filter((r) => !r.archivedAt);
      if (cmd.action === "add") {
        const prior = rows.find((r) => r.creationKey === cmd.key);
        if (prior) {
          if (prior.inputHash !== sha256(JSON.stringify(cmd)) || prior.createdBy !== staff) throw conflict();
          return;
        }
      }
      if (cmd.version !== version) throw conflict("추가 작업 판이 바뀌었습니다. 새로 확인해 주세요.");
      if (!["scheduled", "postponed", "done"].includes(v.state)) {
        throw conflict("이 방문의 추가 작업을 변경할 수 없습니다.");
      }
      if (cmd.action === "confirm" || cmd.action === "owner") {
        if (!v.actualOn || v.state !== "done") throw conflict("방문을 완료한 뒤 확인해 주세요.");
        const proxy = cmd.action === "confirm" && v.assignedTo !== staff;
        if (proxy && (me.role !== "owner" || !await inactiveAssignee(tx, v.assignedTo)) ||
            cmd.action === "owner" && me.role !== "owner") throw denied();
        if (proxy && !cmd.reason) throw conflict("담당 확인을 대행하는 사유를 적어 주세요.");
        if (!pending.length) {
          if (active.some((r) => r.billId)) return;
          throw conflict("확인할 추가 작업이 없습니다.");
        }
        const ids = pending.map((r) => r.id), total = totalOf(effectiveRows(active));
        if (cmd.action === "confirm" && !pending.every((r) => r.confirmedBy === staff && r.confirmedLabel)) {
          for (const r of pending) {
            const line = extraLine(r, v.actualOn);
            const issue = extraLabelIssue(line);
            if (issue) throw new ErpStoreError(400, issue);
            await tx.update(x).set({
              confirmedBy: staff, confirmedAt: stamp(), confirmedLabel: line.name,
              proxyReason: proxy ? cmd.reason : null, targetMonth: targetMonth(v.actualOn),
            }).where(eq(x.id, r.id));
          }
          await history(tx, id, staff, "update", "담당 확인 · " + version + "판");
        }
        if (cmd.action === "owner") {
          if (total < extraApprovalLimit || !fullyConfirmed(pending, 0, v)) {
            throw conflict("방문 담당자의 전체 판 확인이 필요합니다.");
          }
          if (!pending.every((r) => r.ownerBy === staff)) {
            await tx.update(x).set({ ownerBy: staff, ownerAt: stamp(), ownerReason: cmd.reason }).where(
              inArray(x.id, ids),
            );
            await history(tx, id, staff, "update", "대표 금액 확인 · " + version + "판");
          }
        }
        await tryAllocation(tx, id, (unit) => autoVisit(unit, this.billing, v, contract, src, staff, seoulDay(this.clock()), target));
        return;
      }
      const row = cmd.action !== "add" ? pending.find((r) => r.id === cmd.id) : undefined;
      if (cmd.action !== "add" && !row) throw conflict("배부되거나 철회한 줄은 변경할 수 없습니다.");
      if (cmd.action !== "withdraw") {
        totalOf([...effectiveRows(active).filter((r) => r.id !== row?.id && r.id !== correcting), cmd.fields]);
        const issue = extraLabelIssue(extraLine(cmd.fields, v.actualOn ?? v.dueOn ?? seoulDay(this.clock())));
        if (issue) throw new ErpStoreError(400, issue);
        if (cmd.fields.assetId) {
          const [asset] = await tx.select().from(erpSiteAssets).where(
            and(eq(erpSiteAssets.id, cmd.fields.assetId), eq(erpSiteAssets.siteId, v.siteId)),
          ).for("share");
          if (!asset || asset.archivedAt || asset.state === "retired") {
            throw conflict("사용 중인 현장 대상을 선택해 주세요.");
          }
        }
      }
      if (cmd.action === "add" && cmd.correctsId) {
        if (me.role !== "owner") throw denied();
        const original = active.find((r) => r.id === cmd.correctsId);
        if (!original?.billId || !cmd.reason || active.some((r) => r.correctsId === original.id)) {
          throw conflict("원 청구 줄과 정정 사유를 확인해 주세요.");
        }
        if (target?.bill.id !== original.billId || target.bill.status !== "cancelled") {
          throw conflict("취소한 원 청구를 먼저 확인해 주세요.");
        }
      }
      const reset = {
        batchVersion: version + 1,
        confirmedBy: null,
        confirmedLabel: null,
        proxyReason: null,
        confirmedAt: null,
        ownerBy: null,
        ownerAt: null,
        ownerReason: null,
        targetMonth: null,
        holdReason: null,
      };
      if (pending.length) await tx.update(x).set(reset).where(inArray(x.id, pending.map((r) => r.id)));
      if (cmd.action === "withdraw") await tx.update(x).set({ archivedAt: stamp() }).where(eq(x.id, cmd.id));
      else if (cmd.action === "edit") await tx.update(x).set(cmd.fields).where(eq(x.id, cmd.id));
      else {await tx.insert(x).values({
          ...cmd.fields,
          ...reset,
          id: cmd.key,
          visitId: id,
          correctsId: cmd.correctsId,
          correctionReason: cmd.correctsId ? cmd.reason : null,
          creationKey: cmd.key,
          inputHash: sha256(JSON.stringify(cmd)),
          createdBy: staff,
        });}
      await history(
        tx,
        id,
        staff,
        cmd.action === "add" ? "create" : "update",
        "추가 작업 " + ({ add: "등록", edit: "수정", withdraw: "철회" }[cmd.action]) + " · " + (version + 1) +
          "판",
      );
    });
    return this.info(id, staff);
  }
  async queue(staff: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staff, true);
      const rows = await tx.select({
        visitId: visits.id,
        site: erpSites.name,
        actualOn: visits.actualOn,
        row: x,
      }).from(x).innerJoin(visits, eq(visits.id, x.visitId)).innerJoin(
        erpSites,
        eq(erpSites.id, visits.siteId),
      )
        .where(
          and(eq(visits.state, "done"), isNull(x.archivedAt), isNull(x.billId), isNull(visits.archivedAt)),
        ).orderBy(asc(x.targetMonth), asc(x.visitId), asc(x.id));
      const ids = Array.from(new Set(rows.map((r) => r.visitId)));
      const active = ids.length
        ? await tx.select().from(x).where(and(inArray(x.visitId, ids), isNull(x.archivedAt)))
        : [];
      const totals = new Map<string, number>();
      for (const r of effectiveRows(active)) totals.set(r.visitId, (totals.get(r.visitId) ?? 0) + extraAmounts(r).total);
      return rows.map(({ row: r, ...v }) => ({
        ...v,
        id: r.id,
        item: r.item,
        taxType: r.taxType,
        total: extraAmounts(r).total,
        month: r.targetMonth,
        group: !r.confirmedAt ? "담당 확인 대기" : (r.holdReason || ((totals.get(r.visitId) ?? 0) >= extraApprovalLimit && !r.ownerAt)) ? "예외" : "공급월 대기",
        reason: !r.confirmedAt ? "담당 확인 대기" : r.holdReason ??
          ((totals.get(r.visitId) ?? 0) >= extraApprovalLimit && !r.ownerAt
            ? "대표 금액 확인 필요"
            : "공급월 대기"),
      }));
    });
  }
  preview(id: string, staff: string, day: string) {
    return this.db.transaction(async (tx) => {
      const { v, me } = await context(tx, id, staff,"share");
      if (me.role !== "owner") throw denied();
      return candidates(tx, v, monthOf(day));
    });
  }
  async settle(id: string, staff: string, raw: unknown) {
    const cmd = settleExtra.parse(raw), digest = sha256(JSON.stringify(cmd));
    if (new Set(cmd.ids).size !== cmd.ids.length) throw conflict("다른 추가 작업 줄을 선택해 주세요.");
    return this.db.transaction(async (tx) => {
      const { v, contract, me } = await context(tx, id, staff);
      if (me.role !== "owner") throw denied();
      if (v.state !== "done" || !v.actualOn || v.clientId !== cmd.clientId) {
        throw conflict("완료된 방문과 거래처를 확인해 주세요.");
      }
      await tx.select({ id: erpClients.id }).from(erpClients).where(eq(erpClients.id, v.clientId)).for(
        "update",
      );
      const ctx = cmd.billId ? await lockBill(tx, cmd.billId) : undefined;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"visit-extra/" + cmd.key}))`);
      const prior = await tx.select({ hash: x.resolutionHash, by: x.resolutionBy }).from(x).where(
        eq(x.resolutionKey, cmd.key),
      );
      if (prior.some((r) => r.hash !== digest || r.by !== staff)) {
        throw conflict("같은 요청 키에 다른 배부 내용이 있습니다.");
      }
      const all = await rowsFor(tx, id).for("update"), rows = all.filter((r) => cmd.ids.includes(r.id));
      if (rows.length !== cmd.ids.length) throw missing();
      if (
        rows.every((r) =>
          r.resolutionKey === cmd.key && r.resolutionHash === digest && r.resolutionBy === staff && r.billId
        )
      ) return { billId: rows[0].billId! };
      if (
        rows.some((r) => r.billId || r.archivedAt || r.taxType !== cmd.taxType) ||
        cmd.version !== versionOf(all)
      ) throw conflict("선택한 줄의 배부·세율·판을 다시 확인해 주세요.");
      const batch = editable(all);
      if (!fullyConfirmed(batch, totalOf(effectiveRows(all)), v)) {
        throw conflict("담당·대표의 전체 판 확인이 필요합니다.");
      }
      const month = monthOf(cmd.supplyDate),
        monthly = contract?.serviceKind === "monthly",
        today = seoulDay(this.clock());
      const regularMonth = monthly && month === targetMonth(v.actualOn);
      if (
        (monthly && !regularMonth && !cmd.verifiedSupplyDate) ||
        (regularMonth ? month > monthOf(today) : cmd.supplyDate > today)
      ) {
        throw conflict("공급일과 목표 공급월의 증빙을 확인해 주세요.");
      }
      const choices = await candidates(tx, v, month);
      if (
        choices.map((c) => [c.id, c.version, c.status].join("/")).sort().join() !==
          cmd.candidates.map((c) => [c.id, c.version, c.status].join("/")).sort().join()
      ) throw conflict("기존 청구 목록이 변경되었습니다. 새로 대조해 주세요.");
      const lines = rows.map((r) => extraLine(r, v.actualOn!));
      if (cmd.mode === "create") {
        if (ctx || cmd.lineNo || cmd.billVersion !== undefined) throw conflict();
        const { id: billId } = await this.billing.createDraftIn(
          tx,
          staff,
          createBillInput.parse({
            requestKey: randomUUID(),
            title: "방문 추가 작업 · " + v.actualOn,
            clientId: v.clientId,
            siteId: v.siteId,
            taxType: cmd.taxType,
            supplyMonth: month,
            writtenOn: cmd.supplyDate,
            industry: cmd.industry ?? "식물·화분 납품",
            lineItems: lines,
          }),
        );
        for (let i = 0; i < rows.length; i++) {
          await assignLine(tx, rows[i], billId, 1, i + 1, lines[i], { input: cmd, staff });
        }
        await history(tx, id, staff, "update", "보충 청구 초안 배부 · " + rows.length + "줄");
        return { billId };
      }
      if (!ctx) throw conflict("연결할 청구를 선택해 주세요.");
      const b = ctx.bill;
      validParties(b.clientId, b.siteId, ctx);
      const choice = choices.find((c) => c.id === b.id);
      if (
        !choice || choice.contractId && choice.contractId !== v.contractId || b.siteId !== v.siteId ||
        b.taxType !== cmd.taxType || b.writtenOn !== cmd.supplyDate || b.contentVersion !== cmd.billVersion
      ) {
        throw conflict("거래처·현장·계약·공급일·세율·청구 판을 다시 확인해 주세요.");
      }
      const linked = await tx.select({ contractId: visits.contractId }).from(x).innerJoin(
        visits,
        eq(visits.id, x.visitId),
      ).where(eq(x.billId, b.id));
      if (linked.some((r) => r.contractId !== v.contractId)) {
        throw conflict("다른 계약의 배부 줄이 있는 청구입니다.");
      }
      if (cmd.mode === "append") {
        if (
          cmd.lineNo || b.status !== "draft" || !billLines(b).length || (await activeBill(tx, b.id)).length
        ) throw conflict("입금 배분 없는 편집 가능한 초안을 선택해 주세요.");
        await append(tx, this.billing, ctx, v, rows, staff, cmd);
      } else {
        if (
          rows.length !== 1 || !cmd.lineNo || !["draft", "requested", "approved", "issued"].includes(b.status)
        ) throw conflict("대조할 기존 증빙의 한 줄을 선택해 주세요.");
        const line = billLines(b)[cmd.lineNo - 1];
        if (!line || line.supplyAmount !== lines[0].supplyAmount) {
          throw conflict("기존 줄의 공급가가 다릅니다.");
        }
        const [used] = await tx.select({ id: x.id }).from(x).where(
          and(eq(x.billId, b.id), eq(x.lineNo, cmd.lineNo)),
        );
        if (used) throw conflict("이미 배부된 청구 줄입니다.");
        if (mismatchedExtraLine(line.name, rows[0].item, lines[0].name, !!choice.contractId) && !cmd.verifiedMismatch) {
          throw conflict("계약 청구의 원 품목이거나 이름이 다릅니다. 대표가 차이와 연결 사유를 확인해 주세요.");
        }
        await assignLine(tx, rows[0], b.id, b.contentVersion, cmd.lineNo, line, { input: cmd, staff });
        await history(
          tx,
          id,
          staff,
          "update",
          "기존 증빙 품목 대조 · " + b.billNo + " · " + cmd.lineNo + "번째 줄",
        );
      }
      return { billId: b.id };
    });
  }
  async logExport(staff: string, count: number, visitId?: string) {
    await this.db.insert(erpActivity).values({
      entity: "visit_extra",
      entityId: visitId,
      staffId: staff,
      action: "read",
      note: (visitId ? "방문 추가 작업" : "대표 대조함") + " CSV · " + count + "줄",
    });
  }
  sources(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const me = await actor(tx, staff);
      return tx.select({ id: x.id, visitId: x.visitId, lineNo: x.lineNo, actualOn: visits.actualOn }).from(x)
        .innerJoin(visits, eq(visits.id, x.visitId))
        .where(
          and(
            eq(x.billId, id),
            isNull(visits.archivedAt),
            me.role === "owner" ? undefined : eq(visits.assignedTo, me.id),
          ),
        ).orderBy(asc(x.lineNo));
    });
  }
}
