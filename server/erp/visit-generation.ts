import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import {
  erpActivity,
  erpClosedDays as closed,
  erpSites as sites,
  erpStaff as staff,
  erpTasks,
  erpVisitOccurrenceLinks as link,
  erpVisitReasonHistory,
  erpVisitProgress as progress,
  erpVisitRules as rules,
  erpVisits as visits,
  signContracts as contracts,
  subscriptionTerms as terms,
} from "../../shared/erp-schema";
import { occurrences, type RuleInput, ruleSuggestion } from "../../shared/erp-visit-rules";
import { plusDays } from "../../shared/erp-subscriptions";
import { loadSignedContract } from "./subscriptions";
import { actor, approvalOwner, type BillingDb, type BillingTx as Tx, lockParties } from "./billing-records";
import { conflict, denied, missing, seoulDay } from "./billing-domain";
import { holidayNotice, holidays, holidaySource } from "./visit-calendar";
import { lockEmployees, overlaps, queueReminder, refreshOverlapDay } from "./visits";
import { withErpJobLock } from "./job-lock";
import { intakeError } from "./intake-log";
type Rule = typeof rules.$inferSelect;
type Visit = typeof visits.$inferSelect;
type Member = { id: string; role: "owner" | "member" };
const earliest = (...dates: string[]) => dates.sort()[0];
const latest = (...dates: string[]) => dates.sort().at(-1)!;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const open = (v: Visit) => v.state === "scheduled" || v.state === "postponed";
const clockTime = (v: string | null) => v?.slice(0, 5) ?? null;
const duplicateReason = "기존 방문과 새 회차 대조";
const replacementReason = "방문 규칙 변경";
const budgetReached = new Error("방문 보충 시간 종료");
function checkBudget(deadline: number) {
  if (Date.now() >= deadline) throw budgetReached;
}
const beforeReplacement = "교체 계약 규칙 재확정 필요";

