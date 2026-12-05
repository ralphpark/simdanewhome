import {closeSalesSigning} from "./sign-service";
import { intakeError } from "./intake-log";
import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import {
  erpActivity,
  contractEvents,
  erpClients as clients,
  erpCrmIntake,
  erpOpportunities as o,
  erpSites as sites,
  erpStaff as staff,
  erpTasks as t,
} from "../../shared/erp-schema";
import {
  allowedStages,
  canMoveOpportunity,
  type editOpportunity,
  type editTask,
  type finishTask,
  type NewOpportunity,
  newOpportunity,
  type NewTask,
  opportunitiesFilter,
  type OpportunityCard,
  type stageChange,
  type tasksFilter,
} from "../../shared/erp-crm";
import { opportunitySourceLabels, opportunityStageLabels } from "../../shared/erp-options";
import {
  cleanErpText,
  publicLabel,
  publicText,
  recordNameInput,
  safeNote,
} from "../../shared/erp-validation";
import { b2bProposals, bookings } from "../../shared/schema";
import { actor, type BillingDb, type BillingTx, lockParties, validParties } from "./billing-records";
import { conflict, missing, seoulDay } from "./billing-domain";
import { ErpStoreError } from "./error";

type Filter = z.infer<typeof opportunitiesFilter>;
type TaskFilter = z.infer<typeof tasksFilter>;
type Source = "booking" | "b2b";
const iso = () => new Date().toISOString();
const checksum = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const titleFilter = (value: string) => "%" + value.replace(/[\\_%]/g, "\\$&") + "%";
const targets = { opportunity: o, client: clients, site: sites };
async function log(
  tx: BillingTx,
  entity: "client" | "site" | "opportunity" | "task",
  entityId: string,
  staffId: string | null,
  action: "create" | "update" | "archive" | "restore" | "read" | "import",
  note?: string,
  changes?: typeof erpActivity.$inferInsert.changes,
) {
  await tx.insert(erpActivity).values({ entity, entityId, staffId, action, note, changes });
}
async function target(tx: BillingTx, entity: NewTask["entity"], id: string) {
  const table = targets[entity];
  const [row] = await tx.select().from(table).where(eq(table.id, id)).for("share");
  if (!row || row.archivedAt) throw conflict("대상이 보관되었거나 존재하지 않습니다.");
  if ("stage" in row && row.stage === "lost") throw conflict("실패한 기회는 재개한 뒤 할 일을 예약해 주세요.");
  return "version" in row ? row.version : undefined;
}
async function current(tx: BillingTx, id: string, version: number, archived = false) {
  const [row] = await tx.select().from(o).where(eq(o.id, id)).for("update");
  if (!row) throw missing();
  if (row.version !== version || !!row.archivedAt !== archived) throw conflict();
  return row;
}
async function existing(
  tx: BillingTx,
  table: typeof o | typeof t,
  staffId: string,
  input: NewOpportunity | NewTask,
) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${staffId + input.requestKey}))`);
  const [row] = await tx.select({ id: table.id, hash: table.inputHash }).from(table)
    .where(and(eq(table.createdBy, staffId), eq(table.creationKey, input.requestKey)));
  if (row && row.hash !== checksum(input)) throw conflict("같은 요청 번호로 다른 내용을 저장할 수 없습니다.");
  return row;
}
async function addTask(tx: BillingTx, staffId: string, input: NewTask) {
  const prior = await existing(tx, t, staffId, input);
  if (prior) return { id: prior.id };
  const version = await target(tx, input.entity, input.entityId);
  if (input.expectedVersion !== undefined && input.expectedVersion !== version) throw conflict();
  const assignedTo = input.assignedTo ?? staffId;
  await actor(tx, assignedTo);
  const [row] = await tx.insert(t).values({
    entity: input.entity,
    entityId: input.entityId,
    body: input.body,
    dueOn: input.dueOn,
    assignedTo,
    createdBy: staffId,
    creationKey: input.requestKey,
    inputHash: checksum(input),
  }).returning({ id: t.id });
  await log(tx, "task", row.id, staffId, "create", "할 일 예약 · " + input.dueOn);
  await log(tx, input.entity, input.entityId, staffId, "update", "할 일 예약 · " + input.dueOn);
  return row;
}
export function csvCell(value: string | number | null) {
  let s = String(value ?? "");
  if (/^[\t\r]|^\s*[=+@-]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""').replace(/\r\n?|\n/g, "\r\n") + '"';
}
export const csvLine = (cells: (string | number | null)[]) => cells.map(csvCell).join(",") + "\r\n";
// 개별 DB 잠금 하나가 두 접수 종류의 대조 시간을 소진하지 않도록 한다.
async function limitIntakeQuery(tx: BillingTx, deadline: number) {
  const remaining = Math.max(1, Math.min(2000, deadline - Date.now()));
  await tx.execute(sql`SELECT set_config('statement_timeout', ${remaining + "ms"}, true)`);
}
export class CrmService {
  constructor(private db: BillingDb) {}
  async cards(f: Filter = {}, offset = 0, limit?: number) {
    const nextTask = sql<
      OpportunityCard["nextTask"]
    >`(select jsonb_build_object('body',${t.body},'dueOn',${t.dueOn})
      from ${t} where ${o.stage}<>'lost' and ${t.entity}='opportunity' and ${t.entityId}=${o.id} and ${t.completedAt} is null and ${t.archivedAt} is null
      order by ${t.dueOn},${t.id} limit 1)`;
    const query = this.db.select({
      id: o.id,
      title: o.title,
      stage: o.stage,
      source: o.source,
      assignedTo: o.assignedTo,
      version: o.version,
      expectedWon: o.expectedWon,
      staffName: staff.name,
      clientName: clients.name,
      nextTask,
    }).from(o)
      .innerJoin(staff, eq(staff.id, o.assignedTo)).leftJoin(clients, eq(clients.id, o.clientId))
      .where(
        and(
          f.archived === "true" ? isNotNull(o.archivedAt) : isNull(o.archivedAt),
          f.stage && eq(o.stage, f.stage),
          f.assignedTo ? eq(o.assignedTo, f.assignedTo) : undefined,
          f.q ? or(ilike(o.title, titleFilter(f.q)), ilike(clients.name, titleFilter(f.q))) : undefined,
        ),
      )
      .orderBy(sql`(${nextTask}->>'dueOn') asc nulls last`, desc(o.updatedAt), asc(o.id)).offset(offset)
      .$dynamic();
    return limit === undefined ? await query : await query.limit(limit);
  }
  async detail(id: string) {
    const [row] = await this.db.select({
      ...getTableColumns(o),
      clientName: clients.name,
      siteName: sites.name,
      staffName: staff.name,
    })
      .from(o).innerJoin(staff, eq(staff.id, o.assignedTo)).leftJoin(clients, eq(clients.id, o.clientId))
      .leftJoin(sites, eq(sites.id, o.siteId)).where(eq(o.id, id));
    if (!row) throw missing();
    const { inputHash, creationKey, ...detail } = row;
    return detail;
  }
  create(staffId: string, input: NewOpportunity, slackUser?: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, false, slackUser);
      const prior = await existing(tx, o, staffId, input);
      if (prior) return { id: prior.id };
      const { requestKey, ...values } = input, assignedTo = input.assignedTo ?? staffId;
      await actor(tx, assignedTo);
      validParties(input.clientId, input.siteId, await lockParties(tx, [input.clientId], [input.siteId]));
      const [row] = await tx.insert(o).values({
        ...values,
        assignedTo,
        createdBy: staffId,
        creationKey: requestKey,
        inputHash: checksum(input),
      }).returning({ id: o.id });
      await log(tx, "opportunity", row.id, staffId, "create");
      return row;
    });
  }
  update(id: string, staffId: string, input: z.infer<typeof editOpportunity>) {
    return this.db.transaction(async (tx) => {
      const member = await actor(tx, staffId);
      const old = await current(tx, id, input.expectedVersion);
      const { expectedVersion, ...data } = input;
      if (!Object.keys(data).length) throw new ErpStoreError(400, "변경할 값을 입력해 주세요.");
      if (data.source && old.sourceId) throw conflict("홈페이지 접수의 출처는 고정됩니다.");
      const assignedTo = data.assignedTo;
      const reassigned = assignedTo !== undefined && assignedTo !== old.assignedTo;
      if (reassigned) {
        if (!canMoveOpportunity(old.assignedTo, member)) {
          throw new ErpStoreError(403, "기회 담당자 또는 대표만 담당자를 변경할 수 있습니다.");
        }
        await actor(tx, assignedTo);
      }
      const clientId = data.clientId === undefined ? old.clientId : data.clientId,
        siteId = data.siteId === undefined ? old.siteId : data.siteId;
      validParties(clientId, siteId, await lockParties(tx, [clientId], [siteId]));
      await tx.update(o).set({ ...data, updatedAt: iso(), version: expectedVersion + 1 }).where(eq(o.id, id));
      await log(tx, "opportunity", id, staffId, "update", "기회 정보 수정",
        reassigned ? { assignedTo: [old.assignedTo, data.assignedTo] } : undefined);
      return { id };
    });
  }
  move(id: string, staffId: string, input: z.infer<typeof stageChange>) {
    return this.db.transaction(async (tx) => {
      const member = await actor(tx, staffId);
      const row = await current(tx, id, input.expectedVersion);
      if (!canMoveOpportunity(row.assignedTo, member)) {
        throw new ErpStoreError(403, "기회 담당자 또는 대표만 단계를 변경할 수 있습니다.");
      }
      if (!allowedStages(row.stage).includes(input.stage)) throw conflict("이 단계로 이동할 수 없습니다.");
      if ((input.stage === "lost" || row.stage === "lost" || row.stage==="sent") && !input.reason) {
        throw new ErpStoreError(400, "단계 변경 사유를 입력해 주세요.");
      }
      const reason = input.reason ? safeNote.parse(cleanErpText(input.reason, true)) : undefined;
      if(input.stage==="lost" || row.stage==="sent")await closeSalesSigning(tx,"opportunity",id,"기회 "+opportunityStageLabels[input.stage],iso(),true);
      // 구버전에서 실패 처리한 기회도 재개할 때 이전 할 일이 되살아나지 않게 한다.
      const closed = input.stage === "lost" || row.stage === "lost"
        ? await tx.update(t).set({ archivedAt: iso(), updatedAt: iso(), version: sql`version + 1` })
          .where(and(eq(t.entity, "opportunity"), eq(t.entityId, id), isNull(t.completedAt), isNull(t.archivedAt)))
          .returning({ id: t.id })
        : [];
      await tx.update(o).set({
        stage: input.stage,
        lostReason: input.stage === "lost" ? reason : null,
        version: row.version + 1,
        updatedAt: iso(),
      }).where(eq(o.id, id));
      await log(
        tx,
        "opportunity",
        id,
        staffId,
        "update",
        opportunityStageLabels[row.stage] + " → " + opportunityStageLabels[input.stage] +
          (reason ? " · " + reason : "") +
          (input.stage === "lost" || closed.length ? " · 열린 할 일 " + closed.length + "건 보관" : ""),
      );
      return { id };
    });
  }
  archive(id: string, staffId: string, version: number, archive: boolean) {
    return this.db.transaction(async (tx) => {
      const member = await actor(tx, staffId);
      const row = await current(tx, id, version, !archive);
      if (!canMoveOpportunity(row.assignedTo, member)) throw new ErpStoreError(403, "기회 담당자 또는 대표만 보관하거나 복원할 수 있습니다.");
      if(archive)await closeSalesSigning(tx,"opportunity",id,"기회 보관",iso());
      await tx.update(o).set({ archivedAt: archive ? iso() : null, updatedAt: iso(), version: version + 1 })
        .where(eq(o.id, id));
      await log(tx, "opportunity", id, staffId, archive ? "archive" : "restore");
      return { id };
    });
  }
  quickClient(id: string, staffId: string, version: number, name: string, createDespiteMatch = false) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      await current(tx, id, version);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"crm-client/" + name}))`);
      const candidates = await tx.select({ id: clients.id, name: clients.name }).from(clients).where(
        and(eq(clients.name, name), isNull(clients.archivedAt)),
      ).orderBy(clients.id);
      if (candidates.length && !createDespiteMatch) return { candidates };
      const [row] = await tx.insert(clients).values({ name: recordNameInput.parse(name) }).returning({
        id: clients.id,
      });
      await log(tx, "client", row.id, staffId, "create");
      await tx.update(o).set({ clientId: row.id, siteId: null, version: version + 1, updatedAt: iso() })
        .where(eq(o.id, id));
      await log(tx, "opportunity", id, staffId, "update", "새 거래처 연결 · " + publicLabel(name));
      return { id: row.id, candidates: [] };
    });
  }
  async tasks(f: TaskFilter, options: { today?: string; offset?: number; limit?: number } = {}) {
    const query = this.db.select({
      id: t.id,
      entity: t.entity,
      entityId: t.entityId,
      assignedTo: t.assignedTo,
      body: t.body,
      version: t.version,
      dueOn: t.dueOn,
      completedAt: t.completedAt,
      staffName: staff.name,
      contractId: contractEvents.contractId,
      eventKey: t.eventKey,
      targetName: sql<string>`coalesce(${o.title},${clients.name},${sites.name})`,
    })
      .from(t).innerJoin(staff, eq(staff.id, t.assignedTo))
      .leftJoin(contractEvents,eq(contractEvents.taskId,t.id))
      .leftJoin(o, and(eq(t.entity, "opportunity"), eq(o.id, t.entityId)))
      .leftJoin(clients, and(eq(t.entity, "client"), eq(clients.id, t.entityId)))
      .leftJoin(sites, and(eq(t.entity, "site"), eq(sites.id, t.entityId)))
      .where(
        and(
          isNull(t.archivedAt),
          or(isNull(o.id), ne(o.stage, "lost"), isNotNull(t.completedAt)),
          or(isNotNull(o.id), isNotNull(clients.id), isNotNull(sites.id)),
          isNull(o.archivedAt),
          or(isNull(clients.archivedAt), eq(contractEvents.event, "sync_failure")),
          isNull(sites.archivedAt),
          f.entity && eq(t.entity, f.entity),
          f.entityId ? eq(t.entityId, f.entityId) : undefined,
          f.assignedTo ? eq(t.assignedTo, f.assignedTo) : undefined,
          f.status === "done"
            ? isNotNull(t.completedAt)
            : f.status === "open"
            ? isNull(t.completedAt)
            : undefined,
          f.from ? gte(t.dueOn, f.from) : undefined,
          f.to ? lte(t.dueOn, f.to) : undefined,
          options.today ? lte(t.dueOn, options.today) : undefined,
        ),
      )
      .orderBy(t.dueOn, t.id).offset(options.offset ?? 0).$dynamic();
    const rows = options.limit === undefined ? await query : await query.limit(options.limit);
    return rows.map(({ eventKey, ...row }) => {
      const visitId = eventKey?.match(/^visit\/([0-9a-f-]{36})\/reschedule$/i)?.[1];
      return visitId ? { ...row, visitId, targetName: "방문 재조정 필요", body: "방문 재조정 필요" } : { ...row, visitId: null };
    });
  }
  async today(assignedTo: string | undefined, now = new Date()) {
    const day = seoulDay(now), items = await this.tasks({ assignedTo, status: "open" }, { today: day });
    return { day, overdue: items.filter((t) => t.dueOn < day), today: items.filter((t) => t.dueOn === day) };
  }
  async reassignments() {
    return this.db.select({ id: o.id, title: o.title }).from(o).innerJoin(staff, eq(o.assignedTo, staff.id))
      .where(and(isNull(o.archivedAt), eq(staff.active, false))).orderBy(o.id);
  }
  schedule(staffId: string, input: NewTask, slackUser?: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, false, slackUser);
      return addTask(tx, staffId, input);
    });
  }
  changeTask(
    id: string,
    staffId: string,
    input: z.infer<typeof editTask> | z.infer<typeof finishTask>,
    complete: boolean,
  ) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const [subject] = await tx.select({ entity: t.entity, entityId: t.entityId }).from(t).where(eq(t.id, id));
      if (!subject) throw missing();
      // 단계 변경과 동일하게 대상 → 할 일 순서로 잠근다.
      await target(tx, subject.entity, subject.entityId);
      const [row] = await tx.select().from(t).where(eq(t.id, id)).for("update");
      if (!row) throw missing();
      if (row.completedAt || row.archivedAt || row.version !== input.expectedVersion) throw conflict();
      if (row.eventKey?.endsWith("/reschedule") && "assignedTo" in input && input.assignedTo !== row.assignedTo) {
        throw conflict("방문 상세에서 담당을 변경해 주세요.");
      }
      const patch = { updatedAt: iso(), version: row.version + 1 };
      if (complete) {
        await tx.update(t).set({ ...patch, completedBy: staffId, completedAt: iso() }).where(eq(t.id, id));
        if ("followUp" in input && input.followUp) {
          await addTask(tx, staffId, { ...input.followUp, entity: row.entity, entityId: row.entityId });
        }
      } else {
        if (!("dueOn" in input && input.dueOn) && !("assignedTo" in input && input.assignedTo)) {
          throw new ErpStoreError(400, "기한 또는 담당자를 입력해 주세요.");
        }
        if ("assignedTo" in input && input.assignedTo) await actor(tx, input.assignedTo);
        await tx.update(t).set({
          ...patch,
          ...("dueOn" in input && { dueOn: input.dueOn }),
          ...("assignedTo" in input && { assignedTo: input.assignedTo }),
        }).where(eq(t.id, id));
      }
      const note = complete ? "할 일 완료" : "할 일 기한·담당 변경";
      await log(tx, "task", id, staffId, "update", note);
      await log(tx, row.entity, row.entityId, staffId, "update", note);
      return { id };
    });
  }
  async toolRows(
    tool: "find_opportunities" | "find_tasks",
    q: string | undefined,
    offset: number,
    limit: number,
  ) {
    if (tool === "find_opportunities") {
      const rows = await this.cards(opportunitiesFilter.parse({ q }), offset, limit + 1);
      return {
        hasMore: rows.length > limit,
        items: rows.slice(0, limit).map((r) => ({
          id: r.id,
          title: publicText(r.title),
          stage: r.stage,
          client: r.clientName === null ? null : publicLabel(r.clientName),
          staff: publicLabel(r.staffName),
          expectedWon: r.expectedWon,
          version: r.version,
          nextDue: r.nextTask?.dueOn ?? null,
        })),
      };
    }
    const rows = await this.tasks({ status: "open" }, { offset, limit: limit + 1 });
    return {
      hasMore: rows.length > limit,
      items: rows.slice(0, limit).map((r) => ({
        id: r.id,
        entity: r.visitId ? "visit" : r.entity,
        entityId: r.visitId ?? r.entityId,
        target: publicLabel(r.targetName),
        body: publicText(r.body),
        staff: publicLabel(r.staffName),
        dueOn: r.dueOn,
      })),
    };
  }
  async intake(source: Source, id: string, deadline?: number) {
    return this.db.transaction(async (tx) => {
      if (deadline !== undefined) await limitIntakeQuery(tx, deadline);
      const [settings] = await tx.select().from(erpCrmIntake).where(eq(erpCrmIntake.id, 1));
      if (!settings) return;
      const table = source === "booking" ? bookings : b2bProposals;
      const [row] = await tx.select({
        id: table.id,
        created: table.createdAt,
        email: table.email,
        phone: table.phone,
        contact: source === "booking" ? bookings.name : b2bProposals.contactName,
        label: source === "booking" ? bookings.name : b2bProposals.companyName,
      }).from(table).where(eq(table.id, id));
      if (!row || row.created.getTime() < Date.parse(settings.activeFrom)) return;
      const [owner] = await tx.select({ id: staff.id }).from(staff).where(
        and(eq(staff.role, "owner"), eq(staff.active, true), isNull(staff.archivedAt)),
      ).orderBy(staff.id).limit(1).for("share");
      if (!owner) throw conflict("접수 기회를 맡을 활성 대표가 없습니다.");
      const legible = (s: string) => {
        const result = recordNameInput.pipe(safeNote).safeParse(s);
        return result.success ? result.data : null;
      };
      const title = [legible(row.label)?.slice(0, 175), opportunitySourceLabels[source]].filter(Boolean).join(
        " · ",
      );
      const safeEmail = zEmail(cleanErpText(row.email)), phone = cleanErpText(row.phone);
      const [saved] = await tx.insert(o).values({
        source,
        sourceId: id,
        createdAt: row.created.toISOString(),
        title,
        assignedTo: owner.id,
        contactName: legible(row.contact)?.slice(0, 100) ?? null,
        contactEmail: safeEmail,
        contactPhone: /^\+?[\d() .-]{3,30}$/.test(phone) ? phone : null,
      })
        .onConflictDoNothing({ target: [o.source, o.sourceId] }).returning({ id: o.id });
      if (saved) await log(tx, "opportunity", saved.id, null, "import", opportunitySourceLabels[source]);
    });
  }
  async reconcile(deadline = Date.now() + 20_000) {
    const report = { attempted: 0, failed: 0, failedSources: 0, timedOut: false };
    const sources = ["booking", "b2b"] as const;
    const batches = await Promise.all(sources.map(async (source) => {
      if (Date.now() >= deadline) return [];
      try {
        return await this.db.transaction(async (tx) => {
          await limitIntakeQuery(tx, deadline);
          const [settings] = await tx.select().from(erpCrmIntake).where(eq(erpCrmIntake.id, 1));
          if (!settings) return [];
          const table = source === "booking" ? bookings : b2bProposals;
          return tx.select({ id: table.id }).from(table)
            .leftJoin(o, and(eq(o.source, source), eq(o.sourceId, table.id)))
            .where(and(gte(table.createdAt, new Date(settings.activeFrom)), isNull(o.id)))
            .orderBy(table.createdAt, table.id).limit(200);
        });
      } catch (error) {
        report.failedSources++;
        console.warn("[CRM 접수 목록]", source, intakeError(error));
        return [];
      }
    }));
    // 긴 예약 목록이나 한 건의 실패 때문에 B2B 접수가 밀리지 않게 번갈아 처리한다.
    for (let i = 0; i < Math.max(...batches.map(batch => batch.length)); i++) {
      for (let j = 0; j < sources.length; j++) {
        const source = sources[j];
        if (Date.now() >= deadline) return { ...report, timedOut: true };
        const row = batches[j][i];
        if (!row) continue;
        report.attempted++;
        try {
          await this.intake(source, row.id, deadline);
        } catch (error) {
          report.failed++;
          console.warn("[CRM 접수 대조]", source, intakeError(error));
        }
      }
    }
    return { ...report, timedOut: Date.now() >= deadline };
  }
  async export(
    staffId: string,
    kind: "opportunities" | "tasks",
    filter: Filter | TaskFilter,
    write: (chunk: string) => void,
  ) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const scoped = new CrmService(tx as unknown as BillingDb);
      write(
        "\uFEFF" + csvLine(
          kind === "tasks"
            ? ["대상", "할 일", "담당", "기한", "상태"]
            : ["기회", "거래처", "단계", "담당", "예상 금액", "출처", "다음 할 일", "기한"],
        ),
      );
      for (let offset = 0;; offset += 250) {
        const rows = kind === "opportunities"
          ? (await scoped.cards(filter as Filter, offset, 250)).map(
            (r) => [
              publicText(r.title),
              r.clientName && publicLabel(r.clientName),
              opportunityStageLabels[r.stage],
              publicLabel(r.staffName),
              r.expectedWon,
              opportunitySourceLabels[r.source],
              r.nextTask && publicText(r.nextTask.body),
              r.nextTask?.dueOn ?? null,
            ],
          )
          : (await scoped.tasks(filter as TaskFilter, { offset, limit: 250 })).map(
            (r) => [
              publicLabel(r.targetName),
              publicText(r.body),
              publicLabel(r.staffName),
              r.dueOn,
              r.completedAt ? "완료" : "예정",
            ],
          );
        write(rows.map(csvLine).join(""));
        if (rows.length < 250) break;
      }
      await tx.insert(erpActivity).values({
        entity: kind === "tasks" ? "task" : "opportunity",
        staffId,
        action: "read",
        note: "목록 CSV 내보내기",
      });
    }, { isolationLevel: "repeatable read" });
  }
}
function zEmail(value: string) {
  return newOpportunity.shape.contactEmail.safeParse(value).success ? value : null;
}

export async function acknowledgeIntake<T extends { id: string }>(
  source: Source,
  saved: T,
  notify: (row: T) => Promise<unknown>,
  confirm: (row: T) => Promise<unknown>,
  intake?: (source: Source, id: string) => Promise<void>,
) {
  // 원접수는 이미 저장됐다. 응답 뒤 중단되더라도 09시 대조가 같은 원본 ID로 복구한다.
  if (intake) {
    void Promise.resolve().then(() => intake(source, saved.id)).catch((error) =>
      console.warn("[접수]", source, "CRM 대조 대기", intakeError(error))
    );
  }
  const results = await Promise.allSettled(
    [notify, confirm].map((send) => Promise.resolve().then(() => send(saved))),
  );
  results.forEach((result, i) => {
    if (result.status === "rejected") {
      console.warn("[접수]", source, ["담당자 알림 메일 실패", "고객 확인 메일 실패"][i], intakeError(result.reason));
    }
  });
  return saved;
}
