import { signStates, purposes, deliveryLabels } from "./erp-options";
import { primaryKey, customType, inet } from "drizzle-orm/pg-core";
import type {QuoteTerms,SignatureBox} from "./erp-quotes";
import { paypleWithdrawals } from "./erp-payple-schema";
export * from "./erp-payple-schema";
import type { BankInput, BankReviewSnapshot } from "./erp-bank";
import type { BillLine } from "./erp-billing";
import { sql } from "drizzle-orm";
import { pgTable, uuid, text, time as clockTime, timestamp, boolean, integer, jsonb, index, uniqueIndex, check, unique, bigint, date, foreignKey, pgSequence, numeric, type AnyPgColumn, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { opportunityStages, opportunitySources, billStatuses, taxTypes, approvalStates, activityActions, activityEntities, billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, paymentProviders, settlementBanks, staffRoles, visitCycles, costCategories, costCurrencies, costCycles } from "./erp-options";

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
}, t => [index("erp_sites_client_idx").on(t.clientId), unique("erp_sites_id_client_unique").on(t.id, t.clientId)]).enableRLS();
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

const whole = (name: string) => bigint(name, { mode: "number" });
export const erpBillNumberSeq = pgSequence("erp_bill_number_seq");
export const erpBills = pgTable("erp_bills", {
  id: uuid("id").defaultRandom().primaryKey(),
  sourceId: text("source_id").unique(), notionEditedAt: time("notion_edited_at"),
  notionCustomerIds: uuid("notion_customer_ids").array(), notionStatus: text("notion_status"),
  notionRequested: boolean("notion_requested"), notionInvoiced: boolean("notion_invoiced"), notionReference: text("notion_reference"),
  title: text("title"), billNo: text("bill_no").unique().default(sql`'ERP-' || nextval('public.erp_bill_number_seq')`),
  clientId: uuid("client_id").references(() => erpClients.id), siteId: uuid("site_id"),
  memo: text("memo"), itemName: text("item_name"), industry: text("industry"), supplyMonth: date("supply_month"), writtenOn: date("written_on"),
  taxType: text("tax_type", { enum: taxTypes }), supplyAmount: whole("supply_amount"),
  lineItems: jsonb("line_items").$type<BillLine[]>(),
  legacyTaxAmount: whole("tax_amount").generatedAlwaysAs(sql`CASE WHEN tax_type = 'TAXABLE' THEN (supply_amount + 5) / 10 END`),
  legacyTotalAmount: whole("total_amount").generatedAlwaysAs(sql`CASE tax_type WHEN 'TAX_FREE' THEN supply_amount WHEN 'TAXABLE' THEN supply_amount + (supply_amount + 5) / 10 END`),
  taxAmount: whole("invoice_tax_amount").generatedAlwaysAs(sql`CASE WHEN tax_type = 'TAXABLE' THEN public.erp_bill_line_tax(line_items,supply_amount) END`),
  totalAmount: whole("invoice_total_amount").generatedAlwaysAs(sql`CASE tax_type WHEN 'TAX_FREE' THEN supply_amount WHEN 'TAXABLE' THEN supply_amount + public.erp_bill_line_tax(line_items,supply_amount) END`),
  status: text("status", { enum: billStatuses }).notNull().default("draft"),
  paymentHistoryCheckedAt: time("payment_history_checked_at"), paymentVersion: whole("payment_version").notNull().default(1),
  contentVersion: whole("content_version").notNull().default(1),
  boltaReference: text("bolta_reference").unique(), boltaKey: text("bolta_key").unique(), ntsTransactionId: text("nts_transaction_id").unique(),
  issueError: text("issue_error"), issuedAt: time("issued_at"), lastCheckedAt: time("last_checked_at"),
  reviewedBy: uuid("reviewed_by").references(() => erpStaff.id), reviewedAt: time("reviewed_at"), reviewReason: text("review_reason"),
  createdBy: uuid("created_by").references(() => erpStaff.id), creationKey: uuid("creation_key"), creationInput: jsonb("creation_input"),
  createdAt: time("created_at").notNull().defaultNow(), updatedAt: time("updated_at").notNull().defaultNow(),
}, (t): PgTableExtraConfigValue[] => [
  unique("erp_bill_creation_unique").on(t.createdBy, t.creationKey),
  foreignKey({ columns: [t.siteId, t.clientId], foreignColumns: [erpSites.id, erpSites.clientId], name: "erp_bill_site_client_fk" }),
  foreignKey({ columns: [t.id, t.boltaReference], foreignColumns: [erpBillIssueAttempts.billId, erpBillIssueAttempts.reference], name: "erp_bill_current_attempt_fk" }),
  check("erp_bill_site_client", sql`site_id IS NULL OR client_id IS NOT NULL`),
  check("erp_bill_amount", sql`supply_amount BETWEEN 1 AND 9007199254740991 AND total_amount <= 9007199254740991`),
  check("erp_bill_lines", sql`line_items IS NULL OR public.erp_bill_items_valid(line_items,item_name,supply_amount)`),
  check("erp_bill_invoice_total", sql`invoice_total_amount <= 9007199254740991`),
  check("erp_bill_month", sql`extract(day FROM supply_month) = 1`),
  check("erp_bill_type", sql`tax_type IN ('TAXABLE','TAX_FREE') AND (tax_type <> 'TAX_FREE' OR tax_amount IS NULL)`),
  check("erp_bill_status", sql`status IN ('draft','requested','approved','issuing','issued','failed','cancelled','review')`),
  check("erp_bill_payment_version", sql`payment_version > 0`),
  check("erp_bill_version", sql`content_version > 0`),
  check("erp_bill_proof", sql`(status = 'issued') = (nts_transaction_id IS NOT NULL) AND (issued_at IS NULL OR status = 'issued')
    AND (bolta_key IS NULL OR btrim(bolta_key) <> '') AND (nts_transaction_id IS NULL OR btrim(nts_transaction_id) <> '')`),
  check("erp_bill_import_review", sql`status <> 'review' OR source_id IS NOT NULL`),
  check("erp_bill_issue_ref", sql`status <> 'issuing' OR bolta_reference IS NOT NULL`),
  check("erp_bill_request_fields", sql`status NOT IN ('requested','approved') OR (client_id IS NOT NULL AND supply_month IS NOT NULL
    AND written_on IS NOT NULL AND tax_type IS NOT NULL AND supply_amount IS NOT NULL AND nullif(btrim(item_name),'') IS NOT NULL)`),
  check("erp_bill_creation", sql`source_id IS NOT NULL OR (created_by IS NOT NULL AND creation_key IS NOT NULL
    AND creation_input IS NOT NULL AND bill_no IS NOT NULL AND nullif(btrim(title),'') IS NOT NULL)`),
  check("erp_bill_input_object", sql`jsonb_typeof(creation_input) = 'object'`),
  check("erp_bill_error", sql`length(issue_error) <= 2000`),
  index("erp_bills_queue_idx").on(t.status, t.lastCheckedAt.asc().nullsFirst(), t.updatedAt, t.id).where(sql`status IN ('approved','issuing')`),
  index("erp_bills_date_idx").on(t.writtenOn.desc().nullsLast(), t.id),
  index("erp_bills_client_date_idx").on(t.clientId, t.writtenOn.desc()),
  index("erp_bills_issued_month_idx").on(t.clientId, t.supplyMonth).where(sql`status = 'issued'`),
]).enableRLS();

export const erpApprovals = pgTable("erp_approvals", {
  id: uuid("id").defaultRandom().primaryKey(), kind: text("kind", { enum: ["tax_invoice_issue","payple_withdrawal","quote_send","visit_report_send"] }).notNull(),
  billId: uuid("bill_id").references(() => erpBills.id), withdrawalId: uuid("withdrawal_id").references(() => paypleWithdrawals.id),
  visitReportId:uuid("visit_report_id"),visitRecipientId:uuid("visit_recipient_id"),
  quoteRevisionId: uuid("quote_revision_id").references(() => erpQuoteRevisions.id),
  requestedBy: uuid("requested_by").notNull().references(() => erpStaff.id), assignedTo: uuid("assigned_to").notNull().references(() => erpStaff.id),
  requestedAt: time("requested_at").notNull().defaultNow(), requestKey: uuid("request_key").notNull(),
  targetVersion: whole("target_version").notNull(), snapshot: jsonb("snapshot").notNull(), snapshotTotal: whole("snapshot_total").notNull(),
  state: text("state", { enum: approvalStates }).notNull(), decidedBy: uuid("decided_by").references(() => erpStaff.id),
  decidedAt: time("decided_at"), decisionReason: text("decision_reason"), closedAt: time("closed_at"), closedReason: text("closed_reason"),
  decisionVia: text("decision_via", {enum: ["web", "slack"]}).notNull().default("web"),
  slackRecipientId: text("slack_recipient_id"), slackDeliveryError: text("slack_delivery_error"),
  slackTeamId: text("slack_team_id"), slackDmChannel: text("slack_dm_channel"), slackDmTs: text("slack_dm_ts"),
  slackRenderedState: text("slack_rendered_state"), slackReceiptTs: text("slack_receipt_ts"),
}, (t): PgTableExtraConfigValue[] => [
  unique("erp_approval_request_unique").on(t.requestedBy, t.requestKey), unique("erp_approval_target_unique").on(t.billId, t.id),
  unique("erp_approval_dm_unique").on(t.slackTeamId, t.slackDmChannel, t.slackDmTs),
  uniqueIndex("erp_approvals_one_active").on(t.kind, t.billId).where(sql`state IN ('pending','approved')`),
  foreignKey({ name: "erp_approvals_visit_report_id_fkey", columns: [t.visitReportId], foreignColumns: [visitReports.id] }),
  unique("erp_approval_report_pair").on(t.visitReportId,t.id),
  uniqueIndex("erp_report_pending").on(t.visitReportId).where(sql`kind='visit_report_send' AND state IN ('pending','approved')`),
  foreignKey({ name:"erp_report_recipient_fk",columns:[t.visitRecipientId,t.visitReportId],foreignColumns:[visitRecipients.id,visitRecipients.reportId] }),
  unique("erp_approval_quote_pair").on(t.quoteRevisionId, t.id),
  uniqueIndex("erp_quote_pending_approval").on(t.quoteRevisionId).where(sql`kind='quote_send' AND state IN ('pending','approved')`),
  uniqueIndex("erp_withdrawal_active").on(t.withdrawalId).where(sql`state IN ('pending','approved','consumed')`),
  index("erp_approval_inbox_idx").on(t.assignedTo, t.state, t.requestedAt, t.id),
  check("erp_approval_decision_via", sql`decision_via IN ('web','slack')`),
  check("erp_approval_dm", sql`num_nonnulls(slack_team_id,slack_dm_channel,slack_dm_ts) IN (0,3)`),
  check("erp_approval_request_2b",sql`num_nonnulls(bill_id,withdrawal_id,quote_revision_id,visit_report_id)=1 AND target_version>0 AND jsonb_typeof(snapshot)='object' AND ((kind='visit_report_send' AND visit_report_id IS NOT NULL AND snapshot_total=0) OR (snapshot_total BETWEEN 1 AND 9007199254740991 AND ((kind='tax_invoice_issue' AND bill_id IS NOT NULL) OR (kind='payple_withdrawal' AND withdrawal_id IS NOT NULL) OR (kind='quote_send' AND quote_revision_id IS NOT NULL))))`),
  check("erp_approval_state", sql`state IN ('pending','approved','rejected','closed','consumed')`),
  check("erp_approval_decision", sql`(decided_by IS NULL) = (decided_at IS NULL) AND (decided_by IS NULL OR decided_by = assigned_to)
    AND (state NOT IN ('approved','rejected','consumed') OR decided_by IS NOT NULL) AND (state <> 'pending' OR decided_by IS NULL)`),
  check("erp_approval_reason", sql`(state <> 'rejected' AND decided_by IS DISTINCT FROM requested_by) OR nullif(btrim(decision_reason),'') IS NOT NULL`),
  check("erp_approval_close", sql`state <> 'closed' OR (closed_at IS NOT NULL AND nullif(btrim(closed_reason),'') IS NOT NULL)`),
]).enableRLS();

