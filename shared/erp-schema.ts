import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, boolean, integer, jsonb, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { activityActions, activityEntities, billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, paymentProviders, settlementBanks, staffRoles, visitCycles } from "./erp-options";

const time = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
const recordColumns = () => ({
  id: uuid("id").primaryKey().defaultRandom(),
  createdAt: time("created_at").defaultNow().notNull(),
  updatedAt: time("updated_at").defaultNow().notNull(),
  archivedAt: time("archived_at"),
});
// ERP access is mediated by the server database role, including bot reads.
// With RLS and no public policies, Supabase client roles cannot read these tables.
export const erpStaff = pgTable("erp_staff", {
  ...recordColumns(),
  login: text("login").notNull().unique(),
  name: text("name").notNull(),
  role: text("role", { enum: staffRoles }).notNull().default("member"),
  slackUserId: text("slack_user_id"),
  passwordHash: text("password_hash").notNull(),
  active: boolean("active").default(true).notNull(),
  failedLogins: integer("failed_logins").default(0).notNull(),
  lockedUntil: time("locked_until"),
  lastLoginAt: time("last_login_at"),
}, t => [uniqueIndex("erp_staff_slack_user_id_idx").on(t.slackUserId)]).enableRLS();
export const erpClients = pgTable("erp_clients", {
  ...recordColumns(), name: text("name").notNull(),
  status: text("status", { enum: clientStatuses }).notNull().default("진행중"),
  categories: text("categories", { enum: clientCategories }).array().notNull().default([]),
  billingMethod: text("billing_method", { enum: billingMethods }),
  monthlyFee: integer("monthly_fee"), payerNames: text("payer_names"),
  legalName: text("legal_name"), businessNumber: text("business_number"),
  representative: text("representative"), businessType: text("business_type"),
  businessItem: text("business_item"), invoiceEmail: text("invoice_email"), email: text("email"),
  contactPerson: text("contact_person"), phone: text("phone"),
  ownerStaffId: uuid("owner_staff_id").references(() => erpStaff.id),
  address: text("address"), memo: text("memo"), sourceId: text("source_id").unique(),
}).enableRLS();
export const erpSites = pgTable("erp_sites", {
  ...recordColumns(), clientId: uuid("client_id").notNull().references(() => erpClients.id),
  name: text("name").notNull().default("본 현장"), address: text("address"),
  visitCycle: text("visit_cycle", { enum: visitCycles }), preContact: text("pre_contact"),
  accessNotes: text("access_notes"), careNotes: text("care_notes"),
  contactPerson: text("contact_person"), phone: text("phone"), sourceId: text("source_id").unique(),
}, t => [index("erp_sites_client_idx").on(t.clientId)]).enableRLS();
export const erpChannels = pgTable("erp_channels", {
  ...recordColumns(), site: text("site").notNull(), url: text("url"),
  purpose: text("purpose", { enum: channelPurposes }), platform: text("platform", { enum: channelPlatforms }),
  pg: text("pg", { enum: paymentProviders }).array().notNull().default([]), paymentMethods: text("payment_methods"),
  fee: text("fee"), settlementCycle: text("settlement_cycle"), settlementBank: text("settlement_bank", { enum: settlementBanks }),
  settlementAccountAlias: text("settlement_account_alias"), refundMethod: text("refund_method"),
  pgSupport: text("pg_support"), pgAdminUrl: text("pg_admin_url"), siteAdminUrl: text("site_admin_url"),
  ownerStaffId: uuid("owner_staff_id").references(() => erpStaff.id),
  memo: text("memo"), sourceId: text("source_id").unique(),
}, t => [check("erp_channels_pg_none_only", sql`not ('결제 없음' = any(${t.pg})) or cardinality(${t.pg}) = 1`)]).enableRLS();
export type ActivityChanges = Record<string, [unknown, unknown]>;
export const erpActivity = pgTable("erp_activity", {
  id: uuid("id").primaryKey().defaultRandom(),
  entity: text("entity", { enum: activityEntities }).notNull(),
  // An unrecognized login has no staff UUID. Do not persist the submitted login.
  entityId: uuid("entity_id"),
  action: text("action", { enum: activityActions }).notNull(),
  staffId: uuid("staff_id").references(() => erpStaff.id),
  changes: jsonb("changes").$type<ActivityChanges>(), note: text("note"), ip: text("ip"),
  createdAt: time("created_at").defaultNow().notNull(),
}, t => [
  index("erp_activity_entity_idx").on(t.entity, t.entityId, t.createdAt.desc()),
  index("erp_activity_ip_created_idx").on(t.ip, t.createdAt),
]).enableRLS();

export type ErpClient = typeof erpClients.$inferSelect;
export type ErpSite = typeof erpSites.$inferSelect;
export type ErpChannel = typeof erpChannels.$inferSelect;
export type ErpStaff = Pick<typeof erpStaff.$inferSelect, "id" | "name" | "login" | "role" | "active" | "lastLoginAt" | "slackUserId">;
export type StaffOption = Pick<ErpStaff, "id" | "name">;
export type ClientDetail = ErpClient & { sites: ErpSite[]; siteCount: number };
export type ActivityEntry = typeof erpActivity.$inferSelect & { staffName: string | null };
export type TemporaryPasswordResponse = { staff: ErpStaff; temporaryPassword: string };
export type BotSite = Pick<ErpSite, "id" | "name" | "address" | "visitCycle" | "preContact" | "accessNotes" | "careNotes" | "contactPerson" | "phone">;
export type BotClient = Pick<ErpClient, "id" | "name" | "legalName" | "businessNumber" | "representative" | "businessType" | "businessItem" | "invoiceEmail"
  | "status" | "categories" | "billingMethod" | "monthlyFee" | "payerNames" | "contactPerson" | "phone" | "email" | "address" | "memo" | "ownerStaffId"
> & { ownerStaffName: string | null; sites: BotSite[] };
export type BotClientSummary = {
  total: number;
  byStatus: Record<ErpClient["status"], number>;
  byCategory: Record<ErpClient["categories"][number], number>;
  byVisitCycle: Record<NonNullable<ErpSite["visitCycle"]>, number>;
};
export type BotChannel = Pick<ErpChannel, "id" | "site" | "url" | "purpose" | "platform" | "pg" | "paymentMethods" | "fee" | "settlementCycle" | "settlementBank" | "settlementAccountAlias" | "refundMethod" | "pgSupport" | "pgAdminUrl" | "siteAdminUrl" | "memo" | "ownerStaffId">;
export type BotList<T> = { items: T[]; hasMore: boolean };
export type ErpErrorResponse = { message: string; fields?: Record<string, string> };
