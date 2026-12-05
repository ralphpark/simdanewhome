import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { b2bProposals, bookings } from "../../shared/schema";
import {
  erpActivity,
  erpClients,
  erpOpportunities,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisits,
  fieldPhotos,
  requestVisits as links,
  serviceRequests as requests,
} from "../../shared/erp-schema";
import { newRequest, requestChange, requestToolRow } from "../../shared/erp-requests";
import { createVisit } from "../../shared/erp-visits";
import { actor, approvalOwner, type BillingDb, type BillingTx as Tx } from "./billing-records";
import { conflict, denied, missing, seoulDay } from "./billing-domain";
import { sha256 } from "./quote-pdf";
import { lockEmployees, VisitService } from "./visits";

type Who = { id: string; role: "member" | "owner" };
type State = typeof requests.$inferSelect.state;
function ownLinks(tx: Pick<Tx, "select">, staff: string) {
  return tx.select({ id: links.requestId }).from(links).innerJoin(erpVisits, eq(erpVisits.id, links.visitId))
    .where(and(eq(erpVisits.assignedTo, staff), isNull(links.releasedAt), isNull(erpVisits.archivedAt)));
}
const scope = (me: Who, onlyAssigned = false, linked: string[] = []) =>
  me.role === "owner" ? undefined : onlyAssigned ? eq(requests.assignedTo, me.id) : or(
    eq(requests.assignedTo, me.id),
    eq(requests.createdBy, me.id),
    linked.length ? inArray(requests.id, linked) : undefined,
  );
