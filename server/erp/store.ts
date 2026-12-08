import { Costs } from "./costs";
import { Surveys } from "./surveys";
import { ServiceRequests } from "./service-requests";
import { VisitExtras } from "./visit-extras";
import { VisitReports } from "./visit-reports";
import { ReportSending } from "./visit-report-send";
import {VisitGeneration} from "./visit-generation";
import {VisitService} from "./visits";
import {VisitReminders} from "./visit-reminders";
import { DriveService } from "./drive";
import { SubscriptionService } from "./subscriptions";
import { closeSalesSigning, SigningService } from "./sign-service";
import {QuoteService} from "./quotes";
import {erpQuotes} from "../../shared/erp-schema";
import {CrmService} from "./crm";
import {erpOpportunities,erpTasks} from "../../shared/erp-schema";
import { writeUnit, type WriteUnit } from "./mcp/write-store";
import { PaypleBalance } from "./payple-balance";
import { PaypleWithdrawals } from "./payple-withdrawals";
import { PaymentService } from "./payment-ledger";
import { BankStore } from "./bank-store";
import { BillingService } from "./billing-service";
import { invalidateMasterBills, invalidateOwnerBills } from "./billing-records";
import { ErpStoreError } from "./error";
export { ErpStoreError } from "./error";
import { and, arrayContains, asc, count, desc, eq, getTableColumns, gt, ilike, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { listBills, billDetail, botBills } from "./bill-reads";
import { sessions } from "../../shared/schema";
import type { db as appDb } from "../db";
import { erpBankImports, erpBills, erpActivity, erpChannels, erpClients, erpSites, erpStaff } from "../../shared/erp-schema";
import type { ActivityChanges, ActivityEntry, BotChannel, BotClient, BotClientSummary, BotList, ClientDetail, ErpChannel, ErpClient, ErpSite, ErpStaff, StaffOption } from "../../shared/erp-schema";
import { channelPurposes, clientCategories, clientStatuses, paymentProviders, visitCycles } from "../../shared/erp-options";
import { containsAccountInField, containsPasswordAssignment, botNote,publicText,publicLabel } from "../../shared/erp-validation";
import { failedLoginState, temporarilyLocked, verifyPassword } from "./auth";

const commonQuery = z.object({
  q: z.string().trim().max(160).optional(),
  archived: z.enum(["true", "false"]).default("false"),
  sort: z.enum(["name", "name_desc", "updated"]).default("name"),
});
export const clientsQuery = commonQuery.extend({
  status: z.enum(clientStatuses).optional(), category: z.enum(clientCategories).optional(),
  group: z.enum(["status", "category", "categories", "billingMethod"]).optional(),
}).strict();
export const channelsQuery = commonQuery.extend({
  purpose: z.enum(channelPurposes).optional(), pg: z.enum(paymentProviders).optional(),
  group: z.enum(["purpose", "pg", "platform", "settlementBank"]).optional(),
}).strict();
type ClientsQuery = z.infer<typeof clientsQuery>;
type ChannelsQuery = z.infer<typeof channelsQuery>;
type StaffData = Pick<ErpStaff, "role" | "name" | "login"> & Partial<Pick<ErpStaff, "slackUserId">>;
type StaffEdit = Partial<Pick<ErpStaff, "name" | "role" | "active" | "slackUserId">>;
type InternalField = "id" | "createdAt" | "updatedAt" | "archivedAt" | "sourceId";
type RecordWrite =
  | { entity: "client"; data: Omit<typeof erpClients.$inferInsert, InternalField> }
  | { entity: "site"; data: Omit<typeof erpSites.$inferInsert, InternalField> }
  | { entity: "channel"; data: Omit<typeof erpChannels.$inferInsert, InternalField> };
type RecordPatch =
  | { entity: "client"; data: Partial<Extract<RecordWrite, { entity: "client" }>["data"]> }
  | { entity: "site"; data: Partial<Omit<Extract<RecordWrite, { entity: "site" }>["data"], "clientId">> }
  | { entity: "channel"; data: Partial<Extract<RecordWrite, { entity: "channel" }>["data"]> };
export type BusinessEntity = RecordWrite["entity"];
type Entity = Exclude<ActivityEntry["entity"], "cost" | "service_request" | "visit_survey" | "visit" | "site_asset" | "visit_rule" | "closed_day" | "visit_extra" | "approval" | "bank_import" | "bank_transaction" | "payment_settings">;
type ErpRecord = ErpClient | ErpChannel | ErpSite;

export type WriteActor = string | { staffId: string; slackUserId: string; expected?: Record<string, unknown> };
type ReadPage = {offset: number; limit: number};
export interface ErpStore {
  costs: Costs;
  extras: VisitExtras;
  reports: VisitReports;
  surveys:Surveys;
  requests:ServiceRequests;
  reportSending:ReportSending;
  drive: DriveService;
  subscriptions: SubscriptionService;
  signing: SigningService;
  quotes: QuoteService;
  visitGeneration: VisitGeneration;
  visits: VisitService;
  visitReminders: VisitReminders;
  crm: CrmService;
  withMcpWrite<T>(work: (unit: WriteUnit) => Promise<T>): Promise<T>;
  withMcpSnapshot<T>(read: (store:ErpStore)=>Promise<T>): Promise<T>;
  payple: PaypleBalance;
  withdrawals: PaypleWithdrawals;
  payments: PaymentService;
  bank: BankStore;
  billing: BillingService;
  listBills(query: Parameters<typeof listBills>[1]): ReturnType<typeof listBills>;
  billDetail(id: string): Promise<NonNullable<Awaited<ReturnType<typeof billDetail>>>>;
  botBills(query: Parameters<typeof botBills>[1], staffId?: string, offset?: number): ReturnType<typeof botBills>;
  linkedStaff(slackUserId: string): Promise<ErpStaff | undefined>;
  getStaff(id: string): Promise<ErpStaff | undefined>;
  authenticate(login: string, password: string, ip: string | null): Promise<ErpStaff | undefined>;
  changePassword(id: string, current: string, newHash: string, currentSession: string): Promise<void>;
  listStaff(): Promise<ErpStaff[]>;
  staffOptions(): Promise<StaffOption[]>;
  createStaff(input: StaffData, hash: string, actor: string): Promise<ErpStaff>;
  updateStaff(id: string, patch: StaffEdit, actor: string): Promise<ErpStaff>;
  resetPassword(id: string, hash: string, actor: string): Promise<ErpStaff>;
  listClients(query: ClientsQuery): Promise<ErpClient[]>;
  listChannels(query: ChannelsQuery): Promise<ErpChannel[]>;
  clientDetail(id: string): Promise<ClientDetail>;
  getRecord(entity: BusinessEntity, id: string): Promise<ErpRecord>;
  createRecord(input: RecordWrite, actor: WriteActor): Promise<ErpRecord>;
  updateRecord(id: string, input: RecordPatch, actor: WriteActor): Promise<ErpRecord>;
  archiveRecord(entity: BusinessEntity, id: string, archived: boolean, actor: WriteActor): Promise<ErpRecord>;
  activity(entity: Entity | "bank_import", id: string): Promise<ActivityEntry[]>;
  note(entity: Exclude<Entity, "auth">, id: string, note: string, actor: WriteActor): Promise<void>;
  botSites(name: string | undefined, clientId: string | undefined, page: ReadPage): ReturnType<DrizzleErpStore["botSites"]>;
  botClients(q: string, page?: ReadPage): Promise<BotList<BotClient>>;
  botClientSummary(): Promise<BotClientSummary>;
  botChannels(page?: ReadPage, site?: string): Promise<BotList<BotChannel>>;
}

function requireRow<T>(row: T | undefined): T {
  if (!row) throw new ErpStoreError(404, "항목을 찾을 수 없습니다.");
  return row;
}
const entityTables = { quote:erpQuotes, opportunity:erpOpportunities, task:erpTasks, bill: erpBills, client: erpClients, channel: erpChannels, site: erpSites, staff: erpStaff, auth: erpStaff };
const publicStaff = { id: erpStaff.id, name: erpStaff.name, role: erpStaff.role, login: erpStaff.login, active: erpStaff.active, lastLoginAt: erpStaff.lastLoginAt, slackUserId: erpStaff.slackUserId };
const botClient = {
  name: erpClients.name, legalName: erpClients.legalName, businessNumber: erpClients.businessNumber, representative: erpClients.representative,
  businessType: erpClients.businessType, businessItem: erpClients.businessItem, invoiceEmail: erpClients.invoiceEmail,
  status: erpClients.status, categories: erpClients.categories, billingMethod: erpClients.billingMethod, monthlyFee: erpClients.monthlyFee,
  payerNames: erpClients.payerNames, contactPerson: erpClients.contactPerson, phone: erpClients.phone, email: erpClients.email,
  address: erpClients.address, ownerStaffName: erpStaff.name, memo: erpClients.memo, ownerStaffId: erpClients.ownerStaffId,
};
const botSite = {
  id: erpSites.id, name: erpSites.name, address: erpSites.address, visitCycle: erpSites.visitCycle, preContact: erpSites.preContact,
  accessNotes: erpSites.accessNotes, careNotes: erpSites.careNotes, contactPerson: erpSites.contactPerson, phone: erpSites.phone,
};
const activeClientSite = and(eq(erpSites.clientId, erpClients.id), isNull(erpSites.archivedAt));
function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map(key => [key, 0])) as Record<K, number>;
}
const botChannel = {
  id: erpChannels.id, site: erpChannels.site, url: erpChannels.url, purpose: erpChannels.purpose, platform: erpChannels.platform,
  pg: erpChannels.pg, paymentMethods: erpChannels.paymentMethods, fee: erpChannels.fee, settlementCycle: erpChannels.settlementCycle,
  settlementBank: erpChannels.settlementBank, settlementAccountAlias: erpChannels.settlementAccountAlias, refundMethod: erpChannels.refundMethod,
  pgSupport: erpChannels.pgSupport, pgAdminUrl: erpChannels.pgAdminUrl, siteAdminUrl: erpChannels.siteAdminUrl,
  memo: erpChannels.memo, ownerStaffId: erpChannels.ownerStaffId,
};

