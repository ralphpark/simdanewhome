import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { BillingDb } from "./billing-records";
import { intakeError } from "./intake-log";

export type JobDb = Pick<BillingDb, "select" | "update" | "transaction">;

export async function withErpJobLock<T>(
  db: BillingDb,
  key: string,
  busy: T,
  run: (db: JobDb) => Promise<T>,
): Promise<T> {
  const holder = randomUUID();
  try {
    const lease = await db.execute(sql`INSERT INTO public.erp_job_leases (key, holder, expires_at)
      VALUES (${key}, ${holder}, now() + interval '15 minutes')
      ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE erp_job_leases.expires_at < now() RETURNING holder`);
    if (!lease.rows.length) return busy;
  } catch (error) {
    if (intakeError(error).code === "42P01") return busy;
    throw error;
  }
  try {
    return await run(db);
  } finally {
    try {
      await db.execute(sql`DELETE FROM public.erp_job_leases WHERE key = ${key} AND holder = ${holder}`);
    } catch (error) {
      console.warn("[ERP 작업 잠금 해제 지연]", key, intakeError(error));
    }
  }
}