async function context(tx: Tx, id: string, lock: boolean) {
  const [term] = await tx.select().from(terms).where(eq(terms.contractId, id));
  if (lock) {
    await tx.select({ id: contracts.id }).from(contracts).where(
      inArray(contracts.id, [id, ...(term?.previousId ? [term.previousId] : [])]),
    ).orderBy(asc(contracts.id)).for("update");
  }
  const ctx = await loadSignedContract(tx, id, false);
  if (!ctx.period || ctx.contract.serviceKind !== "monthly") {
    throw conflict("활성화한 서명 정기계약이 필요합니다.");
  }
  const p = ctx.period;
  if (term?.previousId !== p.previousId) throw conflict("교체 계약이 바뀌었습니다. 다시 확인해 주세요.");
  if (p.previousId) {
    const predecessor = await loadSignedContract(tx, p.previousId, false);
    if (
      predecessor.period?.stopOn !== p.startOn || predecessor.contract.siteId !== ctx.contract.siteId ||
      predecessor.contract.clientId !== ctx.contract.clientId
    ) throw conflict("교체 계약의 현장과 효력일을 확인해 주세요.");
  }
  const linked = await tx.select().from(link).where(eq(link.contractId, id));
  const history = (await tx.select().from(rules).where(eq(rules.contractId, id))).sort((a, b) =>
    a.rev - b.rev
  );
  const [site] = ctx.contract.siteId
    ? await tx.select({ id: sites.id, name: sites.name, cycle: sites.visitCycle, archived: sites.archivedAt })
      .from(sites).where(eq(sites.id, ctx.contract.siteId))
    : [];
  const [run] = await tx.select().from(progress).where(eq(progress.contractId, id));
  const end = earliest(plusDays(p.currentEndOn, 1), p.stopOn ?? "9999-12-31");
  return { ...ctx, p, site, history, run, end, linked };
}
type Context = Awaited<ReturnType<typeof context>>;
function checkAccess(ctx: Context, me: Member) {
  if (me.role !== "owner" && ctx.contract.assignedTo !== me.id) throw denied();
}
async function activeSite(tx: Tx, ctx: Context) {
  const locked = await lockParties(tx, [ctx.contract.clientId], [ctx.contract.siteId]);
  return !!locked.clients[0] && !locked.clients[0].archivedAt && !!locked.sites[0] &&
    !locked.sites[0].archivedAt;
}
function validRules(ctx: Context) {
  return ctx.history.filter((r) => r.previousContractId === ctx.p.previousId);
}
function candidates(ctx: Context, rs: Rule[], from: string, to: string) {
  return rs.flatMap((r) =>
    occurrences(
      r,
      latest(from, r.validFrom, ctx.p.startOn, ctx.signedOn, ctx.run?.introducedOn ?? from),
      earliest(to, r.validUntil ?? to, ctx.end),
    ).map((v) => ({ ...v, rule: r }))
  ).sort((a, b) => a.day.localeCompare(b.day));
}
async function linkedVisits(tx: Tx, ctx: Context) {
  return ctx.linked.length
    ? tx.select().from(visits).where(inArray(visits.id, ctx.linked.map((l) => l.visitId)))
    : [];
}
function appointments(tx: Tx, id: string) {
  return tx.select().from(visits).where(and(eq(visits.contractId, id), isNull(visits.archivedAt))).orderBy(
    asc(visits.id),
  );
}
async function activity(
  tx: Tx,
  id: string,
  by: string | null,
  note: string,
  changes?: Record<string, [unknown, unknown]>,
) {
  await tx.insert(erpActivity).values({
    entity: "visit_rule",
    entityId: id,
    staffId: by,
    changes,
    action: "update",
    note,
  });
}
async function task(
  tx: Tx,
  ctx: { contract: Context["contract"]; site?: { id: string } },
  key: string,
  body: string,
  assignee: string,
  today: string,
) {
  const eventKey = "visit-rule/" + ctx.contract.id + "/" + key;
  const [exists] = await tx.select().from(erpTasks).where(eq(erpTasks.eventKey, eventKey)).for("update");
  const targetId = ctx.site?.id ?? ctx.contract.clientId;
  if (exists?.completedAt && (key.startsWith("review/") || key.startsWith("gap/")) &&
      exists.body === body && exists.entityId === targetId) return;
  if (exists && (exists.completedAt || exists.assignedTo !== assignee || exists.body !== body || exists.entityId !== targetId)) {
    await tx.update(erpTasks).set({
      completedAt: null,
      completedBy: null,
      entity:ctx.site?"site":"client",entityId:targetId,
      assignedTo: assignee,
      body,
      dueOn: today,
      version: sql`version+1`,
    }).where(eq(erpTasks.id, exists.id));
  }
  if (!exists) {
    await tx.insert(erpTasks).values({
      entity: ctx.site ? "site" : "client",
      entityId: ctx.site?.id ?? ctx.contract.clientId,
      body,
      assignedTo: assignee,
      dueOn: today,
      eventKey,
      createdBy: assignee,
      creationKey: randomUUID(),
      inputHash: digest(eventKey),
    }).onConflictDoNothing();
  }
}
async function track(tx: Tx, ctx: Context, today: string, patch: Partial<typeof progress.$inferInsert>) {
  if (ctx.run) await tx.update(progress).set(patch).where(eq(progress.contractId, ctx.contract.id));
  else await tx.insert(progress).values({ contractId: ctx.contract.id, introducedOn: today, ...patch });
}
function active(person: typeof staff.$inferSelect | undefined, now: Date) {
  return !!person?.active && !person.archivedAt &&
    (!person.lockedUntil || Date.parse(person.lockedUntil) <= now.getTime());
}
type Candidate = ReturnType<typeof candidates>[number];
function movedOntoSlot(visit: Visit, candidate: Candidate) {
  return !!visit.ruleId && visit.manualOverride && visit.state === "postponed" &&
    visit.dueOn === candidate.day &&
    visit.nominalOn !== visit.dueOn && visit.occurrenceKey !== candidate.key;
}
type Decision = {
  action: "cancel" | "review" | "move" | "create" | "restore";
  reason: string;
  row?: Visit;
  candidate?: Candidate;
};
function changes(
  ctx: Context,
  rs: Rule[],
  rows: Visit[],
  previous: Visit[],
  from: string,
  to: string,
  ruleChange: boolean,
) {
  const result: Decision[] = [],
    proposed = candidates(ctx, rs, from, to),
    byKey = new Map(proposed.map((c) => [c.key, c]));
  // 교체 직후 보충 단계가 중단됐어도 선행 계약의 미착수 회차부터 닫는다.
  const obsolete = new Set(
    previous.filter((v) =>
      open(v) && v.ruleId && !v.manualOverride && v.dueOn &&
      v.dueOn >= ctx.p.startOn
    ).map((v) => v.id),
  );
  for (const row of previous) {
    if (obsolete.has(row.id)) {
      result.push({ action: "cancel", row, reason: "계약 해지 · " + ctx.p.startOn });
    }
  }
  for (const v of rows) {
    if (!open(v)) continue;
    const manual = !v.ruleId || v.manualOverride;
    const boundary = v.dueOn === null
      ? (ctx.p.stopOn ? ctx.end < to : from >= ctx.end)
      : v.dueOn >= ctx.end || (manual && !!v.nominalOn && v.nominalOn >= ctx.end);
    if (boundary) {
      result.push({
        action: manual ? "review" : "cancel",
        row: v,
        reason: "계약 " + (ctx.p.stopOn ? "해지" : "만료") + " · " + ctx.end,
      });
      continue;
    }
    const ruleDay = manual ? v.nominalOn : v.dueOn;
    if (!v.ruleId || !ruleDay || ruleDay < from || ruleDay >= to) continue;
    const stale = !!ctx.p.previousId && !rs.length;
    const c = byKey.get(v.occurrenceKey!);
    if ((ruleChange && !c) || stale) {
      result.push({
        action: v.manualOverride ? "review" : "cancel",
        row: v,
        reason: stale ? beforeReplacement : replacementReason,
      });
      continue;
    }
    if (
      ruleChange && c &&
      (v.dueOn !== c.day || v.assignedTo !== c.rule.assignedTo ||
        clockTime(v.startsAt) !== clockTime(c.rule.startsAt) ||
        clockTime(v.endsAt) !== clockTime(c.rule.endsAt))
    ) {
      result.push({
        action: v.manualOverride ? "review" : "move",
        row: v,
        candidate: c,
        reason: replacementReason,
      });
    }
  }
  for (const c of proposed) {
    if (ctx.linked.some((l) => l.occurrenceKey === c.key)) continue;
    const old = rows.find((v) => v.occurrenceKey === c.key);
    if (old) {
      if (
        ruleChange && !old.manualOverride && old.state === "cancelled" &&
        [replacementReason, beforeReplacement].includes(old.reason ?? "")
      ) {
        result.push({ action: "restore", row: old, candidate: c, reason: "취소 회차 복구" });
      }
      continue;
    }
    const sameDay = (v: Visit) => v.dueOn === c.day || v.nominalOn === c.day;
    const duplicate = previous.filter((v) =>
      !obsolete.has(v.id) && (open(v) || v.state === "done" || v.manualOverride) && sameDay(v)
    ).concat(
      rows.filter((v) => (!v.ruleId || v.manualOverride || v.state === "done") && sameDay(v)),
    );
    if (duplicate.length) {
      for (const row of duplicate) {
        result.push({ action: "review", row, candidate: c, reason: duplicateReason });
      }
      continue;
    }
    result.push({ action: "create", candidate: c, reason: "계약 정기 방문" });
  }
  return result;
}
function separateToken(c: Candidate, decisions: Decision[]) {
  const blockers = decisions.filter((d) => d.action === "review" && d.candidate?.key === c.key)
    .map((d) => [d.row!.id, d.row!.version]);
  return digest([c.rule.id, c.day, c.key, blockers]);
}
function currentNext(rows: Visit[], today: string, end: string, rs: Rule[], viewer?: Member) {
  const v = rows.filter((v) =>
    open(v) && v.dueOn && v.dueOn >= today && v.dueOn < end &&
    (!viewer || viewer.role === "owner" || v.assignedTo === viewer.id)
  ).sort((a, b) =>
    a.dueOn!.localeCompare(b.dueOn!) || (a.startsAt ?? "24").localeCompare(b.startsAt ?? "24")
  )[0];
  if (v) return { id: v.id, day: v.dueOn!, message: "다음 방문" };
  const stopped = (message: string) => ({ id: null, day: null, message });
  if (today >= end) return stopped("계약 종료");
  if (!rs.length) return stopped("방문 규칙 미확정");
  const remaining = rs.filter((r) => r.validFrom < end && (!r.validUntil || r.validUntil > today));
  if (!remaining.some((r) => r.cadence !== "manual")) return stopped("비정기 방문");
  return { id: null, day: plusDays(today, 1), message: "다음 계산일" };
}
export class VisitGeneration {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  calendar(from: string, to: string) {
    return holidays(from, to, this.db, seoulDay(this.clock()));
  }
  closedDays() {
    return this.db.select({ day: closed.closedOn, name: closed.name }).from(closed).where(
      isNull(closed.archivedAt),
    ).orderBy(asc(closed.closedOn));
  }
  changeClosed(staffId: string, day: string, name: string | null) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"visit-closed/" + day}))`);
      const [old] = await tx.select().from(closed).where(eq(closed.closedOn, day)).for("update");
      if (old) {
        await tx.update(closed).set({
          name: name ?? old.name,
          archivedAt: name ? null : this.clock().toISOString(),
          recordedBy: staffId,
        }).where(eq(closed.closedOn, day));
      } else if (name) await tx.insert(closed).values({ closedOn: day, name, recordedBy: staffId });
      else throw missing();
      await tx.insert(erpActivity).values({
        entity: "closed_day",
        action: old ? "update" : "create",
        staffId,
        note: day + " · " + (name ?? "휴무 해제"),
      });
      return { day };
    });
  }
  info(id: string, me: Member) {
    return this.db.transaction(async (tx) => {
      const ctx = await context(tx, id, false);
      checkAccess(ctx, me);
      const people = await tx.select({ id: staff.id, name: staff.name }).from(staff).where(
        and(eq(staff.active, true), isNull(staff.archivedAt)),
      );
      const rs = validRules(ctx), rows = await appointments(tx, id), today = seoulDay(this.clock());
      const previous = me.role === "owner" && ctx.p.previousId
        ? await appointments(tx, ctx.p.previousId)
        : [];
      const decisions = me.role === "owner"
        ? changes(ctx, rs, rows, previous, today, plusDays(today, 42), false)
        : [];
      const links = decisions.filter((d) => d.action === "review" && d.candidate && d.row)
        .map((d) => ({
          key: d.candidate!.key,
          day: d.candidate!.day,
          id: d.row!.id,
          state: d.row!.state,
          separate: movedOntoSlot(d.row!, d.candidate!) ? separateToken(d.candidate!, decisions) : null,
          version: d.row!.version,
        }));
      return {
        source: ctx.p.visitCycle,
        site: ctx.site?.name ?? null,
        siteCycle: ctx.site?.cycle ?? null,
        startOn: ctx.p.startOn,
        signedOn: ctx.signedOn,
        endOn: ctx.p.currentEndOn,
        stopOn: ctx.p.stopOn,
        manager: ctx.contract.assignedTo,
        people: people.filter((p) => me.role === "owner" || p.id === me.id || p.id === rs.at(-1)?.assignedTo),
        rule: rs.at(-1) ?? null,
        history: ctx.history.map((r) => ({ rev: r.rev, from: r.validFrom, until: r.validUntil })),
        suggestion: ruleSuggestion(ctx.p.visitCycle, ctx.site?.cycle ?? null),
        links,
        next: currentNext(rows.concat(await linkedVisits(tx, ctx)), today, ctx.end, rs, me),
        today,
        reviews: rows.filter((v) =>
          v.reviewReason && open(v) && (me.role === "owner" || v.assignedTo === me.id)
        ).map((v) => ({ id: v.id, day: v.dueOn, reason: v.reviewReason, version: v.version })),
      };
    });
  }
  private async lockRuleStaff(tx: Tx, ids: string[]) {
    const owners = await tx.select({id: staff.id}).from(staff).where(eq(staff.role, "owner"));
    await lockEmployees(tx, [...ids, ...owners.map(row => row.id)]);
  }
  private async plan(tx: Tx, ctx: Context, input: RuleInput, staffId: string) {
    const today = seoulDay(this.clock());
    const old = ctx.history.at(-1);
    if (
      input.validFrom < latest(today, ctx.p.startOn, ctx.signedOn, old?.validFrom ?? today) ||
      input.validFrom >= ctx.end
    ) throw conflict("현재 계약 기간 안의 적용 시작일을 확인해 주세요.");
    const rows = await appointments(tx, ctx.contract.id),
      prev = ctx.p.previousId ? await appointments(tx, ctx.p.previousId) : [];
    await this.lockRuleStaff(tx, [
      staffId,
      input.assignedTo,
      ctx.contract.assignedTo,
      ...ctx.history.map((r) => r.assignedTo),
      ...rows.filter(open).map((v) => v.assignedTo),
      ...prev.filter(open).map((v) => v.assignedTo),
    ]);
    if (!await activeSite(tx, ctx)) throw conflict("사용 중인 현장을 먼저 확인해 주세요.");
    const me = await actor(tx, staffId);
    checkAccess(ctx, me);
    const [manager] = await tx.select().from(staff).where(eq(staff.id, ctx.contract.assignedTo));
    if (me.role === "owner" && !active(manager, this.clock())) throw conflict("계약 담당을 바꿔 주세요.");
    await actor(tx, input.assignedTo);
    await actor(tx, ctx.contract.assignedTo);
    const prior = validRules(ctx).at(-1);
    if (me.role !== "owner" && input.assignedTo !== (prior?.assignedTo ?? ctx.contract.assignedTo)) {
      throw denied();
    }
    const proposed: Rule = {
      ...input,
      id: "preview",
      contractId: ctx.contract.id,
      rev: (old?.rev ?? 0) + 1,
      validUntil: null,
      confirmedAt: this.clock().toISOString(),
      confirmedBy: me.id,
      sourceText: ctx.p.visitCycle,
      previousContractId: ctx.p.previousId,
    };

    const rs = [
      ...validRules(ctx).map((r) => r.id === old?.id ? { ...r, validUntil: input.validFrom } : r),
      proposed,
    ];
    const to = plusDays(today, 42), decisions = changes(ctx, rs, rows, prev, input.validFrom, to, true);
    const first = candidates(ctx, [proposed], input.validFrom, plusDays(input.validFrom, 125)).slice(0, 3);
    const end = plusDays(first.at(-1)?.day ?? input.validFrom, 1);
    const calendar = await holidays(input.validFrom, end, tx, today);
    const existing = await tx.select().from(visits).where(
      and(
        eq(visits.assignedTo, input.assignedTo),
        gte(visits.dueOn, input.validFrom),
        lt(visits.dueOn, end),
        isNull(visits.archivedAt),
      ),
    );
    const preview = first.map((c) => ({
      day: c.day,
      key: c.key,
      ...holidayNotice(c.day, calendar, today),
      overlap: existing.some((v) =>
        open(v) && !(v.contractId === ctx.contract.id && v.occurrenceKey === c.key) &&
        overlaps(v, { ...input, dueOn: c.day })
      ),
    }));
    const affected = decisions.map((d) => ({
      id: d.row?.id ?? null,
      version: d.row?.version ?? null,
      action: d.action,
      day: d.candidate?.day ?? d.row?.dueOn ?? null,
      oldDay: d.row?.dueOn ?? null,
      oldAssignee: d.row?.assignedTo ?? null,
      assignee: d.candidate?.rule.assignedTo ?? d.row?.assignedTo ?? null,
      key: d.candidate?.key ?? d.row?.occurrenceKey ?? null,
      reason: d.reason,
    }));
    const otherEmployee = (a: typeof affected[number]) =>
      [a.oldAssignee, a.assignee].some((person) => person !== null && person !== me.id);
    const other = affected.filter(otherEmployee);
    const otherCount = new Set(other.map((a) => a.id ?? a.key)).size;
    const ownerRequired = otherCount > 0 || decisions.some((d) => d.action === "cancel") ||
      (!!prior && prior.cadence !== input.cadence &&
        rows.some((v) => open(v) && v.ruleId && v.nominalOn && v.nominalOn >= input.validFrom)) ||
      decisions.some((d) => d.action === "restore") || (!!prior && prior.assignedTo !== input.assignedTo);
    const token = digest([
      ctx.site?.cycle,
      ctx.signedOn,
      ctx.contract.id,
      ctx.contract.assignedTo,
      ctx.p,
      old?.id,
      input,
      preview,
      affected,
    ]);
    const visible = me.role === "owner" ? affected : affected.filter((a) => !otherEmployee(a));
    return { proposed, decisions, old, me, ownerRequired, otherCount, preview, visible, token };
  }
  preview(id: string, staffId: string, rule: RuleInput) {
    return this.db.transaction(async (tx) => {
      const ctx = await context(tx, id, true);
      checkAccess(ctx, await this.member(tx, staffId));
      const p = await this.plan(tx, ctx, rule, staffId);
      return {
        preview: p.token,
        first: p.me.role === "owner" || rule.assignedTo === p.me.id ? p.preview : [],
        affected: p.visible,
        otherCount: p.otherCount,
        ownerRequired: p.ownerRequired,
      };
    });
  }
  private async member(tx: Tx, id: string) {
    const [me] = await tx.select({ id: staff.id, role: staff.role }).from(staff).where(
      and(eq(staff.id, id), eq(staff.active, true), isNull(staff.archivedAt)),
    );
    if (!me) throw denied();
    return me;
  }
  confirm(id: string, staffId: string, rule: RuleInput, token: string) {
    return this.db.transaction(async (tx) => {
      const ctx = await context(tx, id, true);
      checkAccess(ctx, await this.member(tx, staffId));
      const p = await this.plan(tx, ctx, rule, staffId);
      if (p.token !== token) throw conflict("계약·예정 방문이 변경되었습니다. 다시 미리 보세요.");
      if (p.ownerRequired && p.me.role !== "owner") throw denied();
      if (p.old && !p.old.validUntil) {
        await tx.update(rules).set({ validUntil: rule.validFrom }).where(eq(rules.id, p.old.id));
      }
      const { id: temporary, ...values } = p.proposed;
      const [saved] = await tx.insert(rules).values(values).returning();
      for (const d of p.decisions) if (d.candidate?.rule.id === temporary) d.candidate.rule = saved;
      await activity(tx, id, staffId, "방문 규칙 " + saved.rev + "판 확정 · " + holidaySource);
      const created = await this.apply(tx, ctx, p.decisions, staffId);
      const fill = await this.fill(tx, await context(tx, id, false), p.me);
      return { ...fill, created: created + fill.created };
    });
  }
  private async apply(tx: Tx, ctx: Context, decisions: Decision[], by: string | null, deadline = Infinity) {
    const now = this.clock(), today = seoulDay(now), stamp = now.toISOString();
    const days = new Map<string, { assignedTo: string; day: string; changed: Set<string> }>();
    function touch(v: Visit, generated = false) {
      if (!v.dueOn) return;
      const key = v.assignedTo + "/" + v.dueOn;
      const group = days.get(key) ?? { assignedTo: v.assignedTo, day: v.dueOn, changed: new Set<string>() };
      if (generated) group.changed.add(v.id);
      days.set(key, group);
    }
    let created = 0;
    for (const d of decisions) {
      checkBudget(deadline);
      const v = d.row, c = d.candidate;
      if (d.action === "review" && v) {
        if (!open(v) || v.contractId !== ctx.contract.id) {
          await task(
            tx,
            ctx,
            "review/" + v.id + "/" + d.reason,
            "기존 방문 대조 · " + d.reason,
            (await approvalOwner(tx)).id,
            today,
          );
          continue;
        }
        if (v.reviewReason === d.reason || v.reviewReason === "유지 확인 · " + d.reason) continue;
        await tx.update(visits).set({ reviewReason: d.reason, version: sql`version+1`, updatedAt: stamp })
          .where(eq(visits.id, v.id));
        const owner = await approvalOwner(tx);
        await task(
          tx,
          ctx,
          "review/" + v.id + "/" + d.reason,
          "방문 대조 필요 · " + d.reason,
          owner.id,
          today,
        );
        await activity(tx, v.id, by, "대조 필요 · " + d.reason);
      } else if (d.action === "cancel" && v) {
        if (v.assignmentReview) touch(v);
        await tx.update(visits).set({
          state: "cancelled",
          reason: d.reason,
          reviewReason: null,
          assignmentReview: false,
          version: sql`version+1`,
          updatedAt: stamp,
        }).where(eq(visits.id, v.id));
        await activity(
          tx,
          v.id,
          v.contractId === ctx.contract.id ? by : null,
          "자동 방문 취소 · " + d.reason,
          { state: [v.state, "cancelled"] },
        );
      } else if (c) {
        const slot = {
          assignedTo: c.rule.assignedTo,
          dueOn: c.day,
          startsAt: clockTime(c.rule.startsAt),
          endsAt: clockTime(c.rule.endsAt),
        };
        let updated: Visit | undefined;
        if (d.action === "create") {
          [updated] = await tx.insert(visits).values({
            ...slot,
            clientId: ctx.contract.clientId,
            siteId: ctx.site!.id,
            contractId: ctx.contract.id,
            ruleId: c.rule.id,
            occurrenceKey: c.key,
            nominalOn: c.day,
            purpose: "정기 관리",
            createdBy: null,
            creationKey: randomUUID(),
            inputHash: digest([ctx.contract.id, c.key]),
          }).onConflictDoNothing({ target: [visits.contractId, visits.occurrenceKey] }).returning();
        } else if (v) {
          [updated] = await tx.update(visits).set({
            ...slot,
            state: "scheduled",
            reason: null,
            reviewReason: null,
            assignmentReview: false,
            version: sql`version+1`,
            updatedAt: stamp,
          }).where(eq(visits.id, v.id)).returning();
        }
        if (updated) {
          if (d.action === "create") created++;
          if (v?.assignmentReview) touch(v);
          touch(updated, true);
          await queueReminder(tx, slot.assignedTo, c.day, now);
          const edits: Record<string, [unknown, unknown]> = {};
          if (v) {
            for (const key of ["assignedTo", "dueOn", "startsAt", "endsAt", "state"] as const) {
              if (v[key] !== updated[key]) edits[key] = [v[key], updated[key]];
            }
          }
          await activity(tx, updated.id, by, d.reason + " · " + holidaySource, v ? edits : undefined);
        }
      }
    }
    for (const day of Array.from(days.values())) {
      checkBudget(deadline);
      await refreshOverlapDay(tx, day.assignedTo, day.day, day.changed, by ?? day.assignedTo, stamp);
    }
    return created;
  }
  private async fill(tx: Tx, ctx: Context, viewer?: Member, cron = false, deadline = Infinity) {
    const now = this.clock(), today = seoulDay(now), to = plusDays(today, 42);
    const rs = validRules(ctx),
      rows = await appointments(tx, ctx.contract.id),
      prev = ctx.p.previousId ? await appointments(tx, ctx.p.previousId) : [];
    const ids = [
      ctx.contract.assignedTo,
      ...rs.map((r) => r.assignedTo),
      ...rows.filter(open).map((r) => r.assignedTo),
      ...prev.filter(open).map((r) => r.assignedTo),
    ];
    await this.lockRuleStaff(tx, ids);
    const people = await tx.select().from(staff).where(inArray(staff.id, Array.from(new Set(ids))));
    const usable = (id: string) => active(people.find((p) => p.id === id), now);
    const siteOK = await activeSite(tx, ctx);
    let decisions = changes(ctx, rs, rows, prev, today, to, false);
    let firstSkipped: string | undefined;
    const blocked = !siteOK || !usable(ctx.contract.assignedTo) ||
      rs.some((r) => r.validFrom < to && (!r.validUntil || r.validUntil > today) && !usable(r.assignedTo));
    if (blocked) {
      if (today < ctx.end) {
        const owner = await approvalOwner(tx);
        await task(tx, ctx, "assignment", "정기 방문 현장·활성 담당 확인", owner.id, today);
      }
      decisions = decisions.filter((d) => {
        if (
          !d.candidate || (siteOK && usable(ctx.contract.assignedTo) && usable(d.candidate.rule.assignedTo))
        ) return true;
        firstSkipped = earliest(firstSkipped ?? d.candidate.day, d.candidate.day);
        return false;
      });
    }
    const covered = ctx.run?.coveredUntil ?? ctx.run?.introducedOn ?? today;
    if (covered && covered < today && rs.length) {
      const keys = new Set([...rows.map((v) => v.occurrenceKey), ...ctx.linked.map((l) => l.occurrenceKey)]);
      let missingDay: string | undefined;
      // 중단 기간만 읽고 원장을 소급 생성하지 않는다.
      for (
        let start = covered;
        start < earliest(today, ctx.end) && !missingDay;
        start = plusDays(start, 42)
      ) {
        missingDay = candidates(ctx, rs, start, earliest(today, plusDays(start, 42))).find((c) =>
          !keys.has(c.key)
        )?.day;
      }
      if (missingDay) {
        await task(
          tx,
          ctx,
          "gap/" + missingDay,
          "방문 생성 누락 대조 · " + missingDay + "부터",
          usable(ctx.contract.assignedTo) ? ctx.contract.assignedTo : (await approvalOwner(tx)).id,
          today,
        );
      }
    }
    const created = await this.apply(tx, ctx, decisions, null, deadline);
    checkBudget(deadline);
    await track(tx, ctx, today, {
      coveredUntil: blocked ? earliest(covered, firstSkipped ?? covered) : latest(covered, to),
      ...(cron && { attemptedAt: now.toISOString() }),
    });
    return {
      holidaySource,
      next: currentNext(
        (await appointments(tx, ctx.contract.id)).concat(await linkedVisits(tx, ctx)),
        today,
        ctx.end,
        rs,
        viewer,
      ),
      created,
    };
  }
  generate(id: string, viewer?: Member, cron = false, deadline = Infinity) {
    return this.db.transaction(async (tx) => {
      if (cron) {
        await tx.execute(sql`SET LOCAL lock_timeout='2s'`);
        await tx.execute(sql`SET LOCAL statement_timeout='2s'`);
      }
      const ctx = await context(tx, id, true);
      return this.fill(tx, ctx, viewer, cron, deadline);
    });
  }
  retry(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      const ctx = await context(tx, id, true), me = await this.member(tx, staffId);
      checkAccess(ctx, me);
      return this.fill(tx, ctx, me);
    });
  }
  async afterStop(id: string, next?: string) {
    await this.generate(id);
    if (next) await this.generate(next);
  }
  async afterComplete(staffId: string, visitId: string) {
    const [v] = await this.db.select({ contractId: visits.contractId, assigned: visits.assignedTo }).from(
      visits,
    ).where(eq(visits.id, visitId));
    const [linked] = await this.db.select({ contractId: link.contractId }).from(link).where(
      eq(link.visitId, visitId),
    );
    const contract = linked?.contractId ?? v?.contractId;
    if (!v || !contract) return { id: null, day: null, message: "정기계약 없음" };
    const [p] = await this.db.select({ id: terms.contractId }).from(terms).where(
      eq(terms.contractId, contract),
    );
    if (!p) return { id: null, day: null, message: "활성 정기계약 없음" };
    const [me] = await this.db.select({ id: staff.id, role: staff.role }).from(staff).where(
      and(eq(staff.id, staffId), eq(staff.active, true), isNull(staff.archivedAt)),
    );
    if (!me || me.role !== "owner" && v.assigned !== me.id) throw denied();
    return (await this.generate(contract, me)).next;
  }
  linkExisting(
    id: string,
    staffId: string,
    visitId: string,
    version: number,
    key: string,
    reason: string,
    separate?: string,
  ) {
    return this.db.transaction(async (tx) => {
      const ctx = await context(tx, id, true);
      if ((await this.member(tx, staffId)).role !== "owner") throw denied();
      const today = seoulDay(this.clock()), rs = validRules(ctx);
      await this.lockRuleStaff(tx, [staffId, ctx.contract.assignedTo, ...rs.map((r) => r.assignedTo)]);
      await actor(tx, staffId, true);
      const prior = ctx.linked.find((l) => l.occurrenceKey === key);
      if (prior) {
        if (
          !separate && prior.visitId === visitId && prior.recordedBy === staffId && prior.reason === reason
        ) {
          return { id: visitId };
        }
        throw conflict("이미 다른 방문에 연결한 회차입니다.");
      }
      const [v] = await tx.select().from(visits).where(eq(visits.id, visitId)).for("update");
      if (!v || v.version !== version || v.siteId !== ctx.site?.id) {
        throw conflict("연결할 방문을 다시 확인해 주세요.");
      }
      const rows = await appointments(tx, id),
        old = ctx.p.previousId ? await appointments(tx, ctx.p.previousId) : [];
      const decisions = changes(ctx, rs, rows, old, today, plusDays(today, 42), false);
      const c = decisions.find((d) =>
        d.action === "review" && d.row?.id === visitId && d.candidate?.key === key
      )?.candidate;
      if (!c) throw conflict("대조할 회차가 변경되었습니다.");
      if (separate) {
        if (!movedOntoSlot(v, c) || separate !== separateToken(c, decisions)) {
          throw conflict("대조할 방문이 변경되었습니다.");
        }
        if (!await activeSite(tx, ctx)) throw conflict("사용 중인 현장을 먼저 확인해 주세요.");
        await actor(tx, ctx.contract.assignedTo);
        await actor(tx, c.rule.assignedTo);
        await this.apply(
          tx,
          ctx,
          [{ action: "create", candidate: c, reason: "대조 후 새 회차 생성" }],
          staffId,
        );
        for (const d of decisions.filter((d) => d.action === "review" && d.candidate?.key === key)) {
          const row = d.row!;
          const otherReview = decisions.some((o) =>
            o.action === "review" && o.row?.id === row.id &&
            o.reason === duplicateReason && o.candidate?.key !== key
          );
          if (otherReview) continue;
          if (row.contractId === id && row.reviewReason === duplicateReason) {
            await tx.update(visits).set({
              reviewReason: null,
              version: sql`version+1`,
              updatedAt: this.clock().toISOString(),
            }).where(eq(visits.id, row.id));
          }
          await this.closeReview(tx, id, row.id, duplicateReason, staffId);
        }
        const [created] = await tx.select({ id: visits.id }).from(visits)
          .where(and(eq(visits.contractId, id), eq(visits.occurrenceKey, key)));
        await tx.insert(erpVisitReasonHistory).values({visitId:created.id,version:1,kind:"separate",staffId,reason});
        await activity(tx, id, staffId, "새 회차 별도 생성");
        return { id: created.id };
      }
      const [taken] = await tx.select({ id: link.visitId }).from(link).where(eq(link.visitId, visitId));
      if (taken) throw conflict("이미 다른 회차에 연결한 방문입니다.");
      await tx.insert(link).values({
        contractId: id,
        ruleId: c.rule.id,
        occurrenceKey: key,
        nominalOn: c.day,
        siteId: v.siteId,
        visitId,
        recordedBy: staffId,
        reason,
      });
      if (v.contractId === id && v.reviewReason === duplicateReason) {
        await tx.update(visits).set({
          reviewReason: null,
          version: version + 1,
          updatedAt: this.clock().toISOString(),
        }).where(eq(visits.id, visitId));
      }
      await this.closeReview(tx, id, visitId, duplicateReason, staffId);
      await activity(tx, visitId, staffId, "기존 방문에 회차 연결");
      await activity(tx, id, staffId, "기존 방문 연결");
      return { id: visitId };
    });
  }
  private closeReview(tx: Tx, id: string, visitId: string, reason: string, staffId: string) {
    return tx.update(erpTasks).set({
      completedAt: this.clock().toISOString(),
      completedBy: staffId,
      version: sql`version+1`,
    })
      .where(
        and(
          eq(erpTasks.eventKey, "visit-rule/" + id + "/review/" + visitId + "/" + reason),
          isNull(erpTasks.completedAt),
        ),
      );
  }
  keep(id: string, visitId: string, staffId: string, version: number, reason: string) {
    return this.db.transaction(async (tx) => {
      await context(tx, id, true);
      await actor(tx, staffId, true);
      const [v] = await tx.select().from(visits).where(and(eq(visits.id, visitId), eq(visits.contractId, id)))
        .for("update");
      if (
        !v?.reviewReason || !open(v) || v.version !== version || v.reviewReason.startsWith("유지 확인 · ")
      ) throw conflict("대조할 방문이 변경되었습니다.");
      await tx.update(visits).set({
        reviewReason: "유지 확인 · " + v.reviewReason,
        manualOverride: true,
        version: version + 1,
        updatedAt: this.clock().toISOString(),
      }).where(eq(visits.id, v.id));
      await this.closeReview(tx, id, visitId, v.reviewReason, staffId);
      await tx.insert(erpVisitReasonHistory).values({visitId:v.id,version:version+1,kind:"keep",staffId,reason});
      await activity(tx, v.id, staffId, "기존 방문 유지");
      return { id: v.id };
    });
  }
  async sync(deadline = Date.now() + 18000) {
    const busy = { locked: false, processed: 0, created: 0, failed: 0, remaining: 0 };
    return withErpJobLock(this.db, "erp-visits/generate", busy, async (db) => {
      const today = seoulDay(this.clock());
      const list = await db.select({ id: terms.contractId, attempted: progress.attemptedAt }).from(terms)
        .innerJoin(contracts, eq(contracts.id, terms.contractId))
        .leftJoin(progress, eq(progress.contractId, terms.contractId)).where(isNull(contracts.archivedAt))
        .orderBy(sql`${progress.attemptedAt} ASC NULLS FIRST`, asc(terms.contractId));
      const result = { ...busy, locked: true, remaining: list.length };
      for (const { id } of list) {
        if (Date.now() >= deadline) break;
        try {
          const generated = await this.generate(id, undefined, true, deadline);
          result.created += generated.created;
          result.processed++;
        } catch (e) {
          if (e === budgetReached) break;
          if (intakeError(e).code==="42P01") throw e;
          result.failed++;
          console.warn("[ERP 방문 회차 보충]", intakeError(e));
          try {
            await db.transaction(async (tx) => {
              await tx.execute(sql`SET LOCAL lock_timeout='2s'`);
              await tx.execute(sql`SET LOCAL statement_timeout='2s'`);
              const [failedContract] = await tx.select().from(contracts).where(eq(contracts.id, id)).for(
                "update",
              );
              if (!failedContract) return;
              await task(
                tx,
                { contract: failedContract },
                "sync",
                "정기 방문 보충 실패 · 계약에서 일정 다시 계산",
                (await approvalOwner(tx)).id,
                today,
              );
              const [prior] = await tx.select().from(progress).where(eq(progress.contractId, id)).for(
                "update",
              );
              if (prior) {
                await tx.update(progress).set({ attemptedAt: this.clock().toISOString() }).where(
                  eq(progress.contractId, id),
                );
              } else {
                await tx.insert(progress).values({
                  contractId: id,
                  introducedOn: today,
                  attemptedAt: this.clock().toISOString(),
                }).onConflictDoNothing();
              }
            });
          } catch (recordError) {
            console.warn("[ERP 방문 실패 기록 지연]", intakeError(recordError));
          }
        }
        result.remaining--;
      }
      return result;
    });
  }
}