const pattern = (s: string) => "%" + s.replace(/[\\%_]/g, "\\$&") + "%";
export function clientConditions(query: ClientsQuery) {
  const t = erpClients;
  const q = query.q;
  const businessQuery = q?.replace(/[\s-]/g, "");
  return and(
    query.archived === "true" ? isNotNull(t.archivedAt) : isNull(t.archivedAt),
    query.status && eq(t.status, query.status), query.category && arrayContains(t.categories, [query.category]),
    q ? or(...[t.name, t.legalName, t.payerNames, t.contactPerson, erpStaff.name].map(col => ilike(col, pattern(q))),
      businessQuery ? ilike(t.businessNumber, pattern(businessQuery)) : undefined) : undefined,
  );
}
export function channelConditions(query: ChannelsQuery) {
  const t = erpChannels;
  const search = query.q && pattern(query.q);
  return and(query.archived === "true" ? isNotNull(t.archivedAt) : isNull(t.archivedAt),
    query.purpose && eq(t.purpose, query.purpose), query.pg && arrayContains(t.pg, [query.pg]),
    search ? or(...[t.site, t.url, t.purpose, t.platform, t.settlementBank].map(col => ilike(col, search)),
      sql`exists (select 1 from unnest(${t.pg}) as provider(name) where provider.name ilike ${search})`) : undefined);
}

