import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  erpActivity as act,
  erpAssetReplacements as replacements,
  erpClients as clients,
  erpSiteAssets as assets,
  erpSites as sites,
  type ErpStaff,
  erpStaff as staff,
  erpTasks,
  erpVisitReminders as reminders,
  erpVisits as visits,
  signContracts as contracts,
} from "../../shared/erp-schema";
import {
  type assetFilter,
  type createVisit,
  type editVisit,
  type newAsset,
  type patchAsset,
  type replaceAsset,
  type VisitFilter,
  visitRange,
  visitToolRow,
} from "../../shared/erp-visits";
import { actor, type BillingDb, type BillingTx } from "./billing-records";
import { conflict, missing, seoulDay } from "./billing-domain";
import { ErpStoreError } from "./error";
import { plusDays } from "../../shared/erp-subscriptions";

type Me = Pick<ErpStaff, "id" | "role">;
type NewVisit = z.infer<typeof createVisit>;
type Change = z.infer<typeof editVisit>;
type Slot = { dueOn: string | null; startsAt: string | null; endsAt: string | null };
const activeStates = ["scheduled", "postponed"] as const;
const openVisit = inArray(visits.state, [...activeStates]);
const denied = () => new ErpStoreError(403, "배정된 직원 또는 대표만 이용할 수 있습니다.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const minute = (s: string | null) => s?.slice(0, 5) ?? null;
export function overlaps(a: Slot, b: Slot) {
  if (!a.dueOn || a.dueOn !== b.dueOn) return false;
  if (!a.startsAt || !a.endsAt || !b.startsAt || !b.endsAt) return true;
  return a.startsAt.slice(0, 5) < b.endsAt.slice(0, 5) && b.startsAt.slice(0, 5) < a.endsAt.slice(0, 5);
}
function checkVersion(actual: number, expected: number) {
  if (actual !== expected) throw conflict("다른 직원이 변경했습니다. 다시 열어 주세요.");
}
function scope(me: Me) {
  return me.role === "owner" ? undefined : eq(visits.assignedTo, me.id);
}
async function audit(
  tx: BillingTx,
  entity: "site_asset" | "visit",
  id: string,
  me: string,
  action: "create" | "update" | "read",
  note: string,
  changes?: Record<string, [unknown, unknown]>,
) {
  await tx.insert(act).values({ entity, entityId: id, staffId: me, action, note, changes });
}
export async function lockEmployees(tx: BillingTx, ids: string[]) {
  await tx.select({ id: staff.id }).from(staff).where(inArray(staff.id, Array.from(new Set(ids)))).orderBy(
    asc(staff.id),
  ).for("update");
}
async function lockKey(tx: BillingTx, key: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
}
function replay(hash: string, who: string | null, expected: string, me: string) {
  if (hash !== expected || who !== me) {
    throw conflict("이미 사용한 요청 키입니다. 입력 내용을 확인해 주세요.");
  }
}
async function checkOverlap(
  tx: BillingTx,
  assignedTo: string,
  slot: Slot,
  accept: { overlapKey?: string; overlapReason?: string },
  except?: string,
) {
  if (!slot.dueOn) return;
  const rows = await tx.select({
    id: visits.id,
    dueOn: visits.dueOn,
    startsAt: visits.startsAt,
    endsAt: visits.endsAt,
    version: visits.version,
  })
    .from(visits).where(
      and(
        eq(visits.assignedTo, assignedTo),
        eq(visits.dueOn, slot.dueOn),
        openVisit,
        isNull(visits.archivedAt),
        except ? ne(visits.id, except) : undefined,
      ),
    ).orderBy(asc(visits.id));
  const collisions = rows.filter((row) => overlaps(row, slot));
  if (!collisions.length) return;
  const key = digest([
    assignedTo,
    except,
    slot.dueOn,
    minute(slot.startsAt),
    minute(slot.endsAt),
    collisions,
  ]);
  if (accept.overlapKey !== key || !accept.overlapReason) {
    const times = collisions.map((row) =>
      row.startsAt ? minute(row.startsAt) + "~" + minute(row.endsAt) : "시간 미정"
    ).join(", ");
    throw new ErpStoreError(
      409,
      (!slot.startsAt || collisions.some((row) => !row.startsAt) ? "시간 확인 필요" : "담당자 일정 겹침") +
        " · " + times,
      { overlapKey: key },
    );
  }
  return accept.overlapReason;
}
export async function queueReminder(tx: BillingTx, assignedTo: string, day: string | null, today: string) {
  if (day && day > today) {
    await tx.insert(reminders).values({ staffId: assignedTo, visitOn: day, state: "pending" })
      .onConflictDoNothing();
  }
}
async function siteAccess(tx: BillingTx, me: Me, siteId: string, allowUnassigned = false) {
  const [site] = await tx.select({
    id: sites.id,
    clientId: sites.clientId,
    owner: clients.ownerStaffId,
    archived: sites.archivedAt,
    clientArchived: clients.archivedAt,
  })
    .from(sites).innerJoin(clients, eq(clients.id, sites.clientId)).where(eq(sites.id, siteId)).for("share");
  if (!site || site.archived || site.clientArchived) throw missing();
  if (me.role === "owner") return site;
  const [assigned] = await tx.select({ id: visits.id }).from(visits).where(
    and(eq(visits.siteId, siteId), eq(visits.assignedTo, me.id), openVisit, isNull(visits.archivedAt)),
  ).limit(1);
  if (!assigned) {
    const [contract] = await tx.select({ id: contracts.id }).from(contracts).where(
      and(eq(contracts.siteId, siteId), eq(contracts.assignedTo, me.id), isNull(contracts.archivedAt)),
    ).limit(1);
    if (!contract) {
      if (site.owner !== me.id && (!allowUnassigned || site.owner)) throw denied();
      const [otherVisit] = await tx.select({ id: visits.id }).from(visits).where(
        and(eq(visits.siteId, siteId), openVisit, isNull(visits.archivedAt)),
      ).limit(1);
      const [otherContract] = await tx.select({ id: contracts.id }).from(contracts).where(
        and(eq(contracts.siteId, siteId), isNull(contracts.archivedAt)),
      ).limit(1);
      if (otherVisit || otherContract) throw denied();
    }
  }
  return site;
}
export class VisitService {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  today() {
    return seoulDay(this.clock());
  }
  async options(me: Me) {
    const places = await this.db.select({
      id: sites.id,
      name: sites.name,
      client: clients.name,
      clientId: sites.clientId,
      owner: clients.ownerStaffId,
    }).from(sites)
      .innerJoin(clients, eq(clients.id, sites.clientId)).where(
        and(isNull(sites.archivedAt), isNull(clients.archivedAt)),
      ).orderBy(asc(clients.name), asc(sites.name));
    const people = await this.db.select({ id: staff.id, name: staff.name }).from(staff).where(
      and(
        eq(staff.active, true),
        isNull(staff.archivedAt),
        me.role === "owner" ? undefined : eq(staff.id, me.id),
      ),
    );
    const agreements = await this.db.select({
      id: contracts.id,
      siteId: contracts.siteId,
      clientId: contracts.clientId,
      kind: contracts.serviceKind,
      assignedTo: contracts.assignedTo,
    }).from(contracts)
      .where(
        and(isNull(contracts.archivedAt), me.role === "owner" ? undefined : eq(contracts.assignedTo, me.id)),
      );
    let visible = places;
    if (me.role === "member") {
      const scheduled = await this.db.select({ site: visits.siteId, assigned: visits.assignedTo }).from(
        visits,
      ).where(and(openVisit, isNull(visits.archivedAt)));
      const signed = await this.db.select({ site: contracts.siteId, assigned: contracts.assignedTo }).from(
        contracts,
      ).where(isNull(contracts.archivedAt));
      const assignments = [...scheduled, ...signed],
        mine = new Set(assignments.filter((a) => a.assigned === me.id).map((a) => a.site)),
        taken = new Set(assignments.map((a) => a.site));
      visible = places.filter((p) => mine.has(p.id) || (!taken.has(p.id) && (!p.owner || p.owner === me.id)));
    }
    return {
      sites: visible.map(({ owner, ...s }) => s),
      staff: people,
      contracts: agreements,
      today: this.today(),
    };
  }
  list(me: Me, f: VisitFilter, offset = 0, limit?: number) {
    const dates = f.bucket === "undated"
      ? and(isNull(visits.dueOn), openVisit)
      : f.bucket === "overdue"
      ? and(lt(visits.dueOn, this.today()), openVisit)
      : and(gte(visits.dueOn, f.from), lt(visits.dueOn, f.to));
    const q = this.db.select({
      id: visits.id,
      siteId: sites.id,
      site: sites.name,
      assignedTo: staff.id,
      staffName: staff.name,
      dueOn: visits.dueOn,
      startsAt: visits.startsAt,
      endsAt: visits.endsAt,
      state: visits.state,
      nominalOn:visits.nominalOn,reviewReason:visits.reviewReason,assignmentReview:visits.assignmentReview,
    })
      .from(visits).innerJoin(sites, eq(sites.id, visits.siteId)).innerJoin(
        staff,
        eq(staff.id, visits.assignedTo),
      ).where(
        and(
          scope(me),
          isNull(visits.archivedAt),
          dates,
          f.siteId ? eq(visits.siteId, f.siteId) : undefined,
          f.state ? eq(visits.state, f.state) : undefined,
          me.role === "owner" && f.assignedTo ? eq(visits.assignedTo, f.assignedTo) : undefined,
        ),
      )
      .orderBy(asc(visits.dueOn), asc(visits.startsAt), asc(visits.id)).offset(offset).$dynamic();
    return limit == null ? q : q.limit(limit);
  }
  async toolRows(
    me: Me,
    span: "today" | "week",
    offset: number,
    limit: number,
    today = this.today(),
    assignedTo?: string,
  ) {
    const rows = await this.list(
      me,
      { ...visitRange(today, span), assignedTo, bucket: "range" },
      offset,
      limit + 1,
    );
    return {
      items: rows.slice(0, limit).map((v) =>
        visitToolRow.parse({ ...v, link: "https://simda.kr/erp/visits/" + v.id })
      ),
      hasMore: rows.length > limit,
    };
  }
  async logExport(me: Me, kind: "visits" | "assets", count: number) {
    await this.db.insert(act).values({
      entity: "auth",
      action: "read",
      staffId: me.id,
      note: (kind === "visits" ? "방문" : "관리 대상") + " CSV 내보내기 · " + count + "건",
    });
  }
  async detail(me: Me, id: string) {
    const [row] = await this.db.select({
      id: visits.id,
      assignedTo: visits.assignedTo,
      siteId: sites.id,
      site: sites.name,
      address: sites.address,
      staffName: staff.name,
      client: clients.name,
      contractId: visits.contractId,
      dueOn: visits.dueOn,
      startsAt: visits.startsAt,
      endsAt: visits.endsAt,
      state: visits.state,
      nominalOn:visits.nominalOn,reviewReason:visits.reviewReason,assignmentReview:visits.assignmentReview,
      version: visits.version,
      actualOn: visits.actualOn,
      completedAt: visits.completedAt,
      purpose: visits.purpose,
      reason: visits.reason,
    }).from(visits)
      .innerJoin(sites, eq(sites.id, visits.siteId)).innerJoin(clients, eq(clients.id, visits.clientId))
      .innerJoin(staff, eq(staff.id, visits.assignedTo)).where(and(eq(visits.id, id), scope(me)));
    if (!row) throw missing();
    const history = await this.db.select({
      author: staff.name,
      note: act.note,
      at: act.createdAt,
      changes: act.changes,
    }).from(
      act,
    )
      .leftJoin(staff, eq(staff.id, act.staffId)).innerJoin(visits, eq(visits.id, act.entityId)).where(
        and(inArray(act.entity,["visit","visit_rule"]), eq(visits.id, id), scope(me)),
      ).orderBy(desc(act.createdAt));
    return { ...row, history };
  }
  async preview(me: Me, input: NewVisit) {
    return this.db.transaction(async (tx) => {
      await siteAccess(tx, me, input.siteId, true);
      const [site] = await tx.select({ name: sites.name, version: sites.updatedAt }).from(sites).innerJoin(
        clients,
        eq(clients.id, sites.clientId),
      )
        .where(and(eq(sites.id, input.siteId), isNull(sites.archivedAt), isNull(clients.archivedAt))).for(
          "share",
        );
      if (!site) throw missing();
      await checkOverlap(tx, me.id, input, {});
      return { site: site.name, fingerprint: digest([site.name, site.version]) };
    });
  }
  create(staffId: string, input: NewVisit, slack?: string, expectedSite?: string) {
    return this.db.transaction(async (tx) => {
      const assigned = input.assignedTo ?? staffId;
      if(input.contractId)await tx.select({id:contracts.id}).from(contracts).where(eq(contracts.id,input.contractId)).for("share");
      await lockEmployees(tx, [staffId, assigned]);
      await lockKey(tx, input.requestKey);
      const me = await actor(tx, staffId, false, slack);
      if (assigned !== staffId && me.role !== "owner") throw denied();
      const hash = digest(input),
        [prior] = await tx.select().from(visits).where(eq(visits.creationKey, input.requestKey));
      if (prior) {
        replay(prior.inputHash, prior.createdBy, hash, staffId);
        if (me.role !== "owner" && prior.assignedTo !== me.id) throw denied();
        return { id: prior.id };
      }
      await actor(tx, assigned);
      await siteAccess(tx, me, input.siteId, true);
      const [site] = await tx.select({ clientId: sites.clientId, name: sites.name, version: sites.updatedAt })
        .from(sites).innerJoin(clients, eq(clients.id, sites.clientId))
        .where(and(eq(sites.id, input.siteId), isNull(sites.archivedAt), isNull(clients.archivedAt))).for(
          "share",
        );
      if (!site) throw missing();
      if (expectedSite && digest([site.name, site.version]) !== expectedSite) {
        throw conflict("현장이 변경되었습니다. 다시 확인해 주세요.");
      }
      let confirmed: string | null = null;
      if (input.contractId) {
        const [c] = await tx.select().from(contracts).where(
          and(eq(contracts.id, input.contractId), isNull(contracts.archivedAt)),
        ).for("share");
        if (
          !c || c.clientId !== site.clientId || (c.siteId && c.siteId !== input.siteId) ||
          (me.role !== "owner" && c.assignedTo !== staffId)
        ) throw conflict("계약과 현장을 확인해 주세요.");
        if (!c.siteId) {
          if (c.serviceKind !== "once" || me.role !== "owner" || !input.siteConfirmReason) {
            throw conflict("현장 없는 단건 계약은 대표 확인 사유가 필요합니다.");
          }
          confirmed = me.id;
        }
      }
      if (input.followsVisitId) {
        const [priorVisit] = await tx.select().from(visits).where(
          and(
            eq(visits.id, input.followsVisitId),
            eq(visits.siteId, input.siteId),
            eq(visits.state, "missed"),
            scope(me),
          ),
        ).for("share");
        if (!priorVisit) throw missing();
      }
      const accepted = await checkOverlap(tx, assigned, input, input);
      const [row] = await tx.insert(visits).values({
        clientId: site.clientId,
        siteId: input.siteId,
        contractId: input.contractId,
        siteConfirmedBy: confirmed,
        siteConfirmReason: confirmed ? input.siteConfirmReason : null,
        followsVisitId: input.followsVisitId,
        dueOn: input.dueOn,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        purpose: input.purpose,
        assignedTo: assigned,
        createdBy: staffId,
        creationKey: input.requestKey,
        inputHash: hash,
      }).returning({ id: visits.id });
      await audit(
        tx,
        "visit",
        row.id,
        staffId,
        "create",
        (slack ? "Slack · " : "") + "수동 방문 생성" + (accepted ? " · 겹침 확인 · " + accepted : ""),
      );
      await queueReminder(tx, assigned, input.dueOn, this.today());
      return row;
    });
  }
  change(staffId: string, id: string, input: Change) {
    return this.db.transaction(async (tx) => {
      const [before] = await tx.select({ assigned: visits.assignedTo,contract:visits.contractId }).from(visits).where(eq(visits.id, id));
      if (!before) throw missing();
      if(before.contract)await tx.select({id:contracts.id}).from(contracts).where(eq(contracts.id,before.contract)).for("share");
      const assigned = input.action === "assign" ? input.assignedTo : before.assigned;
      await lockEmployees(tx, [staffId, before.assigned, assigned]);
      const me = await actor(tx, staffId);
      const [v] = await tx.select().from(visits).where(and(eq(visits.id, id), scope(me))).for("update");
      if (!v) throw missing();
      checkVersion(v.version, input.expectedVersion);
      if (before.assigned !== v.assignedTo || !activeStates.some((s) => s === v.state)) throw conflict();
      const patch: Partial<typeof visits.$inferInsert> = {
        version: v.version + 1,
        manualOverride: true,
        updatedAt: this.clock().toISOString(),
      };
      let note: string;
      if (input.action === "assign" || input.action === "postpone") {
        if (input.action === "assign") {
          if (me.role !== "owner") throw denied();
          await actor(tx, assigned);
          patch.assignedTo = assigned;
          note = "담당 재배정";
        } else {
          Object.assign(patch, {
            dueOn: input.dueOn,
            startsAt: input.startsAt,
            endsAt: input.endsAt,
            state: "postponed",
            reason: input.reason,
          });
          note = "연기 · " + input.reason;
        }
        const slot = input.action === "postpone" ? input : v;
        const acceptance = await checkOverlap(tx, assigned, slot, input, id);
        if (acceptance) note += " · 겹침 확인 · " + acceptance;
        await queueReminder(tx, assigned, slot.dueOn, this.today());
      } else if (input.action === "complete") {
        if (input.actualOn > this.today()) throw conflict("미래 날짜로 완료할 수 없습니다.");
        Object.assign(patch, {
          state: "done",
          actualOn: input.actualOn,
          completedAt: this.clock().toISOString(),
          completedBy: staffId,
          dueOn: v.dueOn ?? input.actualOn,
        });
        note = "방문 완료";
      } else {
        if (input.action === "miss" && (!v.dueOn || v.dueOn > this.today())) {
          throw conflict("예정일이 지난 방문인지 확인해 주세요.");
        }
        patch.state = input.action === "miss" ? "missed" : "cancelled";
        patch.reason = input.reason;
        note = (input.action === "miss" ? "미방문" : "취소") + " · " + input.reason;
      }
      if(v.assignmentReview)await tx.update(erpTasks).set({completedAt:this.clock().toISOString(),completedBy:me.id,version:sql`version+1`})
        .where(and(eq(erpTasks.eventKey,"visit-overlap/"+id),isNull(erpTasks.completedAt)));
      patch.assignmentReview=false;
      await tx.update(visits).set(patch).where(eq(visits.id, id));
      const changes: Record<string, [unknown, unknown]> = {};
      for (const k of ["assignedTo", "state", "dueOn", "startsAt", "endsAt"] as const) {
        if (patch[k] !== undefined && patch[k] !== v[k]) changes[k] = [v[k], patch[k]];
      }
      if (v.dueOn === null || (input.action === "postpone" && !input.dueOn)) {
        const key = "visit/" + id + "/reschedule",
          undated = input.action === "assign" || (input.action === "postpone" && !input.dueOn);
        const [task] = await tx.select({ id: erpTasks.id }).from(erpTasks).where(eq(erpTasks.eventKey, key))
          .for("update");
        if (task) {
          await tx.update(erpTasks).set({
            assignedTo: assigned,
            completedAt: undated ? null : this.clock().toISOString(),
            completedBy: undated ? null : me.id,
            version: sql`version+1`,
          }).where(eq(erpTasks.id, task.id));
        } else if (undated) {
          await tx.insert(erpTasks).values({
            entity: "site",
            entityId: v.siteId,
            body: "방문 날짜 재조정",
            assignedTo: assigned,
            dueOn: this.today(),
            eventKey: key,
            creationKey: randomUUID(),
            createdBy: me.id,
            inputHash: digest(key),
          });
        }
      }
      await audit(tx, "visit", id, staffId, "update", note, changes);
      return { id };
    });
  }

  assets(me: Me, siteId: string, f: z.infer<typeof assetFilter>) {
    return this.db.transaction(async (tx) => {
      await siteAccess(tx, me, siteId);
      const rows = await tx.select({
        id: assets.id,
        kind: assets.kind,
        name: assets.name,
        quantity: assets.quantity,
        location: assets.location,
        installedOn: assets.installedOn,
        state: assets.state,
        version: assets.version,
      })
        .from(assets).where(and(eq(assets.siteId, siteId), f.state ? eq(assets.state, f.state) : undefined))
        .orderBy(asc(assets.name), asc(assets.id));
      const history = await tx.select({
        oldId: replacements.oldId,
        newId: replacements.newId,
        oldName: replacements.oldName,
        newName: replacements.newName,
        workedOn: replacements.workedOn,
        quantity: replacements.quantity,
        reason: replacements.reason,
      })
        .from(replacements).where(eq(replacements.siteId, siteId)).orderBy(desc(replacements.workedOn));
      return { items: rows, history };
    });
  }
  addAsset(me: Me, siteId: string, input: z.infer<typeof newAsset>) {
    return this.db.transaction(async (tx) => {
      await siteAccess(tx, await actor(tx, me.id), siteId);
      await lockKey(tx, input.requestKey);
      const { requestKey, ...values } = input, hash = digest([siteId, values]);
      const [prior] = await tx.select().from(assets).where(eq(assets.creationKey, requestKey));
      if (prior) {
        replay(prior.inputHash, prior.createdBy, hash, me.id);
        return { id: prior.id };
      }
      const [row] = await tx.insert(assets).values({
        ...values,
        siteId,
        creationKey: requestKey,
        inputHash: hash,
        createdBy: me.id,
      }).returning({ id: assets.id });
      await audit(tx, "site_asset", row.id, me.id, "create", "관리 대상 등록");
      return row;
    });
  }
  changeAsset(
    me: Me,
    siteId: string,
    id: string,
    input: z.infer<typeof patchAsset> | { expectedVersion: number },
  ) {
    return this.db.transaction(async (tx) => {
      await siteAccess(tx, await actor(tx, me.id), siteId);
      const [asset] = await tx.select().from(assets).where(and(eq(assets.id, id), eq(assets.siteId, siteId)))
        .for("update");
      if (!asset) throw missing();
      checkVersion(asset.version, input.expectedVersion);
      if (asset.state === "retired") throw conflict();
      const { expectedVersion, ...rest } = input,
        values = "name" in rest
          ? rest
          : { state: "retired" as const, archivedAt: this.clock().toISOString() };
      await tx.update(assets).set({
        ...values,
        version: expectedVersion + 1,
        updatedAt: this.clock().toISOString(),
      }).where(eq(assets.id, id));
      await audit(tx, "site_asset", id, me.id, "update", "name" in rest ? "관리 대상 수정" : "사용 종료");
      return { id };
    });
  }
  replace(me: Me, siteId: string, id: string, input: z.infer<typeof replaceAsset>) {
    return this.db.transaction(async (tx) => {
      const user = await actor(tx, me.id);
      await siteAccess(tx, user, siteId);
      await lockKey(tx, input.requestKey);
      const hash = digest([siteId, id, input]),
        [prior] = await tx.select().from(replacements).where(eq(replacements.creationKey, input.requestKey));
      if (prior) {
        replay(prior.inputHash, prior.staffId, hash, me.id);
        return { id: prior.newId };
      }
      const [old] = await tx.select().from(assets).where(and(eq(assets.id, id), eq(assets.siteId, siteId)))
        .for("update");
      if (!old) throw missing();
      checkVersion(old.version, input.expectedVersion);
      if (old.state === "retired" || old.quantity < input.quantity || input.workedOn > this.today()) {
        throw conflict("교체 날짜와 남은 수량을 확인해 주세요.");
      }
      if (input.visitId) {
        const [v] = await tx.select({ id: visits.id }).from(visits).where(
          and(eq(visits.id, input.visitId), eq(visits.siteId, siteId), scope(user)),
        ).for("share");
        if (!v) throw missing();
      }
      const left = old.quantity - input.quantity, now = this.clock().toISOString();
      await tx.update(assets).set({
        quantity: left,
        version: old.version + 1,
        updatedAt: now,
        ...(!left && { state: "retired", archivedAt: now }),
      }).where(eq(assets.id, id));
      const [fresh] = await tx.insert(assets).values({
        siteId,
        name: input.name,
        quantity: input.quantity,
        kind: old.kind,
        location: old.location,
        installedOn: input.workedOn,
        state: "normal",
        createdBy: me.id,
        inputHash: hash,
        creationKey: input.requestKey,
      }).returning({ id: assets.id });
      await tx.insert(replacements).values({
        siteId,
        oldId: id,
        newId: fresh.id,
        oldName: old.name,
        newName: input.name,
        quantity: input.quantity,
        reason: input.reason,
        workedOn: input.workedOn,
        visitId: input.visitId,
        staffId: me.id,
        inputHash: hash,
        creationKey: input.requestKey,
      });
      await audit(tx, "site_asset", id, me.id, "update", "교체 · " + input.reason, {
        quantity: [old.quantity, left],
      });
      return fresh;
    });
  }
}
