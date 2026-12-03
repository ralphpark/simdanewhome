import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../../shared/schema";
import type { BillingDb } from "./billing-records";

export type JobDb = Pick<BillingDb, "select" | "update" | "transaction">;

export async function withErpJobLock<T>(
  db: BillingDb,
  key: string,
  busy: T,
  run: (session: JobDb) => Promise<T>,
): Promise<T> {
  const client = await db.$client.connect();
  let acquired = false, discard = true;
  try {
    const lock = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key]);
    acquired = lock.rows[0].locked;
    discard = false;
    return acquired ? await run(drizzle(client, { schema })) : busy;
  } finally {
    try {
      if (acquired) {
        discard = true;
        const unlock = await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0)) AS unlocked", [
          key,
        ]);
        discard = unlock.rows[0]?.unlocked !== true;
      }
    } finally {
      client.release(discard);
    }
  }
}