const ignoredDiffFields = new Set(["id", "sourceId", "createdAt", "updatedAt", "archivedAt", "passwordHash", "failedLogins", "lockedUntil", "lastLoginAt"]);
function auditValue(key: string, value: unknown): unknown {
  if (typeof value === "string" && (containsAccountInField(key, value) || containsPasswordAssignment(value))) return "가림";
  return value ?? null;
}
// Historical activity rows may still contain values written before redaction.
function redactClientIdentifiers(changes: ActivityChanges): ActivityChanges {
  for (const field of ["businessNumber", "invoiceEmail"]) {
    if (Object.hasOwn(changes, field)) changes[field] = [null, "변경됨"];
  }
  return changes;
}
export function activityDiff(before: object, after: object): ActivityChanges {
  const oldValues: Record<string, unknown> = { ...before };
  const changes: ActivityChanges = {};
  for (const [key, value] of Object.entries(after)) {
    if (ignoredDiffFields.has(key) || /password|비밀번호/i.test(key)) continue;
    if (JSON.stringify(oldValues[key]) !== JSON.stringify(value)) {
      changes[key] = [auditValue(key, oldValues[key]), auditValue(key, value)];
    }
  }
  return redactClientIdentifiers(changes);
}

type Database = typeof appDb;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
const linkedStaffCondition = (user: string) => and(eq(erpStaff.slackUserId, user), eq(erpStaff.active, true),
  or(isNull(erpStaff.lockedUntil), sql`${erpStaff.lockedUntil} <= statement_timestamp()`));

