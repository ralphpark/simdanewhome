import {
  bigint,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { erpBankTransactions, erpStaff } from "./erp-schema";
import type { HubEnvironment, HubResult } from "./erp-payple";

const time = (n: string) => timestamp(n, { withTimezone: true, mode: "string" });
const won = (n: string) => bigint(n, { mode: "number" });
const env = () => text("environment").$type<HubEnvironment>().notNull();
export const paypleChecks = pgTable(
  "erp_payple_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    environment: env(),
    merchant: text("merchant").notNull(),
    requestedAt: time("requested_at").defaultNow().notNull(),
    dailyOn: date("daily_on"),
    dailyAttempt: integer("daily_attempt"),
    assessment: text("assessment").$type<"accepted" | "review" | "stale">(),
    reviewedBy: uuid("reviewed_by").references(() => erpStaff.id),
    reviewedAt: time("reviewed_at"),
    leaseUntil: time("lease_until"),
    result: jsonb("result").$type<HubResult>(),
    observedAt: time("observed_at"),
    startedAt: time("started_at"),
  },
  (t) => [
    unique().on(t.environment, t.merchant, t.dailyOn, t.dailyAttempt),
    uniqueIndex("erp_payple_one_open").on(t.environment, t.merchant).where(sql`result is null`),
    index("erp_payple_latest").on(t.environment, t.merchant, t.observedAt.desc()),
  ],
).enableRLS();

export const paypleSettings = pgTable("erp_payple_settings", {
  id: integer("id").primaryKey(),
  threshold: won("threshold"),
  dropWon: won("drop_won").notNull().default(1000000),
  dropPercent: integer("drop_percent").notNull().default(50),
  band: text("band").$type<"normal" | "warning" | "negative">(),
  bankField: text("bank_field").$type<"memo" | "party">(),
}).enableRLS();
export const paypleAlerts = pgTable("erp_payple_alerts", {
  id: uuid("id").defaultRandom().primaryKey(),
  snapshotId: uuid("snapshot_id").notNull().references(() => paypleChecks.id),
  staffId: uuid("staff_id").notNull().references(() => erpStaff.id),
  kind: text("kind").notNull(),
  cancelledAt: time("cancelled_at"),
  sentAt: time("sent_at"),
}, (t) => [unique().on(t.snapshotId, t.staffId, t.kind)]).enableRLS();
export const paypleWithdrawals = pgTable(
  "erp_payple_withdrawals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    environment: env(),
    merchant: text("merchant").notNull(),
    accountAlias: text("account_alias").notNull(),
    amount: won("amount").notNull(),
    printContent: text("print_content").notNull(),
    reason: text("reason").notNull(),
    version: integer("version").notNull().default(1),
    startedBy: uuid("started_by").references(() => erpStaff.id),
    startedAt: time("started_at"),
    manualRef: text("manual_ref"),
    netWon: won("net_won"),
    completedAt: time("completed_at"),
    recordedBy: uuid("recorded_by").references(() => erpStaff.id),
    recordedAt: time("recorded_at"),
    candidateBankId: uuid("candidate_bank_id").unique().references(() => erpBankTransactions.id),
    bankId: uuid("bank_id").unique().references(() => erpBankTransactions.id),
    unlinkedAt: time("unlinked_at"),
  },
  (t) => [
    unique().on(t.environment, t.merchant, t.printContent),
    unique().on(t.environment, t.merchant, t.manualRef),
  ],
).enableRLS();