export async function requestScope(tx: Tx, id: string, staff: string, write = false) {
  const me = await actor(tx, staff);
  const linked = me.role === "member" && !write ? await ownLinks(tx, staff) : [];
  const [r] = await tx.select().from(requests).where(
    and(eq(requests.id, id), scope(me, false, linked.map((x) => x.id))),
  ).for(write ? "update" : "share");
  if (!r) throw missing();
  return { r, me };
}
async function record(tx: Tx, id: string, staff: string, action: "create" | "update" | "read", note: string) {
  await tx.insert(erpActivity).values({
    entity: "service_request",
    entityId: id,
    staffId: staff,
    action,
    note,
  });
}
export class ServiceRequests {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  log(staff: string, note: string) {
    return this.db.transaction((tx) => record(tx, staff, staff, "read", note));
  }
  sources(me: Who) {
    return this.db.select({
      id: erpOpportunities.sourceId,
      kind: erpOpportunities.source,
      title: erpOpportunities.title,
    }).from(erpOpportunities)
      .where(
        and(
          inArray(erpOpportunities.source, ["booking", "b2b"]),
          isNull(erpOpportunities.archivedAt),
          me.role === "owner" ? undefined : eq(erpOpportunities.assignedTo, me.id),
        ),
      ).orderBy(desc(erpOpportunities.createdAt));
  }
  async list(me: Who, state?: State, urgent = false, onlyAssigned = false, offset = 0, limit?: number) {
    return this.db.transaction(async (tx) => {
      me = await actor(tx, me.id);
      const linked = me.role === "member" && !onlyAssigned ? await ownLinks(tx, me.id) : [];
      const query = tx.select({
        id: requests.id,
        site: erpSites.name,
        state: requests.state,
        priority: requests.priority,
        receivedAt: requests.receivedAt,
        channel: requests.channel,
        staff: erpStaff.name,
      })
        .from(requests).innerJoin(erpSites, eq(erpSites.id, requests.siteId)).innerJoin(
          erpStaff,
          eq(erpStaff.id, requests.assignedTo),
        )
        .where(
          and(
            scope(
              me,
              onlyAssigned,
              linked.map((x) => x.id),
            ),
            state ? eq(requests.state, state) : undefined,
            urgent
              ? and(eq(requests.priority, "urgent"), inArray(requests.state, ["received", "scheduled"]))
              : undefined,
          ),
        )
        .orderBy(desc(requests.receivedAt), asc(requests.id)).offset(offset);
      return limit === undefined ? query : query.limit(limit);
    });
  }
  async toolRows(me: Who, offset: number, limit: number) {
    const rows = await this.list(me, undefined, false, true, offset, limit + 1);
    return {
      items: rows.slice(0, limit).map(({ id, site, state, priority, receivedAt }) =>
        requestToolRow.parse({
          id,
          site,
          state,
          priority,
          receivedAt,
          link: "https://simda.kr/erp/service-requests/" + id,
        })
      ),
      hasMore: rows.length > limit,
    };
  }
  async forVisit(id: string, me: Who) {
    const authorized = await this.db.select({ id: erpVisits.id }).from(erpVisits).where(
      and(
        eq(erpVisits.id, id),
        me.role === "owner" ? undefined : eq(erpVisits.assignedTo, me.id),
        isNull(erpVisits.archivedAt),
      ),
    );
    if (!authorized.length) throw missing();
    return this.db.select({
      id: requests.id,
      state: requests.state,
      channel: requests.channel,
      releasedAt: links.releasedAt,
    }).from(links).innerJoin(requests, eq(requests.id, links.requestId)).innerJoin(
      erpVisits,
      eq(erpVisits.id, links.visitId),
    ).where(
      and(
        eq(links.visitId, id),
        me.role === "owner"
          ? undefined
          : and(eq(erpVisits.assignedTo, me.id), or(isNull(links.releasedAt), scope(me))),
      ),
    ).orderBy(desc(links.linkedAt));
  }
  async detail(id: string, staff: string) {
    return this.db.transaction(async (tx) => {
      const { r, me } = await requestScope(tx, id, staff);
      const [site] = await tx.select({ name: erpSites.name, client: erpClients.name }).from(erpSites).innerJoin(
        erpClients,
        eq(erpClients.id, erpSites.clientId),
      ).where(eq(erpSites.id, r.siteId));
      const visible = me.role === "owner" ? undefined : eq(erpVisits.assignedTo, staff);
      const history = await tx.select({
        id: links.visitId,
        state: erpVisits.state,
        day: erpVisits.dueOn,
        released: links.releasedAt,
      }).from(links).innerJoin(erpVisits, eq(erpVisits.id, links.visitId)).where(
        and(eq(links.requestId, id), visible),
      ).orderBy(desc(links.linkedAt));
      const options = r.state === "received"
        ? await tx.select({ id: erpVisits.id, day: erpVisits.dueOn, time: erpVisits.startsAt }).from(erpVisits)
          .where(
            and(
              eq(erpVisits.siteId, r.siteId),
              visible,
              isNull(erpVisits.archivedAt),
              inArray(erpVisits.state, ["scheduled", "postponed"]),
            ),
          ).orderBy(asc(erpVisits.dueOn))
        : [];
      const people = await tx.select({ id: erpStaff.id, name: erpStaff.name }).from(erpStaff).where(
        inArray(erpStaff.id, [r.createdBy, r.assignedTo, ...(r.repliedBy ? [r.repliedBy] : [])]),
      );
      const names = Object.fromEntries(people.map((person) => [person.id, person.name]));
      return {
        r,
        site,
        names,
        history,
        options,
        owner: me.role === "owner",
        editable: me.role === "owner" || r.createdBy === me.id || r.assignedTo === me.id,
      };
    });
  }
  create(staff: string, raw: unknown) {
    const input = newRequest.parse(raw), hash = sha256(JSON.stringify(input));
    return this.db.transaction(async (tx) => {
      const me = await actor(tx, staff);
      if (input.assignedTo !== staff && me.role !== "owner") throw denied();
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"request/" + input.key}))`);
      if (input.sourceId) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${input.sourceKind + "/" + input.sourceId}))`,
        );
      }
      const [prior] = await tx.select().from(requests).where(eq(requests.key, input.key));
      if (prior) {
        if (prior.createdBy !== staff || prior.inputHash !== hash) throw conflict();
        return { id: prior.id };
      }
      const [site] = await tx.select({ id: erpSites.id }).from(erpSites).innerJoin(
        erpClients,
        eq(erpClients.id, erpSites.clientId),
      ).where(
        and(
          eq(erpSites.id, input.siteId),
          eq(erpClients.id, input.clientId),
          isNull(erpClients.archivedAt),
          isNull(erpSites.archivedAt),
        ),
      ).for("share");
      if (!site) throw missing();
      await actor(tx, input.assignedTo);
      if (input.previousId) {
        const { r } = await requestScope(tx, input.previousId, staff);
        if (r.state !== "closed" || r.siteId !== site.id) {
          throw conflict("종결한 같은 현장 요청을 확인해 주세요.");
        }
      }
      if (input.sourceId && input.sourceKind) {
        const table = input.sourceKind === "booking" ? bookings : b2bProposals;
        const [origin] = await tx.select({ id: table.id }).from(table).where(eq(table.id, input.sourceId));
        const [lead] = await tx.select({ site: erpOpportunities.siteId, client: erpOpportunities.clientId })
          .from(erpOpportunities)
          .where(
            and(
              eq(erpOpportunities.source, input.sourceKind),
              eq(erpOpportunities.sourceId, input.sourceId),
              isNull(erpOpportunities.archivedAt),
              me.role === "owner" ? undefined : eq(erpOpportunities.assignedTo, staff),
            ),
          ).for("share");
        if (!origin || !lead) throw missing();
        if (lead.site && lead.site !== site.id || lead.client && lead.client !== input.clientId) {
          throw conflict("원 문의의 거래처와 현장을 확인해 주세요.");
        }
        const [old] = await tx.select().from(requests).where(
          and(eq(requests.sourceKind, input.sourceKind), eq(requests.sourceId, input.sourceId)),
        );
        if (old) {
          if (
            old.siteId !== site.id || me.role !== "owner" && old.assignedTo !== staff && old.createdBy !== staff
          ) throw conflict("이미 접수한 홈페이지 문의입니다.");
          return { id: old.id };
        }
      }
      const [r] = await tx.insert(requests).values({
        ...input,
        id: randomUUID(),
        inputHash: hash,
        createdBy: staff,
        receivedAt: this.clock().toISOString(),
        state: "received",
        version: 1,
      }).returning();
      if (r.priority === "urgent") {
        const owner = await approvalOwner(tx), key = "urgent-request/" + r.id;
        await tx.insert(erpTasks).values({
          entity: "site",
          entityId: r.siteId,
          assignedTo: owner.id,
          createdBy: staff,
          creationKey: randomUUID(),
          inputHash: sha256(key),
          eventKey: key,
          dueOn: seoulDay(this.clock()),
          body: "긴급 고객 요청 확인 · /erp/service-requests/" + r.id,
        }).onConflictDoNothing();
      }
      await record(tx, r.id, staff, "create", "고객 요청 접수");
      return { id: r.id };
    });
  }
  change(id: string, staff: string, raw: unknown) {
    const cmd = requestChange.parse(raw);
    return this.db.transaction(async (tx) => {
      // 방문 변경과 같은 순서로 담당 직원을 잠근 뒤 방문·요청을 잠근다.
      if (cmd.action === "link" || cmd.action === "schedule") {
        const [hint] = await tx.select({ assigned: requests.assignedTo }).from(requests).where(
          eq(requests.id, id),
        );
        if (!hint) throw missing();
        await lockEmployees(tx, [staff, hint.assigned], cmd.action === "schedule" ? "no key update" : "share");
      }
      if (cmd.action === "link") {
        await tx.select({ id: erpVisits.id }).from(erpVisits).where(eq(erpVisits.id, cmd.visitId)).for(
          "update",
        );
      }
      const { r, me } = await requestScope(tx, id, staff, true);
      const [active] = await tx.select().from(links).where(
        and(eq(links.requestId, id), isNull(links.releasedAt)),
      );
      if (cmd.action === "link" || cmd.action === "schedule") {
        if (
          active &&
          (cmd.action === "link"
            ? active.visitId === cmd.visitId
            : (await tx.select({ key: erpVisits.creationKey }).from(erpVisits).where(
              eq(erpVisits.id, active.visitId),
            ))[0]?.key === cmd.key)
        ) return { id };
      }
      if (r.version !== cmd.version) throw conflict("요청 상태가 바뀌었습니다. 다시 확인해 주세요.");
      const now = this.clock().toISOString();
      let patch: Partial<typeof requests.$inferInsert>;
      if (cmd.action === "link" || cmd.action === "schedule") {
        if (r.state !== "received" || active) throw conflict();
        const visit = cmd.action === "link" ? cmd.visitId : (await new VisitService(tx, this.clock).create(
          staff,
          createVisit.parse({
            siteId: r.siteId,
            assignedTo: r.assignedTo,
            requestKey: cmd.key,
            dueOn: cmd.date,
            startsAt: cmd.startsAt,
            endsAt: cmd.endsAt,
            overlapKey: cmd.overlapKey,
            overlapReason: cmd.overlapReason,
          }),
        )).id;
        const [v] = await tx.select().from(erpVisits).where(
          and(
            eq(erpVisits.id, visit),
            eq(erpVisits.siteId, r.siteId),
            eq(erpVisits.clientId, r.clientId),
            isNull(erpVisits.archivedAt),
            inArray(erpVisits.state, ["scheduled", "postponed"]),
            me.role === "owner" ? undefined : eq(erpVisits.assignedTo, staff),
          ),
        ).for("update");
        if (!v) throw conflict("같은 현장의 열린 방문을 선택해 주세요.");
        await tx.insert(links).values({ requestId: id, visitId: visit, siteId: r.siteId });
        patch = { state: "scheduled" };
      } else if (cmd.action === "resolve") {
        if (!["received", "scheduled"].includes(r.state)) throw conflict();
        if (active) {
          const [v] = await tx.select({ state: erpVisits.state }).from(erpVisits).where(
            eq(erpVisits.id, active.visitId),
          );
          if (v?.state !== "done") throw conflict("연결된 방문을 완료한 뒤 결과를 남겨 주세요.");
        } else if (!cmd.remoteReason) throw conflict("방문 없이 처리한 사유를 입력해 주세요.");
        patch = { state: "resolved", result: cmd.result, remoteReason: active ? null : cmd.remoteReason };
      } else if (cmd.action === "close") {
        if (r.state !== "resolved" || cmd.replyVia !== r.channel) {
          throw conflict("접수한 채널로 처리 결과를 회신해 주세요.");
        }
        patch = {
          state: "closed",
          replyVia: cmd.replyVia,
          replySummary: cmd.replySummary,
          repliedAt: now,
          repliedBy: staff,
          closedAt: now,
        };
      } else {
        if (me.role !== "owner") throw denied();
        if (r.state === "closed") throw conflict();
        patch = { state: "closed", closeReason: cmd.reason, closedAt: now };
      }
      await tx.update(requests).set({ ...patch, version: r.version + 1 }).where(eq(requests.id, id));
      if (patch.closedAt) {
        const until = new Date(now);
        until.setUTCFullYear(until.getUTCFullYear() + 1);
        await tx.update(fieldPhotos).set({ retainUntil: seoulDay(until) }).where(eq(fieldPhotos.requestId, id));
        await tx.update(erpTasks).set({ completedAt: now, completedBy: staff }).where(
          and(eq(erpTasks.eventKey, "urgent-request/" + id), isNull(erpTasks.completedAt)),
        );
      }
      await record(
        tx,
        id,
        staff,
        "update",
        "요청 상태 변경 · " +
          ({
            scheduled: "방문 예정",
            resolved: "처리 완료",
            closed: "종결",
          }[patch.state as "scheduled" | "resolved" | "closed"]),
      );
      return { id };
    });
  }
}