async function requireRecordActor(tx: Tx, actor: WriteActor) {
  if (typeof actor === "string") return actor;
  // Keep unlink, deactivation and a concurrent login lock ordered with the actual write.
  const [staff] = await tx.select({ id: erpStaff.id }).from(erpStaff)
    .where(and(eq(erpStaff.id, actor.staffId), linkedStaffCondition(actor.slackUserId))).for("share");
  if (!staff) throw new ErpStoreError(403, "사용 가능한 ERP 직원 연결이 필요합니다.");
  return staff.id;
}
async function audit(tx: Tx, entity: Entity, entityId: string | null, action: ActivityEntry["action"], actor: WriteActor | null,
  extra: Pick<typeof erpActivity.$inferInsert, "ip" | "note" | "changes"> = {}) {
  // A writer may have been waiting on an import's row lock since the start of its transaction.
  const viaSlack = actor !== null && typeof actor === "object";
  const staffId = viaSlack ? actor.staffId : actor;
  const note = viaSlack ? ["via: slack", extra.note].filter(Boolean).join("\n") : extra.note;
  await tx.insert(erpActivity).values({ entity, entityId, action, staffId, ...extra, note, createdAt: sql`clock_timestamp()` });
}
// Preserve the homepage identity while revoking the employee’s ERP and Claude sessions.
async function revokeSessions(tx: Tx, id: string, keep?: string) {
  await tx.execute(sql`UPDATE erp_mcp_connections SET revoked_at=now() WHERE staff_id=${id} AND revoked_at IS NULL`);
  await tx.update(sessions).set({ sess: sql`(${sessions.sess}::jsonb - 'erpStaffId' - 'erpAt')` })
    .where(and(sql`${sessions.sess}->>'erpStaffId' = ${id}`, keep ? ne(sessions.sid, keep) : undefined));
}
async function ownerLock(tx: Tx, actor: string) {
  // Serialize role and password administration, including concurrent removal of the last owner.
  await tx.execute(sql`select pg_advisory_xact_lock(1895217491)`);
  const [current] = await tx.select(publicStaff).from(erpStaff).where(eq(erpStaff.id, actor)).for("update");
  if (!current?.active || current.role !== "owner") throw new ErpStoreError(403, "대표만 이용할 수 있습니다.");
}
const nowIso = () => new Date().toISOString();
const dummyHash = "scrypt:" + "0".repeat(32) + ":" + "0".repeat(128);