export const erpBillIssueAttempts = pgTable("erp_bill_issue_attempts", {
  reference: text("reference").primaryKey(), billId: uuid("bill_id").notNull().references(() => erpBills.id),
  approvalId: uuid("approval_id").unique(), origin: text("origin", { enum: ["erp", "notion"] }).notNull(),
  environment: text("environment", { enum: ["test", "live"] }), startedAt: time("started_at").notNull(),
  lastCheckedAt: time("last_checked_at"), state: text("state", { enum: ["pending", "completed", "failed", "review", "withdrawn"] }).notNull(),
  nonReceiptConfirmedAt: time("non_receipt_confirmed_at"), postAcknowledged: boolean("post_acknowledged").notNull().default(false),
  acceptedAt: time("accepted_at"), pointsShortage: boolean("points_shortage").notNull().default(false),
  issuanceKey: text("issuance_key").unique(), ntsTransactionId: text("nts_transaction_id").unique(),
  failureReason: text("failure_reason"), endedAt: time("ended_at"),
}, (t): PgTableExtraConfigValue[] => [
  unique("erp_attempt_bill_ref_unique").on(t.billId, t.reference),
  foreignKey({ columns: [t.billId, t.approvalId], foreignColumns: [erpApprovals.billId, erpApprovals.id], name: "erp_attempt_approval_fk" }),
  uniqueIndex("erp_bill_attempt_one_open").on(t.billId).where(sql`state IN ('pending','review')`),
  check("erp_attempt_reference", sql`btrim(reference) <> ''`),
  check("erp_attempt_absence_proof", sql`non_receipt_confirmed_at IS NULL OR
    (state IN ('failed','withdrawn') AND NOT post_acknowledged AND accepted_at IS NULL AND issuance_key IS NULL AND nts_transaction_id IS NULL)`),
  check("erp_attempt_origin", sql`origin IN ('erp','notion') AND ((origin = 'erp') = (approval_id IS NOT NULL))
    AND (origin <> 'erp' OR environment IS NOT NULL)`),
  check("erp_attempt_env", sql`environment IN ('test','live')`),
  check("erp_attempt_state", sql`state IN ('pending','completed','failed','review','withdrawn') AND (state <> 'withdrawn' OR origin = 'notion')
    AND (state IN ('completed','failed','withdrawn')) = (ended_at IS NOT NULL) AND (state = 'completed') = (nts_transaction_id IS NOT NULL)`),
  check("erp_attempt_error", sql`length(failure_reason) <= 2000`),
]).enableRLS();
export type ErpBill = typeof erpBills.$inferSelect;