export class DrizzleErpStore implements ErpStore {
  readonly costs: Costs;
  readonly extras: VisitExtras;
  readonly reports:VisitReports;
  readonly requests:ServiceRequests;
  readonly surveys:Surveys;
  readonly reportSending:ReportSending;
  readonly drive: DriveService;
  readonly subscriptions: SubscriptionService;
  readonly signing: SigningService;
  readonly quotes: QuoteService;
  readonly visitGeneration: VisitGeneration;
  readonly visits: VisitService;
  readonly visitReminders: VisitReminders;
  readonly crm: CrmService;
  readonly payple: PaypleBalance;
  readonly withdrawals: PaypleWithdrawals;
  readonly payments: PaymentService;
  readonly bank: BankStore;
  readonly billing: BillingService;
  constructor(private readonly db: Database, private readonly checkPassword = verifyPassword) {
    this.costs = new Costs(db);
    this.drive = new DriveService(db);
    this.reports=new VisitReports(db,undefined,this.drive);
    this.surveys=new Surveys(db);
    this.requests=new ServiceRequests(db);
    this.reportSending=new ReportSending(db,undefined,undefined,this.surveys);
    this.subscriptions = new SubscriptionService(db);
    this.signing=new SigningService(db);
    this.quotes = new QuoteService(db);
    this.visits=new VisitService(db);
    this.visitGeneration=new VisitGeneration(db);
    this.visitReminders=new VisitReminders(db);
    this.crm = new CrmService(db);
    this.payple = new PaypleBalance(db);
    this.withdrawals = new PaypleWithdrawals(db);
    this.payments = new PaymentService(db);
    this.bank = new BankStore(db);
    this.billing = new BillingService(db);
    this.extras = new VisitExtras(db, this.billing);
  }
  withMcpWrite<T>(work: (unit: WriteUnit) => Promise<T>): Promise<T> {
    return this.db.transaction(async tx => {
      await tx.execute(sql`set local statement_timeout = '8s'`);
      const scoped = new DrizzleErpStore(Object.assign(tx, { $client: this.db.$client }));
      return work(writeUnit(tx, scoped));
    });
  }
  withMcpSnapshot<T>(read: (store:ErpStore)=>Promise<T>): Promise<T> {
    return this.db.transaction(async tx=>{
      await tx.execute(sql`set local statement_timeout = '8s'`);
      // Existing payment/Payple transaction calls become savepoints inside this read-only snapshot.
      const scoped = Object.assign(tx, {$client:this.db.$client});
      return read(new DrizzleErpStore(scoped));
    },{accessMode:"read only",isolationLevel:"repeatable read"});
  }
  listBills(query: Parameters<typeof listBills>[1]) { return listBills(this.db,query); }
  async billDetail(id: string) { return requireRow(await billDetail(this.db,id)); }
  botBills(query: Parameters<typeof botBills>[1], staffId?: string, offset = 0) {
    return botBills(this.db,query,offset).then(async result => {
      if (staffId) await this.db.insert(erpActivity).values({entity:"bill",action:"read",staffId,note:"find_bills · " + result.items.length + "건"});
      return result;
    });
  }
  async getStaff(id: string) { return (await this.db.select(publicStaff).from(erpStaff).where(eq(erpStaff.id, id)))[0]; }
  async linkedStaff(user: string) {
    return (await this.db.select(publicStaff).from(erpStaff).where(linkedStaffCondition(user)))[0];
  }
  listStaff() { return this.db.select(publicStaff).from(erpStaff).orderBy(asc(erpStaff.name), asc(erpStaff.login)); }
  staffOptions() {
    return this.db.select({ id: erpStaff.id, name: erpStaff.name }).from(erpStaff)
      .where(eq(erpStaff.active, true)).orderBy(asc(erpStaff.name), asc(erpStaff.id));
  }
  authenticate(login: string, password: string, ip: string | null) {
    return this.db.transaction(async tx => {
      // Hold this per-IP lock through the attempt and audit commit across every app instance.
      // Missing IPs share a bucket, so a malformed proxy address cannot bypass the limit.
      await tx.execute(sql`select pg_advisory_xact_lock(1895217492, hashtext(${ip ?? "unknown"}))`);
      const [recent] = await tx.select({ failures: count() }).from(erpActivity).where(and(
        ip ? eq(erpActivity.ip, ip) : isNull(erpActivity.ip),
        eq(erpActivity.action, "login_failed"),
        gt(erpActivity.createdAt, sql`statement_timestamp() - interval '15 minutes'`),
      ));
      if (recent.failures >= 20) throw new ErpStoreError(429, "잠시 뒤 다시 시도해 주세요");
      const [staff] = await tx.select().from(erpStaff).where(eq(erpStaff.login, login)).for("update");
      const now = new Date();
      const locked = staff && temporarilyLocked(staff.lockedUntil, now);
      const matches = await this.checkPassword(password, staff?.active && !locked ? staff.passwordHash : dummyHash);
      if (!staff?.active || locked || !matches) {
        if (staff?.active && !locked) {
          await tx.update(erpStaff).set({ ...failedLoginState(staff.failedLogins, staff.lockedUntil, now), updatedAt: now.toISOString() }).where(eq(erpStaff.id, staff.id));
        }
        await audit(tx, "auth", staff?.id ?? null, "login_failed", null, { ip });
        return undefined; // Commit the attempt even though the HTTP request will return 401.
      }
      const [updated] = await tx.update(erpStaff)
        .set({ lastLoginAt: now.toISOString(), updatedAt: now.toISOString(), lockedUntil: null, failedLogins: 0 })
        .where(eq(erpStaff.id, staff.id)).returning(publicStaff);
      await audit(tx, "auth", staff.id, "login", staff.id, { ip });
      return updated;
    }, { isolationLevel: "read committed" });
  }
  unlockStaff(login: string) {
    return this.db.transaction(async tx => {
      const [staff] = await tx.update(erpStaff).set({ failedLogins: 0, lockedUntil: null, updatedAt: nowIso() })
        .where(eq(erpStaff.login, login)).returning({ id: erpStaff.id });
      if (!staff) return false;
      await audit(tx, "staff", staff.id, "unlock", null);
      return true;
    });
  }
  changePassword(id: string, current: string, newHash: string, currentSession: string) {
    return this.db.transaction(async tx => {
      const [staff] = await tx.select().from(erpStaff).where(eq(erpStaff.id, id)).for("update");
      if (!staff?.active || !await this.checkPassword(current, staff.passwordHash)) {
        throw new ErpStoreError(400, "현재 비밀번호를 확인해 주세요.", { currentPassword: "현재 비밀번호가 일치하지 않습니다." });
      }
      await tx.update(erpStaff).set({ passwordHash: newHash, failedLogins: 0, lockedUntil: null, updatedAt: nowIso() }).where(eq(erpStaff.id, id));
      await revokeSessions(tx, id, currentSession);
      await audit(tx, "staff", id, "password", id);
    });
  }
  createStaff(input: StaffData, hash: string, actor: string) {
    return this.db.transaction(async tx => {
      await ownerLock(tx, actor);
      const [staff] = await tx.insert(erpStaff).values({ ...input, passwordHash: hash })
        .onConflictDoNothing({ target: erpStaff.login }).returning(publicStaff);
      if (!staff) throw new ErpStoreError(409, "이미 사용 중인 아이디입니다.", { login: "다른 아이디를 입력해 주세요." });
      await audit(tx, "staff", staff.id, "create", actor);
      return staff;
    });
  }
  updateStaff(id: string, patch: StaffEdit, actor: string) {
    return this.db.transaction(async tx => {
      await ownerLock(tx, actor);
      const [staff] = await tx.select(publicStaff).from(erpStaff).where(eq(erpStaff.id, id)).for("update");
      requireRow(staff);
      if (staff.active && staff.role === "owner" && (patch.role === "member" || patch.active === false)) {
        const owners = await tx.select({ id: erpStaff.id }).from(erpStaff).where(and(eq(erpStaff.active, true), eq(erpStaff.role, "owner"))).limit(2);
        if (owners.length < 2) throw new ErpStoreError(409, "활성 대표 계정이 한 개 이상 필요합니다.");
      }
      const changes = activityDiff(staff, patch);
      if (!Object.keys(changes).length) return staff;
      const [updated] = await tx.update(erpStaff).set({ ...patch, updatedAt: nowIso() }).where(eq(erpStaff.id, id)).returning(publicStaff);
      if (staff.role === "owner" && (updated.role !== "owner" || !updated.active)) await invalidateOwnerBills(tx, id, actor);
      if (patch.active === false) await revokeSessions(tx, id);
      await audit(tx, "staff", id, "update", actor, { changes });
      return updated;
    });
  }
  resetPassword(id: string, hash: string, actor: string) {
    return this.db.transaction(async tx => {
      await ownerLock(tx, actor);
      const [staff] = await tx.update(erpStaff).set({ passwordHash: hash, failedLogins: 0, lockedUntil: null, updatedAt: nowIso() })
        .where(eq(erpStaff.id, id)).returning(publicStaff);
      requireRow(staff);
      await revokeSessions(tx, id);
      await audit(tx, "staff", id, "password", actor);
      return staff;
    });
  }

  listClients(query: ClientsQuery) {
    const t = erpClients;
    const order = query.sort === "updated" ? desc(t.updatedAt) : query.sort === "name_desc" ? desc(t.name) : asc(t.name);
    return this.db.select(getTableColumns(t)).from(t).leftJoin(erpStaff, eq(erpStaff.id, t.ownerStaffId))
      .where(clientConditions(query)).orderBy(order, asc(t.id));
  }
  listChannels(query: ChannelsQuery) {
    const t = erpChannels;
    const order = query.sort === "updated" ? desc(t.updatedAt) : query.sort === "name_desc" ? desc(t.site) : asc(t.site);
    return this.db.select().from(t).where(channelConditions(query)).orderBy(order, asc(t.id));
  }
  async clientDetail(id: string) {
    const [client] = await this.db.select().from(erpClients).where(eq(erpClients.id, id));
    requireRow(client);
    const sites = await this.db.select().from(erpSites).where(eq(erpSites.clientId, id)).orderBy(asc(erpSites.name), asc(erpSites.id));
    return { ...client, sites, siteCount: sites.filter(site => !site.archivedAt).length };
  }
  async getRecord(entity: BusinessEntity, id: string) {
    const table = entityTables[entity];
    return requireRow((await this.db.select().from(table).where(eq(table.id, id)))[0]);
  }
  createRecord(input: RecordWrite, actor: WriteActor) {
    return this.db.transaction(async tx => {
      await requireRecordActor(tx, actor);
      let row: ErpRecord;
      switch (input.entity) {
        case "client": [row] = await tx.insert(erpClients).values(input.data).returning(); break;
        case "channel": [row] = await tx.insert(erpChannels).values(input.data).returning(); break;
        case "site": [row] = await tx.insert(erpSites).values(input.data).returning(); break;
      }
      await audit(tx, input.entity, row.id, "create", actor);
      return row;
    });
  }
  updateRecord(id: string, input: RecordPatch, actor: WriteActor) {
    return this.db.transaction(async tx => {
      await requireRecordActor(tx, actor);
      const table = entityTables[input.entity];
      const [old] = await tx.select().from(table).where(eq(table.id, id)).for("update");
      requireRow(old);
      if (old.archivedAt) throw new ErpStoreError(409, "보관된 항목입니다. 먼저 되살려 주세요");
      if (typeof actor !== "string") {
        const previous: Record<string, unknown> = old;
        for (const [key, value] of Object.entries(input.data)) {
          if (actor.expected && JSON.stringify(previous[key]) !== JSON.stringify(actor.expected[key])) {
            throw new ErpStoreError(409, "조회 후 내용이 변경되었습니다. 다시 조회해 주세요.");
          }
          if (key === "memo") {
            const prefix = previous.memo ? previous.memo + "\n" : "";
            if (!actor.expected || typeof value !== "string" || !value.startsWith(prefix) || !value.slice(prefix.length).trim()) {
              throw new ErpStoreError(400, "슬랙에서는 기존 메모에 내용을 덧붙일 수만 있습니다.");
            }
          }
        }
      }
      const changes = activityDiff(old, input.data);
      if (!Object.keys(changes).length) return old;
      const [updated] = await tx.update(table).set({ ...input.data, updatedAt: nowIso() }).where(eq(table.id, id)).returning();
      await invalidateMasterBills(tx, input.entity, id, changes, typeof actor === "string" ? actor : actor.staffId);
      await audit(tx, input.entity, id, "update", actor, { changes });
      return updated;
    });
  }
  archiveRecord(entity: BusinessEntity, id: string, archived: boolean, actor: WriteActor) {
    return this.db.transaction(async tx => {
      await requireRecordActor(tx, actor);
      const table = entityTables[entity];
      const [old] = await tx.select().from(table).where(eq(table.id, id)).for("update");
      requireRow(old);
      if (Boolean(old.archivedAt) === archived) return old;
      const now = nowIso();
      if(entity==="client" && archived){
        await closeSalesSigning(tx,"client",id,"거래처 보관",now);
      }
      const [updated] = await tx.update(table).set({ archivedAt: archived ? now : null, updatedAt: now }).where(eq(table.id, id)).returning();
      await invalidateMasterBills(tx, entity, id, { archivedAt: archived }, typeof actor === "string" ? actor : actor.staffId);
      await audit(tx, entity, id, archived ? "archive" : "restore", actor);
      return updated;
    });
  }
  async activity(entity: Entity | "bank_import", id: string) {
    const table = entity === "bank_import" ? erpBankImports : entityTables[entity];
    requireRow((await this.db.select({ id: table.id }).from(table).where(eq(table.id, id)))[0]);
    const rows = await this.db.select({ ...getTableColumns(erpActivity), staffName: erpStaff.name }).from(erpActivity)
      .leftJoin(erpStaff, eq(erpActivity.staffId, erpStaff.id)).where(and(eq(erpActivity.entity, entity), eq(erpActivity.entityId, id)))
      .orderBy(desc(erpActivity.createdAt), desc(erpActivity.id));
    if (entity==="opportunity" || entity==="task" || entity==="quote") for(const row of rows){
      if(row.note) row.note=publicText(row.note);
      if(row.staffName) row.staffName=publicLabel(row.staffName);
    }
    if (entity === "client") for (const row of rows) if (row.changes) redactClientIdentifiers(row.changes);
    return rows;
  }
  note(entity: Exclude<Entity, "auth">, id: string, note: string, actor: WriteActor) {
    return this.db.transaction(async tx => {
      const staffId = await requireRecordActor(tx, actor);
      if (entity === "staff") await ownerLock(tx, staffId);
      const table = entityTables[entity];
      if (entity === "opportunity") {
        const opportunity = requireRow((await tx.select({ archivedAt: erpOpportunities.archivedAt }).from(erpOpportunities)
          .where(eq(erpOpportunities.id, id)).for("share"))[0]);
        if (opportunity.archivedAt) throw new ErpStoreError(409, "보관된 기회에는 메모를 남길 수 없습니다.");
      } else {
        requireRow((await tx.select({ id: table.id }).from(table).where(eq(table.id, id)).for("key share"))[0]);
      }
      await audit(tx, entity, id, "note", actor, { note });
    });
  }
  async botSites(name: string | undefined, clientId: string | undefined, page: ReadPage) {
    const rows = await this.db.select({ id: erpSites.id, clientId: erpClients.id, clientName: erpClients.name,
      name: erpSites.name, visitCycle: erpSites.visitCycle, preContact: erpSites.preContact, careNotes: erpSites.careNotes
    }).from(erpSites).innerJoin(erpClients, activeClientSite).where(and(isNull(erpClients.archivedAt),
      name ? ilike(erpSites.name, pattern(name)) : undefined, clientId ? eq(erpClients.id, clientId) : undefined))
      .orderBy(asc(erpSites.name), asc(erpSites.id)).limit(page.limit + 1).offset(page.offset);
    return { items: rows.slice(0,page.limit), hasMore: rows.length > page.limit };
  }
  async botClients(q: string, page?: ReadPage) {
    const limit = page?.limit ?? 20;
    const orderedClients = [asc(erpClients.name), asc(erpClients.id)];
    const matched = this.db.select({ id: erpClients.id }).from(erpClients)
      .where(and(isNull(erpClients.archivedAt), ilike(erpClients.name, pattern(q)))).orderBy(...orderedClients).limit(limit + 1).offset(page?.offset ?? 0);
    const rows = await this.db.select({ id: erpClients.id, ...botClient, site: botSite }).from(erpClients)
      .leftJoin(erpStaff, eq(erpStaff.id, erpClients.ownerStaffId)).leftJoin(erpSites, page ? sql`false` : activeClientSite)
      .where(inArray(erpClients.id, matched)).orderBy(...orderedClients, asc(erpSites.name), asc(erpSites.id));
    const clients = new Map<string, BotClient>();
    for (const { id, site, ...fields } of rows) {
      let client = clients.get(id);
      if (!client) {
        if (clients.size === limit) return { items: Array.from(clients.values()), hasMore: true };
        client = { id, ...fields, memo: botNote(fields.memo), sites: [] };
        clients.set(id, client);
      }
      if (site) client.sites.push({ ...site, preContact: botNote(site.preContact),
        accessNotes: botNote(site.accessNotes), careNotes: botNote(site.careNotes) });
    }
    return { items: Array.from(clients.values()), hasMore: false };
  }
  async botClientSummary(): Promise<BotClientSummary> {
    const rows = await this.db.select({
      status: erpClients.status, categories: erpClients.categories,
      cycles: sql<ErpSite["visitCycle"][]>`json_agg(distinct ${erpSites.visitCycle})`,
    }).from(erpClients).leftJoin(erpSites, activeClientSite)
      .where(isNull(erpClients.archivedAt)).groupBy(erpClients.id);
    const summary = { total: rows.length, byStatus: zeroCounts(clientStatuses), byCategory: zeroCounts(clientCategories),
      byVisitCycle: zeroCounts(visitCycles) };
    for (const { status, categories, cycles } of rows) {
      summary.byStatus[status]++;
      new Set(categories).forEach(category => { summary.byCategory[category]++; });
      for (const cycle of cycles) if (cycle !== null) summary.byVisitCycle[cycle]++;
    }
    return summary;
  }
  async botChannels(page?: ReadPage, site?: string) {
    const query = this.db.select(botChannel).from(erpChannels).where(and(isNull(erpChannels.archivedAt),
      site ? ilike(erpChannels.site,pattern(site)) : undefined)).orderBy(asc(erpChannels.site), asc(erpChannels.id));
    const rows = await (page ? query.limit(page.limit + 1).offset(page.offset) : query);
    const items = page ? rows.slice(0, page.limit) : rows;
    return { items: items.map(item => ({ ...item, memo: botNote(item.memo) })), hasMore: rows.length > items.length };
  }
}