export const erpBankImports = pgTable(
  "erp_bank_imports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountAlias: text("account_alias").notNull(),
    origin: text("origin").notNull(),
    inputKind: text("input_kind").notNull(),
    sourceLabel: text("source_label").notNull(),
    slackFileId: text("slack_file_id"),
    requiresOwnerReview: boolean("requires_owner_review").notNull(),
    sourceSha256: text("source_sha256").notNull(),
    parserVersion: text("parser_version").notNull(),
    imageCheck: text("image_check"),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => erpStaff.id),
    submittedAt: time("submitted_at").notNull(),
    confirmedBy: uuid("confirmed_by")
      .notNull()
      .references(() => erpStaff.id),
    confirmedAt: time("confirmed_at").notNull().defaultNow(),
    periodFrom: date("period_from").notNull(),
    periodTo: date("period_to").notNull(),
    seenCount: integer("seen_count").notNull(),
    insertedCount: integer("inserted_count").notNull(),
    duplicateCount: integer("duplicate_count").notNull(),
    skippedCount: integer("skipped_count").notNull(),
    insertedInWon: whole("inserted_in_won").notNull(),
    insertedOutWon: whole("inserted_out_won").notNull(),
  },
  (t) => [
    unique().on(t.accountAlias, t.sourceSha256),
    unique().on(t.id, t.accountAlias),
    check(
      "erp_bank_import_source",
      sql`account_alias IN ('주거래','기타') AND origin IN ('web','slack') AND input_kind IN ('sheet','csv','image','paste','sms') AND source_sha256 ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "erp_bank_image_check",
      sql`(input_kind = 'image') = (image_check IS NOT NULL) AND (image_check IS NULL OR image_check IN ('chain_ok','owner_original'))`
    ),
    check("erp_bank_import_range", sql`period_from <= period_to AND submitted_at <= confirmed_at`),
    check(
      "erp_bank_import_counts",
      sql`least(inserted_count,duplicate_count,skipped_count,inserted_in_won,inserted_out_won) >= 0 AND seen_count = inserted_count + duplicate_count + skipped_count`
    ),
  ]
).enableRLS();

export const erpBankPayerAliases = pgTable("erp_bank_payer_aliases", {
  id: uuid("id").defaultRandom().primaryKey(), bankAlias: text("bank_alias").notNull().unique(),
  clientId: uuid("client_id").notNull().references(()=>erpClients.id), verifiedBy:uuid("verified_by").notNull().references(()=>erpStaff.id),
  verifiedAt:time("verified_at").notNull().defaultNow(), disabledAt:time("disabled_at"),
},()=>[check("erp_payer_alias_label",sql`length(trim(bank_alias)) BETWEEN 1 AND 60 AND length(regexp_replace(bank_alias,'[^0-9]','','g')) < 8`)]).enableRLS();

export const erpBankTransactions = pgTable(
  "erp_bank_transactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    importId: uuid("import_id").notNull(),
    accountAlias: text("account_alias").notNull(),
    sourceRow: integer("source_row").notNull(),
    tradedOn: date("traded_on").notNull(),
    tradedTime: clockTime("traded_time", { precision: 0 }),
    timePrecision: text("time_precision", { enum: ["day", "minute", "second"] }).notNull(),
    direction: text("direction", { enum: ["in", "out"] }).notNull(),
    amount: whole("amount").notNull(),
    balanceAfter: whole("balance_after"),
    partyLabel: text("party_label"),
    memoMasked: text("memo_masked"),
    autoBlocked: boolean("auto_blocked").notNull().default(false),
    payerAliasId: uuid("payer_alias_id").references(()=>erpBankPayerAliases.id),
    keyKind: text("key_kind", { enum: ["composite", "weak", "bank_ref"] }).notNull(),
    baseKey: text("base_key").notNull(),
    occurrence: integer("occurrence").default(1).notNull(),
    nonBillReason: text("non_bill_reason"),
    version: whole("version").notNull().default(1),
    voidedBy: uuid("voided_by").references(() => erpStaff.id),
    voidedAt: time("voided_at"),
    correctsId: uuid("corrects_id"),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      columns: [t.importId, t.accountAlias],
      foreignColumns: [erpBankImports.id, erpBankImports.accountAlias],
    }),
    foreignKey({ columns: [t.correctsId], foreignColumns: [t.id] }),
    unique().on(t.importId, t.sourceRow),
    uniqueIndex("erp_bank_active_key")
      .on(t.accountAlias, t.baseKey, t.occurrence)
      .where(sql`voided_at IS NULL`),
    index("erp_bank_lookup")
      .on(t.accountAlias, t.tradedOn, t.direction, t.amount)
      .where(sql`voided_at IS NULL`),
    check(
      "erp_bank_row_amount",
      sql`direction IN ('in','out') AND amount BETWEEN 1 AND 9007199254740991 AND (balance_after IS NULL OR balance_after BETWEEN -9007199254740991 AND 9007199254740991)`
    ),
    check(
      "erp_bank_row_key",
      sql`key_kind IN ('bank_ref','composite','weak') AND base_key ~ '^[0-9a-f]{64}$' AND least(source_row,occurrence,version) > 0`
    ),
    check(
      "erp_bank_row_time",
      sql`time_precision IN ('day','minute','second') AND ((traded_time IS NULL) = (time_precision = 'day'))`
    ),
    check(
      "erp_bank_row_class",
      sql`(non_bill_reason IS NULL OR (direction='in' AND non_bill_reason IN ('internal','pg','loan','other','payple_withdrawal'))) AND ((voided_at IS NULL) = (voided_by IS NULL))`
    ),
  ]
).enableRLS();

export const erpBankOperations = pgTable(
  "erp_bank_operations",
  {
    requestKey: uuid("request_key").primaryKey(),
    staffId: uuid("staff_id").references(() => erpStaff.id),
    action: text("action").notNull(),
    inputDigest: text("input_digest").notNull(),
    resultIds: uuid("result_ids").array().notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  () => [check("erp_bank_operation_digest", sql`input_digest ~ '^[0-9a-f]{64}$'`)]
).enableRLS();

export const erpBankReviews = pgTable(
  "erp_bank_reviews",
  {
    id: uuid("id").primaryKey(),
    accountAlias: text("account_alias").$type<BankInput["alias"]>().notNull(),
    sourceKind: text("source_kind").$type<BankInput["kind"]>().notNull(),
    sourceSha256: text("source_sha256").notNull(),
    parserVersion: text("parser_version").notNull(),
    inputDigest: text("input_digest").notNull(),
    submittedBy: uuid("submitted_by")
      .notNull()
      .references(() => erpStaff.id),
    submittedAt: time("submitted_at").notNull().defaultNow(),
    status: text("status", { enum: ["pending", "approved", "rejected"] })
      .notNull()
      .default("pending"),
    snapshot: jsonb("snapshot").$type<BankReviewSnapshot>(),
    decidedBy: uuid("decided_by").references(() => erpStaff.id),
    decidedAt: time("decided_at"),
    decisionDigest: text("decision_digest"),
    importId: uuid("import_id").references(() => erpBankImports.id),
  },
  (t) => [
    uniqueIndex("erp_bank_review_pending_source")
      .on(t.accountAlias, t.sourceSha256)
      .where(sql`status = 'pending'`),
    index("erp_bank_review_queue").on(t.status, t.submittedAt),
    check(
      "erp_bank_review_source",
      sql`account_alias IN ('주거래','기타') AND source_kind IN ('xlsx','csv','paste') AND source_sha256 ~ '^[0-9a-f]{64}$' AND input_digest ~ '^[0-9a-f]{64}$'`
    ),
    check(
      "erp_bank_review_state",
      sql`(status='pending' AND snapshot IS NOT NULL AND decided_by IS NULL AND decided_at IS NULL AND import_id IS NULL AND decision_digest IS NULL)
    OR (status IN ('approved','rejected') AND snapshot IS NULL AND decided_by IS NOT NULL AND decided_at IS NOT NULL
      AND ((status='approved') = (import_id IS NOT NULL)) AND ((status='approved') = (decision_digest IS NOT NULL)))`
    ),
  ]
).enableRLS();

export const erpPaymentSettings = pgTable("erp_payment_settings", {
  id: integer("id").primaryKey(), startOn:date("start_on"), autoEnabled:boolean("auto_enabled").notNull().default(false),
  feeLimitWon: whole("fee_limit_won").notNull().default(1000),
  partnerPhrases:text("partner_phrases").array().notNull().default([]), version:whole("version").notNull().default(1),
},()=>[check("erp_payment_singleton",sql`id=1 AND version>0`),
  check("erp_payment_fee_limit",sql`fee_limit_won BETWEEN 0 AND 9007199254740991`)]).enableRLS();

export const erpBillBankMatches = pgTable("erp_bill_bank_matches", {
  id:uuid("id").primaryKey().defaultRandom(), bankId:uuid("bank_id").notNull().references(()=>erpBankTransactions.id),
  billId:uuid("bill_id").notNull().references(()=>erpBills.id), allocatedAmount:whole("allocated_amount").notNull(),
  feeWon:whole("fee_won").notNull().default(0), origin:text("origin",{enum:["match","deposit_bill"]}).notNull().default("match"),
  originApprovalId:uuid("origin_approval_id"), method:text("method",{enum:["auto","manual"]}).notNull(),
  evidence:text("evidence",{enum:["bill_number","verified_payer_alias"]}), ruleVersion:text("rule_version"),
  confirmedBy:uuid("confirmed_by").references(()=>erpStaff.id), confirmedAt:time("confirmed_at").notNull().defaultNow(),
  releasedBy:uuid("released_by").references(()=>erpStaff.id), releasedAt:time("released_at"), releaseReason:text("release_reason"),
},t=>[
  foreignKey({columns:[t.billId,t.originApprovalId],foreignColumns:[erpApprovals.billId,erpApprovals.id]}),
  uniqueIndex("erp_bank_pair_active").on(t.bankId,t.billId).where(sql`released_at IS NULL`),
  index("erp_bill_bank_active").on(t.billId,t.bankId).where(sql`released_at IS NULL`),
  index("erp_match_bill_history").on(t.billId),index("erp_match_bank_history").on(t.bankId),
  check("erp_match_amount",sql`allocated_amount BETWEEN 1 AND 9007199254740991 AND fee_won BETWEEN 0 AND 9007199254740991`),
  check("erp_match_origin",sql`origin IN ('match','deposit_bill') AND ((origin='deposit_bill')=(origin_approval_id IS NOT NULL))`),
  check("erp_match_method",sql`(method='manual' AND confirmed_by IS NOT NULL AND evidence IS NULL) OR (method='auto' AND confirmed_by IS NULL AND evidence IS NOT NULL AND evidence IN ('bill_number','verified_payer_alias') AND rule_version IS NOT NULL AND fee_won=0 AND origin='match')`),
  check("erp_match_release",sql`(released_at IS NULL AND released_by IS NULL AND release_reason IS NULL) OR (released_at>=confirmed_at AND released_at IS NOT NULL AND release_reason IS NOT NULL AND (released_by IS NOT NULL OR release_reason IN ('bill_rejected','bill_withdrawn','bill_failed')))`),
]).enableRLS();

export const erpOpportunities = pgTable("erp_opportunities", {
  ...recordColumns(), title: text("title").notNull(),
  clientId: uuid("client_id").references(() => erpClients.id), siteId: uuid("site_id"),
  source: text("source", { enum: opportunitySources }).notNull(), sourceId: text("source_id"),
  contactName: text("contact_name"), contactEmail: text("contact_email"), contactPhone: text("contact_phone"),
  stage: text("stage", { enum: opportunityStages }).notNull().default("inquiry"),
  expectedWon: bigint("expected_won", { mode: "number" }), assignedTo: uuid("assigned_to").notNull().references(() => erpStaff.id),
  lostReason: text("lost_reason"), version: integer("version").notNull().default(1),
  creationKey: uuid("creation_key"), createdBy: uuid("created_by").references(() => erpStaff.id), inputHash: text("input_hash"),
}, t => [
  unique("erp_opportunity_source").on(t.source,t.sourceId), unique("erp_opportunity_create").on(t.createdBy,t.creationKey),
  foreignKey({columns:[t.siteId,t.clientId], foreignColumns:[erpSites.id,erpSites.clientId]}),
  check("erp_opportunity_site",sql`${t.siteId} IS NULL OR ${t.clientId} IS NOT NULL`),
  check("erp_opportunity_amount",sql`${t.expectedWon} BETWEEN 0 AND 9007199254740991`),
  check("erp_opportunity_source_type",sql`source IN ('booking','b2b','phone','referral','email','other') AND (source IN ('booking','b2b'))=(source_id IS NOT NULL)`),
  check("erp_opportunity_stage",sql`stage IN ('inquiry','consult','sent','signed','lost') AND (stage='lost')=(lost_reason IS NOT NULL) AND version>0`),
  index("erp_opportunity_board").on(t.stage,t.assignedTo,t.updatedAt,t.id).where(sql`archived_at IS NULL`),
]).enableRLS();
export const erpTasks = pgTable("erp_tasks", {
  ...recordColumns(), entity: text("entity", {enum:["opportunity","client","site"]}).notNull(), entityId: uuid("entity_id").notNull(),
  assignedTo: uuid("assigned_to").notNull().references(() => erpStaff.id), dueOn: date("due_on").notNull(), body: text("body").notNull(), eventKey: text("event_key").unique(),
  version: integer("version").notNull().default(1), completedAt: time("completed_at"), completedBy: uuid("completed_by").references(() => erpStaff.id),
  creationKey: uuid("creation_key").notNull(), createdBy: uuid("created_by").notNull().references(() => erpStaff.id), inputHash:text("input_hash").notNull(),
}, t => [
  unique("erp_task_create").on(t.createdBy,t.creationKey),
  check("erp_task_complete",sql`(completed_at IS NULL)=(completed_by IS NULL) AND version>0 AND entity IN ('opportunity','client','site')`),
  index("erp_tasks_today").on(t.assignedTo,t.dueOn,t.id).where(sql`completed_at IS NULL AND archived_at IS NULL`),
  index("erp_task_target").on(t.entity,t.entityId,t.dueOn),
]).enableRLS();
export const erpCrmIntake = pgTable("erp_crm_intake", {
  id: integer("id").primaryKey(), activeFrom:time("active_from").notNull().defaultNow(),
}, t=>[check("erp_crm_intake_one",sql`id=1`)]).enableRLS();
export type Opportunity = typeof erpOpportunities.$inferSelect;
export type CrmTask = typeof erpTasks.$inferSelect;

export const erpQuotes = pgTable(
  "erp_quotes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    quoteNo: text("quote_no").notNull().unique(),
    opportunityId: uuid("opportunity_id").notNull().references(() => erpOpportunities.id),
    latest: integer("latest").notNull().default(1),
    createdBy: uuid("created_by").notNull().references(() => erpStaff.id),
    creationKey: uuid("creation_key").notNull(),
    inputHash: text("input_hash").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    archivedAt: time("archived_at"),
  },
  (t) => [
    unique().on(t.createdBy, t.creationKey),
    check("erp_quotes_latest_check", sql`latest > 0`),
    index("erp_quotes_opportunity").on(t.opportunityId, t.createdAt),
  ],
).enableRLS();
export const erpQuoteRevisions = pgTable(
  "erp_quote_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    quoteId: uuid("quote_id").notNull().references(() => erpQuotes.id),
    revision: integer("revision").notNull(),
    contentVersion: integer("content_version").notNull().default(1),
    clientId: uuid("client_id").notNull().references(() => erpClients.id),
    siteId: uuid("site_id"),
    validUntil: date("valid_until").notNull(),
    terms: jsonb("terms").$type<QuoteTerms>().notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    frozenAt: time("frozen_at"),
  },
  (t) => [
    unique().on(t.quoteId, t.revision),
    unique().on(t.id, t.quoteId),
    check("erp_quote_revisions_revision_check", sql`revision > 0`),
    check("erp_quote_revisions_content_version_check", sql`content_version > 0`),
    check("erp_quote_revisions_terms_check", sql`jsonb_typeof(terms) = 'object'`),
    foreignKey({ columns: [t.siteId, t.clientId], foreignColumns: [erpSites.id, erpSites.clientId] }),
    uniqueIndex("erp_quote_one_draft").on(t.quoteId).where(sql`frozen_at IS NULL`),
  ],
).enableRLS();
const pdfBytes = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
export const erpQuoteFiles = pgTable(
  "erp_quote_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    revisionId: uuid("revision_id").notNull().references(() => erpQuoteRevisions.id),
    kind: text("kind", { enum: ["original", "signed"] }).notNull(),
    pdf: pdfBytes("pdf").notNull(),
    sha256Sum: pdfBytes("sha256_sum").generatedAlwaysAs(sql`sha256(pdf)`),
    signatureBox: jsonb("signature_box").$type<SignatureBox>().notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.revisionId, t.kind),
    check("erp_quote_files_kind_check", sql`kind IN ('original','signed')`),
    check("erp_quote_files_pdf_check", sql`octet_length(pdf) BETWEEN 1 AND 4194304`),
    check("erp_quote_files_signature_box_check", sql`jsonb_typeof(signature_box) = 'object'`),
  ],
).enableRLS();

export const signRequests = pgTable("erp_sign_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  quoteId: uuid("quote_id").notNull(), revisionId: uuid("revision_id").notNull(),
  requesterName:text("requester_name"),approverName:text("approver_name"),
  approvalId: uuid("approval_id").unique().notNull(), tokenHash: text("token_hash").unique(),
  expiresAt: time("expires_at").notNull(), state: text("state", { enum: signStates }).notNull(),
  createdAt: time("created_at").notNull().defaultNow(), closedAt: time("closed_at"),
  closeReason: text("close_reason"), purgeViewsAfter: date("purge_views_after"),
}, t => [
  unique().on(t.id, t.revisionId),
  uniqueIndex("erp_quote_live_request").on(t.quoteId).where(sql`state IN ('preparing','open')`),
  index("erp_sign_expiry").on(t.expiresAt).where(sql`state IN ('open','preparing')`),
  foreignKey({columns: [t.revisionId, t.quoteId], foreignColumns: [erpQuoteRevisions.id, erpQuoteRevisions.quoteId]}),
  foreignKey({columns: [t.revisionId, t.approvalId], foreignColumns: [erpApprovals.quoteRevisionId, erpApprovals.id]}),
]).enableRLS();
export const signEvents = pgTable("erp_sign_events", {
  id: uuid("id").primaryKey().defaultRandom(), requestId: uuid("request_id").notNull().references(() => signRequests.id),
  event: text("event").notNull(), at: time("at").defaultNow().notNull(), ip: inet("ip"), device: text("device"),
}, t => [unique().on(t.id, t.requestId), index("erp_sign_events_request").on(t.requestId, t.at)]).enableRLS();
export const signEvidence = pgTable("erp_signature_evidence", {
  requestId: uuid("request_id").primaryKey(), revisionId: uuid("revision_id").notNull(), viewId: uuid("view_id").notNull(),
  signerName: text("signer_name").notNull(), capacity: text("capacity").notNull(), method: text("method", {enum: ["draw","typed"]}).notNull(),
  typed: text("typed"), signaturePng: pdfBytes("signature_png"), signedAt: time("signed_at").notNull(),
  ip: inet("ip"), device: text("device"), consentAt: time("consent_at").notNull(), consentVersion: text("consent_version").notNull(),
  consentText: text("consent_text").notNull(), privacyVersion: text("privacy_version").notNull(), privacyText: text("privacy_text").notNull(),
  originalHash: text("original_hash").notNull(), completedHash: text("completed_hash").notNull(), verification: text("verification").notNull(),
}, t => [
  foreignKey({columns: [t.viewId, t.requestId], foreignColumns: [signEvents.id, signEvents.requestId]}),
  foreignKey({columns: [t.requestId, t.revisionId], foreignColumns: [signRequests.id, signRequests.revisionId]}),
]).enableRLS();
export const signContracts = pgTable("erp_contracts", {
  id: uuid("id").defaultRandom().primaryKey(), quoteId: uuid("quote_id").unique().notNull(), revisionId: uuid("revision_id").unique().notNull(),
  requestId: uuid("request_id").unique().notNull().references(() => signEvidence.requestId),
  clientId: uuid("client_id").notNull().references(() => erpClients.id), siteId: uuid("site_id"),
  assignedTo: uuid("assigned_to").notNull().references(() => erpStaff.id),
  serviceKind: text("service_kind", {enum: ["monthly","once"]}).notNull(),
  syncFailures: integer("sync_failures").notNull().default(0),
  createdAt: time("created_at").defaultNow().notNull(), retainThrough: date("retain_through"), archivedAt: time("archived_at"),
}, t => [
  unique("erp_visit_contract_client_pair").on(t.id,t.clientId),unique("erp_contract_id_kind").on(t.id,t.serviceKind),
  foreignKey({columns: [t.requestId, t.revisionId], foreignColumns: [signRequests.id, signRequests.revisionId]}),
  foreignKey({columns: [t.revisionId, t.quoteId], foreignColumns: [erpQuoteRevisions.id, erpQuoteRevisions.quoteId]}),
  foreignKey({columns: [t.siteId, t.clientId], foreignColumns: [erpSites.id, erpSites.clientId]}),
]).enableRLS();
export const signDeliveries = pgTable("erp_quote_deliveries", {
  id: uuid("id").defaultRandom().primaryKey(), requestId: uuid("request_id").notNull().references(() => signRequests.id),
  purpose: text("purpose", {enum: purposes}).notNull(), mode: text("mode", {enum: ["manual","smtp"]}).notNull(),
  state: text("state").$type<keyof typeof deliveryLabels>().notNull(), messageId: text("message_id").unique(),
  claimedAt: time("claimed_at"), resultAt: time("result_at"), errorClass: text("error_class"), attempts: integer("attempts").notNull().default(0),
}, t => [unique().on(t.requestId, t.purpose)]).enableRLS();

export const erpJobLeases = pgTable("erp_job_leases", {
  key: text("key").primaryKey(),
  holder: uuid("holder").notNull(),
  expiresAt: time("expires_at").notNull(),
}).enableRLS();

export const subscriptionTerms = pgTable("erp_subscription_terms", {
  contractId: uuid("contract_id").primaryKey().references(() => signContracts.id),
  startOn: date("start_on").notNull(), signedEndOn: date("signed_end_on").notNull(), currentEndOn: date("current_end_on").notNull(),
  activatedOn: date("activated_on").notNull(), monthlyTotal: whole("monthly_total").notNull(),
  visitCycle: text("visit_cycle").notNull(), autoRenew: boolean("auto_renew").notNull(), renewMonths: integer("renew_months"),
  noticeDays: integer("notice_days").notNull(), partialMonthRule: text("partial_month_rule").notNull(),
  stopOn: date("stop_on"), stopBy: uuid("stop_by").references(() => erpStaff.id), stopReason: text("stop_reason"),
  previousId: uuid("previous_id").unique().references(() => signContracts.id),
}).enableRLS();
export const contractEvents = pgTable("erp_contract_events", {
  id: uuid("id").primaryKey().defaultRandom(), contractId: uuid("contract_id").notNull().references(() => signContracts.id),
  event: text("event").notNull(), effectiveOn: date("effective_on").notNull(), note: text("note").notNull(),
  oldEnd: date("old_end"), newEnd: date("new_end"), staffId: uuid("staff_id").references(() => erpStaff.id),
  dmAttempts: integer("dm_attempts").notNull().default(0), dmNextAttemptAt: time("dm_next_attempt_at"),
  taskId: uuid("task_id").unique().references(() => erpTasks.id), dmClaimedAt:time("dm_claimed_at"), dmState: text("dm_state", {enum:["pending","claimed","sent","off","review"]}),
  at: time("at").notNull().defaultNow(),
}, t=>[unique().on(t.contractId,t.event,t.effectiveOn)]).enableRLS();
export const contractBills = pgTable("erp_contract_bills", {
  contractId: uuid("contract_id").notNull().references(() => signContracts.id), supplyMonth: date("supply_month").notNull(),
  serviceKind: text("service_kind",{enum:["monthly","once"]}).notNull(), billId: uuid("bill_id").unique().notNull().references(() => erpBills.id),
  origin: text("origin",{enum:["automatic","staff","linked"]}).notNull(), staffId: uuid("staff_id").references(() => erpStaff.id),
  reason: text("reason"), createdAt: time("created_at").defaultNow().notNull(),
},t=>[foreignKey({columns:[t.contractId,t.serviceKind],foreignColumns:[signContracts.id,signContracts.serviceKind]}),primaryKey({columns:[t.contractId,t.supplyMonth]}),uniqueIndex("erp_contract_once_bill").on(t.contractId).where(sql`service_kind='once'`)]).enableRLS();

export const driveConnections = pgTable("erp_drive_connections", {
  id: uuid("id").primaryKey().defaultRandom(), staffId: uuid("staff_id").notNull().references(() => erpStaff.id),
  account: text("google_account_id").notNull(), email: text("email").notNull(), label: text("label").notNull(),
  audience: text("audience", {enum:["private","team"]}).notNull(),
  state: text("state", {enum:["active","reconnect","folder","disconnected"]}).notNull(),
  root: text("app_folder_id"), folder: text("folder_id"), folderName: text("folder_name"),
  keyVersion: integer("key_version"), cipher: pdfBytes("refresh_cipher"), iv: pdfBytes("iv"), tag: pdfBytes("tag"),
  revokeResult: text("revoke_result"), disconnectedAt:time("disconnected_at"), createdAt: time("created_at").notNull().defaultNow(),
}, t => [unique().on(t.staffId,t.account)]).enableRLS();
export const driveStates = pgTable("erp_drive_oauth_states", {
  hash: text("state_hash").primaryKey(), staffId: uuid("staff_id").notNull().references(()=>erpStaff.id),
  sessionHash: text("session_hash").notNull(), expires: time("expires_at").notNull(), used: time("used_at"),
  connectionId: uuid("connection_id").references(()=>driveConnections.id),
}).enableRLS();
export const driveLinks = pgTable("erp_drive_links", {
  id: uuid("id").primaryKey().defaultRandom(), connectionId: uuid("connection_id").notNull().references(()=>driveConnections.id),
  entity: text("entity").notNull(), entityId:uuid("entity_id").notNull(), fileId:text("file_id").notNull(),
  name:text("name").notNull(), mime:text("mime_type").notNull(), url:text("web_view_link").notNull(),
  createdBy:uuid("created_by").notNull().references(()=>erpStaff.id), createdAt:time("created_at").notNull().defaultNow(), archivedAt:time("archived_at"),
},t=>[unique().on(t.connectionId,t.entity,t.entityId,t.fileId)]).enableRLS();
export const driveDestinations = pgTable("erp_drive_destinations", {
  revisionId:uuid("revision_id").primaryKey().references(()=>erpQuoteRevisions.id),
  connectionId:uuid("connection_id").references(()=>driveConnections.id), folder:text("folder_id"), folderName:text("folder_name"),
  staffId:uuid("staff_id").notNull().references(()=>erpStaff.id),
}).enableRLS();
export const driveCopies = pgTable("erp_drive_copies", {
  id:uuid("id").primaryKey().defaultRandom(), documentId:uuid("document_id").notNull().references(()=>erpQuoteFiles.id),
  connectionId:uuid("connection_id").notNull().references(()=>driveConnections.id), folder:text("folder_id").notNull(),
  hash:text("sha256").notNull(), fileId:text("file_id"), state:text("state", {enum:["pending","uploading","stored","review","paused"]}).notNull(),
  attempts:integer("attempts").notNull().default(0), due:time("next_at").notNull().defaultNow(), checked:time("checked_at"),
  errorClass:text("error_class"),
},t=>[unique().on(t.documentId,t.connectionId,t.folder),unique().on(t.connectionId,t.fileId)]).enableRLS();

export const erpSiteAssets = pgTable("erp_site_assets", {
  ...recordColumns(), siteId:uuid("site_id").notNull(), name:text("name").notNull(),
  kind:text("kind",{enum:["plant","pot","equipment"]}).notNull(), quantity:integer("quantity").notNull(),
  location:text("location"),installedOn:date("installed_on"),state:text("state",{enum:["normal","watch","replace","retired"]}).notNull(),
  version:integer("version").notNull().default(1),creationKey:uuid("creation_key").notNull().unique("erp_site_assets_creation_key_key"),
  inputHash:text("input_hash").notNull(),createdBy:uuid("created_by").notNull()
},t=>[
  foreignKey({ name: "erp_site_assets_site_id_fkey", columns: [t.siteId], foreignColumns: [erpSites.id] }),
  foreignKey({ name: "erp_site_assets_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  check("erp_site_assets_kind_check",sql`kind IN ('plant','pot','equipment')`),
  check("erp_site_assets_name_check",sql`btrim(name)<>''`),
  check("erp_site_assets_quantity_check",sql`quantity>=0`),
  check("erp_site_assets_state_check",sql`state IN ('normal','watch','replace','retired')`),
  check("erp_site_assets_version_check",sql`version>0`),
  check("erp_site_assets_in_use_check",sql`state='retired' OR quantity>0`),
  unique("erp_site_assets_id_site_id_key").on(t.id,t.siteId),index("erp_assets_site").on(t.siteId,t.state)]).enableRLS();
export const erpClosedDays=pgTable("erp_closed_days",{
  closedOn:date("closed_on").primaryKey(),name:text("name").notNull(),recordedBy:uuid("recorded_by").notNull(),
  archivedAt:time("archived_at")
}, t => [
  foreignKey({ name: "erp_closed_days_recorded_by_fkey", columns: [t.recordedBy], foreignColumns: [erpStaff.id] }),
]).enableRLS();
export const erpVisitRules=pgTable("erp_visit_rules",{
  id:uuid("id").primaryKey().defaultRandom(),contractId:uuid("contract_id").notNull(),rev:integer("rev").notNull(),
  cadence:text("cadence",{enum:["weekly","biweekly","monthly-nth","manual"]}).notNull(),anchorWeek:date("anchor_week"),
  weekday:integer("weekday"),firstN:integer("first_n"),secondN:integer("second_n"),secondWeekday:integer("second_weekday"),
  startsAt:clockTime("starts_at"),endsAt:clockTime("ends_at"),assignedTo:uuid("assigned_to").notNull(),
  validFrom:date("valid_from").notNull(),validUntil:date("valid_until"),confirmedAt:time("confirmed_at").defaultNow().notNull(),
  confirmedBy:uuid("confirmed_by").notNull(),sourceText:text("source_text").notNull(),
  previousContractId:uuid("previous_contract_id"),
},t=>[
  foreignKey({ name: "erp_visit_rules_contract_id_fkey", columns: [t.contractId], foreignColumns: [subscriptionTerms.contractId] }),
  foreignKey({ name: "erp_visit_rules_assigned_to_fkey", columns: [t.assignedTo], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_rules_confirmed_by_fkey", columns: [t.confirmedBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_rules_previous_contract_id_fkey", columns: [t.previousContractId], foreignColumns: [signContracts.id] }),
  unique("erp_visit_rules_contract_id_rev_key").on(t.contractId,t.rev),unique("erp_visit_rules_id_contract_id_key").on(t.id,t.contractId),
  uniqueIndex("erp_visit_one_open_rule").on(t.contractId).where(sql`valid_until IS NULL`),
  check("erp_rule_rev",sql`rev>0`),
  check("erp_rule_cadence",sql`cadence IN ('weekly','biweekly','monthly-nth','manual')`),
  check("erp_rule_weekday",sql`weekday BETWEEN 1 AND 7`),
  check("erp_rule_second_weekday",sql`second_weekday BETWEEN 1 AND 7`),
  check("erp_rule_period",sql`valid_until IS NULL OR valid_from<=valid_until`),
  check("erp_rule_time",sql`num_nonnulls(starts_at,ends_at)=0 OR (num_nonnulls(starts_at,ends_at)=2 AND starts_at<ends_at)`),
  check("erp_rule_day",sql`(cadence='manual')=(weekday IS NULL)`),
  check("erp_rule_cadence_slots",sql`(cadence IN ('weekly','biweekly','manual') AND num_nonnulls(first_n,second_n)=0)
     OR (cadence='monthly-nth' AND first_n IS NOT NULL AND second_n IS NULL)
     OR (cadence='monthly-nth' AND num_nonnulls(first_n,second_n)=2)`),
  check("erp_rule_second_slot",sql`(second_n IS NULL)=(second_weekday IS NULL)`),
  check("erp_rule_ordinals",sql`first_n IN (-1,1,2,3,4) AND second_n IN (-1,1,2,3,4)`),
  check("erp_rule_distinct_slots",sql`second_n IS NULL OR weekday<>second_weekday OR
    (first_n<>second_n AND NOT (4 IN (first_n,second_n) AND -1 IN (first_n,second_n)))`),
  check("erp_rule_anchor",sql`(cadence='biweekly')=(anchor_week IS NOT NULL)`),
  check("erp_rule_anchor_day",sql`anchor_week IS NULL OR extract(isodow FROM anchor_week)=1`)]).enableRLS();
export const erpVisitProgress=pgTable("erp_visit_generation",{
  contractId:uuid("contract_id").primaryKey(),introducedOn:date("introduced_on").notNull(),
  coveredUntil:date("covered_until"),attemptedAt:time("attempted_at"),
},t=>[
  foreignKey({ name: "erp_visit_generation_contract_id_fkey", columns: [t.contractId], foreignColumns: [subscriptionTerms.contractId] }),
  index("erp_visit_generation_queue").on(t.attemptedAt,t.contractId)]).enableRLS();
export const erpVisits = pgTable("erp_visits", {
  surveyEligible:boolean("survey_eligible").notNull().default(false),ruleId:uuid("rule_id"),occurrenceKey:text("occurrence_key"),nominalOn:date("nominal_on"),reviewReason:text("review_reason"),assignmentReview:boolean("assignment_review").notNull().default(false),
  ...recordColumns(),clientId:uuid("client_id").notNull(),siteId:uuid("site_id").notNull(),contractId:uuid("contract_id"),
  siteConfirmedBy:uuid("site_confirmed_by"),siteConfirmReason:text("site_confirm_reason"),
  assignedTo:uuid("assigned_to").notNull(),purpose:text("purpose"),
  creationKey:uuid("creation_key").notNull().unique("erp_visits_creation_key_key"),inputHash:text("input_hash").notNull(),createdBy:uuid("created_by"),
  dueOn:date("due_on"),startsAt:clockTime("starts_at"),endsAt:clockTime("ends_at"),
  state:text("state",{enum:["scheduled","postponed","done","cancelled","missed"]}).notNull().default("scheduled"),
  reason:text("reason"),actualOn:date("actual_on"),completedAt:time("completed_at"),completedBy:uuid("completed_by"),
  followsVisitId:uuid("follows_visit_id"),manualOverride:boolean("manual_override").notNull().default(false),version:integer("version").notNull().default(1)
},t=>[
  foreignKey({ name: "erp_visits_site_confirmed_by_fkey", columns: [t.siteConfirmedBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visits_assigned_to_fkey", columns: [t.assignedTo], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visits_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visits_completed_by_fkey", columns: [t.completedBy], foreignColumns: [erpStaff.id] }),
  unique("erp_visit_once_per_slot").on(t.contractId,t.occurrenceKey),foreignKey({name:"erp_visit_rule_contract",columns:[t.ruleId,t.contractId],foreignColumns:[erpVisitRules.id,erpVisitRules.contractId]}),
  check("erp_visit_origin",sql`num_nonnulls(rule_id,occurrence_key,nominal_on)=0 OR (contract_id IS NOT NULL AND num_nonnulls(rule_id,occurrence_key,nominal_on)=3)`),
  check("erp_visits_state_check",sql`state IN ('scheduled','done','cancelled','missed','postponed')`),
  check("erp_visits_version_check",sql`version>0`),
  check("erp_visits_site_proof_check",sql`num_nonnulls(site_confirmed_by,site_confirm_reason) IN (0,2)`),
  check("erp_visits_due_check",sql`due_on IS NOT NULL OR state IN ('postponed','cancelled')`),
  check("erp_visits_slot_check",sql`num_nonnulls(starts_at,ends_at)=0 OR (num_nonnulls(starts_at,ends_at)=2 AND due_on IS NOT NULL AND starts_at<ends_at)`),
  check("erp_visits_reason_check",sql`state NOT IN ('cancelled','missed','postponed') OR nullif(btrim(reason),'') IS NOT NULL`),
  check("erp_visits_completed_check",sql`(state='done' AND num_nonnulls(actual_on,completed_at,completed_by)=3) OR (state<>'done' AND num_nonnulls(actual_on,completed_at,completed_by)=0)`),
  unique("erp_visits_id_site_id_key").on(t.id,t.siteId),foreignKey({name: "erp_visits_site_id_client_id_fkey", columns: [t.siteId,t.clientId],foreignColumns:[erpSites.id,erpSites.clientId]}),
  foreignKey({name: "erp_visits_contract_id_client_id_fkey", columns: [t.contractId,t.clientId],foreignColumns:[signContracts.id,signContracts.clientId]}),
  foreignKey({name: "erp_visits_follows_visit_id_fkey", columns: [t.followsVisitId],foreignColumns:[t.id]}),
  index("erp_visits_today").on(t.assignedTo,t.dueOn,t.startsAt,t.id).where(sql`archived_at IS NULL`),
  index("erp_visits_calendar").on(t.dueOn,t.siteId).where(sql`archived_at IS NULL`)]).enableRLS();
export const erpVisitOccurrenceLinks=pgTable("erp_visit_occurrence_links",{
  contractId:uuid("contract_id").notNull(),occurrenceKey:text("occurrence_key").notNull(),ruleId:uuid("rule_id").notNull(),
  nominalOn:date("nominal_on").notNull(),visitId:uuid("visit_id").notNull().unique("erp_visit_occurrence_links_visit_id_key"),siteId:uuid("site_id").notNull(),
  recordedBy:uuid("recorded_by").notNull(),reason:text("reason").notNull(),recordedAt:time("recorded_at").notNull().defaultNow()
},t=>[
  foreignKey({ name: "erp_visit_occurrence_links_recorded_by_fkey", columns: [t.recordedBy], foreignColumns: [erpStaff.id] }),
  primaryKey({name:"erp_visit_occurrence_links_pkey",columns:[t.contractId,t.occurrenceKey]}),
  foreignKey({name: "erp_visit_occurrence_links_rule_id_contract_id_fkey", columns: [t.ruleId,t.contractId],foreignColumns:[erpVisitRules.id,erpVisitRules.contractId]}),
  foreignKey({name: "erp_visit_occurrence_links_visit_id_site_id_fkey", columns: [t.visitId,t.siteId],foreignColumns:[erpVisits.id,erpVisits.siteId]})]).enableRLS();
export const erpVisitReasonHistory = pgTable("erp_visit_reason_history", {
  visitId: uuid("visit_id").notNull(),
  version: integer("version").notNull(),
  kind: text("kind", {enum:["overlap","postponed","cancelled","missed","keep","separate"]}).notNull(),
  staffId: uuid("staff_id").notNull(),
  reason: text("reason").notNull(),
  createdAt: time("created_at").notNull().defaultNow(),
}, t => [
  foreignKey({ name: "erp_visit_reason_history_visit_id_fkey", columns: [t.visitId], foreignColumns: [erpVisits.id] }),
  foreignKey({ name: "erp_visit_reason_history_staff_id_fkey", columns: [t.staffId], foreignColumns: [erpStaff.id] }),
  primaryKey({name:"erp_visit_reason_history_pkey",columns:[t.visitId,t.version,t.kind]}),
  check("erp_visit_reason_history_version_check", sql`version>0`),
  check("erp_visit_reason_history_kind_check", sql`kind IN ('overlap','postponed','cancelled','missed','keep','separate')`),
]).enableRLS();
export const erpAssetReplacements=pgTable("erp_asset_replacements",{
  id:uuid("id").primaryKey().defaultRandom(),siteId:uuid("site_id").notNull(),oldId:uuid("old_id").notNull(),newId:uuid("new_id").notNull(),createdAt:time("created_at").notNull().defaultNow(),oldLocation:text("old_location"),oldName:text("old_name").notNull(),newName:text("new_name").notNull(),
  visitId:uuid("visit_id"),workedOn:date("worked_on").notNull(),quantity:integer("quantity").notNull(),reason:text("reason").notNull(),
  staffId:uuid("staff_id").notNull(),creationKey:uuid("creation_key").notNull().unique("erp_asset_replacements_creation_key_key"),inputHash:text("input_hash").notNull(),
},t=>[
  foreignKey({ name: "erp_asset_replacements_staff_id_fkey", columns: [t.staffId], foreignColumns: [erpStaff.id] }),
  check("erp_asset_replacements_quantity_check",sql`quantity>0`),
  check("erp_asset_replacements_different_check",sql`old_id<>new_id`),
  foreignKey({name: "erp_asset_replacements_old_id_site_id_fkey", columns: [t.oldId,t.siteId],foreignColumns:[erpSiteAssets.id,erpSiteAssets.siteId]}),
  foreignKey({name: "erp_asset_replacements_new_id_site_id_fkey", columns: [t.newId,t.siteId],foreignColumns:[erpSiteAssets.id,erpSiteAssets.siteId]}),
  foreignKey({name: "erp_asset_replacements_visit_id_site_id_fkey", columns: [t.visitId,t.siteId],foreignColumns:[erpVisits.id,erpVisits.siteId]})]).enableRLS();
export const erpVisitReminders=pgTable("erp_visit_reminders",{
  id:uuid("id").primaryKey().defaultRandom(),staffId:uuid("staff_id").notNull(),visitOn:date("visit_on").notNull(),
  state:text("state",{enum:["pending","claimed","sending","sent","off","review","missed"]}).notNull(),
  claimedAt:time("claimed_at"),attempts:integer("attempts").notNull().default(0),resultAt:time("result_at"),
},t=>[
  foreignKey({ name: "erp_visit_reminders_staff_id_fkey", columns: [t.staffId], foreignColumns: [erpStaff.id] }),
  check("erp_visit_reminders_state_check",sql`state IN ('pending','claimed','sending','sent','off','review','missed')`),
  unique("erp_visit_reminders_staff_id_visit_on_key").on(t.staffId,t.visitOn),index("erp_reminder_due").on(t.visitOn,t.state)]).enableRLS();

export const visitChecks = pgTable("erp_visit_checks", {
  visitId: uuid("visit_id").primaryKey(),
  items: jsonb("items").$type<import("./erp-visit-report").CheckItem[]>().notNull(),
  internalNote: text("internal_note").notNull(),
  customerNote: text("customer_note").notNull(),
  nextAdvice: text("next_advice").notNull(),
  generalReason: text("general_reason").notNull(),
  noPhotoReason: text("no_photo_reason").notNull(),
  included: jsonb("included").$type<string[]>().notNull(),
  excluded: jsonb("excluded").$type<{ key: string; reason: string }[]>().notNull(),
  version: integer("version").notNull().default(1),
  saveKey: uuid("save_key"),
  saveHash: text("save_hash"),
  savedBy: uuid("saved_by").notNull(),
  savedAt: time("saved_at").defaultNow().notNull(),
  frozen: boolean("frozen").notNull().default(false),
  purgedAt: time("purged_at"),
}, t => [
  foreignKey({ name: "erp_visit_checks_visit_id_fkey", columns: [t.visitId], foreignColumns: [erpVisits.id] }),
  foreignKey({ name: "erp_visit_checks_saved_by_fkey", columns: [t.savedBy], foreignColumns: [erpStaff.id] }),
]).enableRLS();
export const fieldPhotos = pgTable("erp_field_photos", {
  id: uuid("id").primaryKey().defaultRandom(),
  siteId: uuid("site_id").notNull(),
  visitId: uuid("visit_id"),
  assetId: uuid("asset_id"),
  requestId: uuid("service_request_id"),
  itemId: uuid("item_id"),
  objectKey: text("object_key").unique("erp_field_photos_object_key_key").notNull(),
  reportKey: text("report_object_key").unique("erp_field_photos_report_object_key_key").notNull(),
  state: text("state").notNull(),
  hash: text("sha256").notNull(),
  bytes: integer("bytes").notNull(),
  reportHash: text("report_sha256").notNull(),
  reportBytes: integer("report_bytes").notNull(),
  stage: text("stage", { enum: ["before", "after"] }).notNull(),
  caption: text("caption").notNull(),
  include: boolean("include_in_report").notNull().default(false),
  key: uuid("request_key").notNull(),
  inputHash: text("input_hash").notNull(),
  createdBy: uuid("created_by").notNull(),
  createdAt: time("created_at").notNull().defaultNow(),
  retainUntil: date("retain_until"),
  purgedAt: time("purged_at"),
  releasedAt: time("released_at"),
  archivedAt: time("archived_at"),
}, t => [
  foreignKey({ name: "erp_field_photos_site_id_fkey", columns: [t.siteId], foreignColumns: [erpSites.id] }),
  foreignKey({ name: "erp_field_photos_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_field_photos_visit_id_site_id_fkey", columns: [t.visitId, t.siteId], foreignColumns: [erpVisits.id, erpVisits.siteId] }),
  foreignKey({ name: "erp_field_photos_asset_id_site_id_fkey", columns: [t.assetId, t.siteId], foreignColumns: [erpSiteAssets.id, erpSiteAssets.siteId] }),
  foreignKey({ name: "erp_field_photos_item_id_site_id_fkey", columns: [t.itemId, t.siteId], foreignColumns: [erpSiteAssets.id, erpSiteAssets.siteId] }),
  foreignKey({ name:"erp_photo_request_fk", columns:[t.requestId,t.siteId],foreignColumns:[serviceRequests.id,serviceRequests.siteId] }),
  index("erp_photo_key_history").on(t.key),
  uniqueIndex("erp_photo_active_key").on(t.key).where(sql`state IN ('reserved','ready')`),
  uniqueIndex("field_one_asset_photo").on(t.assetId).where(sql`asset_id IS NOT NULL AND archived_at IS NULL AND state='ready'`),
  index('field_photo_visit').on(t.visitId).where(sql`archived_at IS NULL`),
  index('field_photo_request').on(t.requestId).where(sql`archived_at IS NULL`),
  index('field_photo_asset').on(t.assetId).where(sql`archived_at IS NULL`),
]).enableRLS();
export const visitReports = pgTable("erp_visit_reports", {
  id: uuid("id").primaryKey().defaultRandom(),
  visitId: uuid("visit_id").notNull(),
  rev: integer("rev").notNull(),
  driveRequested: boolean("drive_requested").notNull().default(false),
  privateSnapshot: jsonb("private_snapshot"),
  content: jsonb("content").$type<import("./erp-visit-report").PublicReport>(),
  pdf: pdfBytes("pdf"),
  hash: text("sha256").notNull(),
  key: uuid("request_key").notNull().unique("erp_visit_reports_request_key_key"),
  inputHash: text("input_hash").notNull(),
  reason: text("reason"),
  retainUntil: date("retain_until"),
  holdUntil: date("hold_until"),
  holdReason: text("hold_reason"),
  purgedAt: time("purged_at"),
  createdBy: uuid("created_by").notNull(),
  createdAt: time("created_at").defaultNow().notNull(),
}, t => [
  foreignKey({ name: "erp_visit_reports_visit_id_fkey", columns: [t.visitId], foreignColumns: [erpVisits.id] }),
  foreignKey({ name: "erp_visit_reports_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  unique("erp_visit_reports_visit_id_rev_key").on(t.visitId,t.rev),unique("erp_visit_reports_id_visit_id_key").on(t.id,t.visitId)]).enableRLS();
export const visitRecipients = pgTable("erp_visit_recipients", {
  id: uuid("id").primaryKey().defaultRandom(),
  reportId: uuid("report_id").notNull(),
  recipient: text("recipient"),
  replyTo: text("reply_to"),
  subject: text("subject"),
  source: text("source"),
  includeSurvey: boolean("include_survey").notNull().default(false),
  fingerprint: text("fingerprint").notNull(),
  verifiedBy: uuid("verified_by").notNull(),
  verifiedAt: time("verified_at").notNull().defaultNow(),
  purgedAt: time("purged_at"),
}, t => [
  foreignKey({ name: "erp_visit_recipients_report_id_fkey", columns: [t.reportId], foreignColumns: [visitReports.id] }),
  foreignKey({ name: "erp_visit_recipients_verified_by_fkey", columns: [t.verifiedBy], foreignColumns: [erpStaff.id] }),
  unique("erp_visit_recipients_id_report_id_key").on(t.id,t.reportId)]).enableRLS();
export const visitDeliveries = pgTable("erp_visit_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  reportId: uuid("report_id").notNull(),
  approvalId: uuid("approval_id").unique("erp_visit_deliveries_approval_id_key").notNull(),
  mode: text("mode").notNull(),
  state: text("state").notNull(),
  messageId: text("message_id").unique("erp_visit_deliveries_message_id_key"),
  claimedAt: time("claimed_at"),
  resultAt: time("result_at"),
  deliveredBy: uuid("delivered_by"),
  attempts: integer("attempts").notNull().default(0),
  errorClass: text("error_class"),
}, t => [
  foreignKey({ name: "erp_visit_deliveries_delivered_by_fkey", columns: [t.deliveredBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_deliveries_report_id_approval_id_fkey", columns: [t.reportId,t.approvalId],foreignColumns:[erpApprovals.visitReportId,erpApprovals.id] })]).enableRLS();
export const visitDriveCopies = pgTable("erp_visit_drive_copies", {
  id: uuid("id").primaryKey().defaultRandom(),
  reportId: uuid("report_id").notNull(),
  selectedBy: uuid("selected_by").notNull(),
  connectionId: uuid("connection_id").notNull(),
  folder: text("folder_id").notNull(),
  fileId: text("file_id"),
  hash: text("sha256"),
  state: text("state", { enum: ["pending", "uploading", "stored", "review", "paused"] }).notNull(),
  attempts: integer("attempts").default(0).notNull(),
  due: time("next_at").notNull().defaultNow(),
  checked: time("checked_at"),
  errorClass: text("error_class"),
}, t => [
  foreignKey({ name: "erp_visit_drive_copies_report_id_fkey", columns: [t.reportId], foreignColumns: [visitReports.id] }),
  foreignKey({ name: "erp_visit_drive_copies_selected_by_fkey", columns: [t.selectedBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_drive_copies_connection_id_fkey", columns: [t.connectionId], foreignColumns: [driveConnections.id] }),
  unique("erp_visit_drive_copies_report_id_connection_id_folder_id_key").on(t.reportId,t.connectionId,t.folder),unique("erp_visit_drive_copies_connection_id_file_id_key").on(t.connectionId,t.fileId)]).enableRLS();

export const visitExtras = pgTable(
  "erp_visit_extras",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    visitId: uuid("visit_id").notNull(),
    assetId: uuid("asset_id"),
    item: text("item").notNull(),
    quantity: integer("quantity").notNull(),
    unitSupply: whole("unit_supply").notNull(),
    taxType: text("tax_type", { enum: taxTypes }).notNull(),
    basis: text("basis").notNull(),
    targetMonth: date("target_month"),
    batchVersion: integer("batch_version").notNull(),
    confirmedBy: uuid("confirmed_by"),
    proxyReason: text("proxy_reason"),
    confirmedLabel: text("confirmed_label"),
    confirmedAt: time("confirmed_at"),
    ownerBy: uuid("owner_by"),
    ownerAt: time("owner_at"),
    ownerReason: text("owner_reason"),
    holdReason: text("hold_reason"),
    billId: uuid("bill_id"),
    lineNo: integer("bill_line_no"),
    billedLine: jsonb("billed_line").$type<BillLine>(),
    allocatedAt: time("allocated_at"),
    billVersion: whole("bill_version"),
    resolutionKey: uuid("resolution_key"),
    resolutionHash: text("resolution_hash"),
    resolutionBy: uuid("resolution_by"),
    resolutionReason: text("resolution_reason"),
    correctsId: uuid("corrects_id"),
    correctionReason: text("correction_reason"),
    creationKey: uuid("creation_key").notNull().unique("erp_visit_extras_creation_key_key"),
    inputHash: text("input_hash").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: time("created_at").notNull().defaultNow(),
    archivedAt: time("archived_at"),
  },
  (t) => [
  foreignKey({ name: "erp_visit_extras_visit_id_fkey", columns: [t.visitId], foreignColumns: [erpVisits.id] }),
  foreignKey({ name: "erp_visit_extras_asset_id_fkey", columns: [t.assetId], foreignColumns: [erpSiteAssets.id] }),
  foreignKey({ name: "erp_visit_extras_confirmed_by_fkey", columns: [t.confirmedBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_extras_owner_by_fkey", columns: [t.ownerBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_extras_bill_id_fkey", columns: [t.billId], foreignColumns: [erpBills.id] }),
  foreignKey({ name: "erp_visit_extras_resolution_by_fkey", columns: [t.resolutionBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_visit_extras_corrects_id_fkey", columns: [t.correctsId], foreignColumns: [t.id] }),
  foreignKey({ name: "erp_visit_extras_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  unique("erp_visit_extras_bill_id_bill_line_no_key").on(t.billId, t.lineNo),
    uniqueIndex("erp_extra_one_correction").on(t.correctsId).where(sql`archived_at IS NULL`),
  ],
).enableRLS();

export const serviceRequests = pgTable("erp_service_requests", {
  id: uuid("id").defaultRandom().primaryKey(), siteId: uuid("site_id").notNull(), clientId: uuid("client_id").notNull(),
  assignedTo: uuid("assigned_to").notNull(), createdBy: uuid("created_by").notNull(),
  receivedAt: time("received_at").notNull().defaultNow(), channel: text("channel",{enum:["phone","email","kakao","web"]}).notNull(),
  sourceKind: text("source_kind"), sourceId: text("source_id"), key: uuid("creation_key").notNull().unique("erp_service_requests_creation_key_key"),
  inputHash: text("input_hash").notNull(), body:text("body"), priority:text("priority",{enum:["normal","urgent"]}).notNull(),
  state:text("state",{enum:["received","scheduled","resolved","closed"]}).notNull().default("received"),
  result:text("result"), remoteReason:text("remote_reason"), replyVia:text("reply_via"), repliedAt:time("replied_at"),
  repliedBy:uuid("replied_by"), replySummary:text("reply_summary"), closeReason:text("close_reason"), closedAt:time("closed_at"),
  previousId:uuid("previous_id"), purgedAt:time("purged_at"), version:integer("version").notNull().default(1),
},t=>[
  unique("erp_request_web_source").on(t.sourceKind,t.sourceId),unique("erp_request_site_pair").on(t.id,t.siteId),
  foreignKey({name:"erp_request_site_client",columns:[t.siteId,t.clientId],foreignColumns:[erpSites.id,erpSites.clientId]}),
  foreignKey({name:"erp_request_assignee",columns:[t.assignedTo],foreignColumns:[erpStaff.id]}),
  foreignKey({name:"erp_request_creator",columns:[t.createdBy],foreignColumns:[erpStaff.id]}),
  foreignKey({name:"erp_request_responder",columns:[t.repliedBy],foreignColumns:[erpStaff.id]}),
  foreignKey({name:"erp_request_previous",columns:[t.previousId,t.siteId],foreignColumns:[t.id,t.siteId]}),
  index("erp_request_queue").on(t.assignedTo,t.state,t.receivedAt),
]).enableRLS();
export const requestVisits=pgTable("erp_request_visits",{
  requestId:uuid("request_id").notNull(), visitId:uuid("visit_id").notNull(), siteId:uuid("site_id").notNull(),
  linkedAt:time("linked_at").notNull().defaultNow(),releasedAt:time("released_at"),
},t=>[primaryKey({name:"erp_request_visits_pkey",columns:[t.requestId,t.visitId]}),
  foreignKey({name:"erp_request_link_request",columns:[t.requestId,t.siteId],foreignColumns:[serviceRequests.id,serviceRequests.siteId]}),
  foreignKey({name:"erp_request_link_visit",columns:[t.visitId,t.siteId],foreignColumns:[erpVisits.id,erpVisits.siteId]}),
  uniqueIndex("erp_request_one_visit").on(t.requestId).where(sql`released_at IS NULL`),
  index("erp_requests_by_visit").on(t.visitId),
]).enableRLS();
export const visitSurveys=pgTable("erp_visit_surveys",{
  id:uuid("id").defaultRandom().primaryKey(),visitId:uuid("visit_id").notNull(),reportId:uuid("report_id").notNull(),
  approvalId:uuid("approval_id").notNull().unique("erp_visit_surveys_approval_id_key"), contractId:uuid("contract_id"),month:date("visit_month"),
  state:text("state",{enum:["reserved","released","open","answered","revoked","expired"]}).notNull(),
  tokenHash:text("token_hash").unique("erp_visit_surveys_token_hash_key"),expiresAt:time("expires_at"),
  score:integer("score"),comment:text("comment"),answeredAt:time("answered_at"),purgedAt:time("purged_at"),
  taskId:uuid("task_id").unique("erp_visit_surveys_task_id_key"),
},t=>[
  foreignKey({name:"erp_survey_report",columns:[t.reportId,t.visitId],foreignColumns:[visitReports.id,visitReports.visitId]}),
  foreignKey({name:"erp_survey_approval",columns:[t.reportId,t.approvalId],foreignColumns:[erpApprovals.visitReportId,erpApprovals.id]}),
  foreignKey({name:"erp_survey_contract",columns:[t.contractId],foreignColumns:[signContracts.id]}),
  foreignKey({name:"erp_survey_task",columns:[t.taskId],foreignColumns:[erpTasks.id]}),
  uniqueIndex("erp_survey_one_visit").on(t.visitId).where(sql`state<>'released'`),
  uniqueIndex("erp_survey_recurring_month").on(t.contractId,t.month).where(sql`contract_id IS NOT NULL AND state<>'released'`),
]).enableRLS();
export const surveyOptOuts=pgTable("erp_survey_opt_outs",{
  id:uuid("id").defaultRandom().primaryKey(),siteId:uuid("site_id").notNull(),fingerprint:text("fingerprint").notNull(),
  recordedBy:uuid("recorded_by").notNull(),recordedAt:time("recorded_at").notNull().defaultNow(),
  releasedAt:time("released_at"),releasedBy:uuid("released_by"),releaseReason:text("release_reason"),
},t=>[foreignKey({name:"erp_opt_site",columns:[t.siteId],foreignColumns:[erpSites.id]}),
  foreignKey({name:"erp_opt_recorder",columns:[t.recordedBy],foreignColumns:[erpStaff.id]}),
  foreignKey({name:"erp_opt_releaser",columns:[t.releasedBy],foreignColumns:[erpStaff.id]}),
  uniqueIndex("erp_survey_opt_active").on(t.siteId,t.fingerprint).where(sql`released_at IS NULL`),
]).enableRLS();

// 구독·고정비(대표 전용). 해지는 보관으로 남기고 행을 지우지 않는다. docs/erp/COSTS-01.sql과 같은 이름·제약.
export const erpCosts = pgTable("erp_costs", {
  id: uuid("id").defaultRandom().primaryKey(), name: text("name").notNull(),
  category: text("category", { enum: costCategories }).notNull(), cycle: text("cycle", { enum: costCycles }).notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(), currency: text("currency", { enum: costCurrencies }).notNull(),
  anchorOn: date("anchor_on").notNull(), autoRenew: boolean("auto_renew").notNull().default(true),
  paymentAlias: text("payment_alias"), memo: text("memo"), version: integer("version").notNull().default(1),
  creationKey: uuid("creation_key").notNull().unique("erp_costs_creation_key_key"), inputHash: text("input_hash").notNull(),
  changeKey: uuid("change_key"), changeHash: text("change_hash"),
  createdBy: uuid("created_by").notNull(), updatedBy: uuid("updated_by").notNull(),
  createdAt: time("created_at").notNull().defaultNow(), updatedAt: time("updated_at").notNull().defaultNow(), archivedAt: time("archived_at"),
}, t => [
  foreignKey({ name: "erp_costs_created_by_fkey", columns: [t.createdBy], foreignColumns: [erpStaff.id] }),
  foreignKey({ name: "erp_costs_updated_by_fkey", columns: [t.updatedBy], foreignColumns: [erpStaff.id] }),
  check("erp_cost_name", sql`btrim(name)<>'' AND char_length(name)<=60`),
  check("erp_cost_category", sql`category IN ('hosting','database','domain','email','software','other')`),
  check("erp_cost_cycle", sql`cycle IN ('monthly','yearly')`),
  check("erp_cost_amount", sql`amount>0 AND amount<=100000000`),
  check("erp_cost_currency", sql`currency IN ('KRW','USD') AND (currency<>'KRW' OR amount=trunc(amount))`),
  check("erp_cost_anchor", sql`anchor_on BETWEEN '2000-01-01' AND '2099-12-31'`),
  check("erp_cost_alias", sql`payment_alias IS NULL OR (btrim(payment_alias)<>'' AND char_length(payment_alias)<=40)`),
  check("erp_cost_memo", sql`memo IS NULL OR (btrim(memo)<>'' AND char_length(memo)<=500)`),
  check("erp_cost_version", sql`version>0`),
  check("erp_cost_hashes", sql`input_hash ~ '^[0-9a-f]{64}$' AND num_nonnulls(change_key,change_hash) IN (0,2) AND (change_hash IS NULL OR change_hash ~ '^[0-9a-f]{64}$')`),
]).enableRLS();
export const erpCostChannels = pgTable("erp_cost_channels", {
  costId: uuid("cost_id").notNull(), channelId: uuid("channel_id").notNull(),
}, t => [
  primaryKey({ name: "erp_cost_channels_pkey", columns: [t.costId, t.channelId] }),
  foreignKey({ name: "erp_cost_channels_cost_id_fkey", columns: [t.costId], foreignColumns: [erpCosts.id] }),
  foreignKey({ name: "erp_cost_channels_channel_id_fkey", columns: [t.channelId], foreignColumns: [erpChannels.id] }),
  index("erp_cost_channels_channel").on(t.channelId),
]).enableRLS();
export const erpCostSettings = pgTable("erp_cost_settings", {
  id: integer("id").primaryKey(), usdKrw: numeric("usd_krw", { precision: 8, scale: 2 }),
  updatedBy: uuid("updated_by"), updatedAt: time("updated_at"),
}, t => [
  foreignKey({ name: "erp_cost_settings_updated_by_fkey", columns: [t.updatedBy], foreignColumns: [erpStaff.id] }),
  check("erp_cost_settings_one", sql`id=1`),
  check("erp_cost_settings_rate", sql`usd_krw IS NULL OR usd_krw>0`),
  check("erp_cost_settings_writer", sql`num_nonnulls(updated_by,updated_at) IN (0,2)`),
]).enableRLS();
