import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { erpActivity, erpChannels, erpClients, erpSites } from "../../shared/erp-schema";
import type { db as appDb } from "../db";
import { invalidateMasterBills } from "./billing-records";
import { planImport, type ImportGroup } from "./notion-import";

type ImportTx = Parameters<Parameters<typeof appDb.transaction>[0]>[0];
export async function lockImport(tx: ImportTx, dryRun: boolean) {
  if (dryRun) await tx.execute(sql`SET TRANSACTION READ ONLY`);
  else await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('simda.erp.notion-import'))`);
}

// Only the explicit CLI invocation imports the database adapter.
export async function importGroups(db: Pick<typeof appDb, "transaction">, groups: ImportGroup[], dryRun: boolean) {
  return db.transaction(async tx => {
    await lockImport(tx, dryRun);

    const clientIds = groups.filter(g => g.entity === "client").map(g => g.sourceId);
    const channelIds = groups.filter(g => g.entity === "channel").map(g => g.sourceId);
    const clientQuery = tx.select().from(erpClients).where(inArray(erpClients.sourceId, clientIds));
    const siteQuery = tx.select().from(erpSites).where(inArray(erpSites.sourceId, clientIds));
    const channelQuery = tx.select().from(erpChannels).where(inArray(erpChannels.sourceId, channelIds));
    const client = await (dryRun ? clientQuery : clientQuery.for("update"));
    const site = await (dryRun ? siteQuery : siteQuery.for("update"));
    const channel = await (dryRun ? channelQuery : channelQuery.for("update"));
    // The same row locks serialize ERP edits. Read audit events *after* acquiring them
    // so a just-committed edit remains visible under READ COMMITTED.
    const audit = erpActivity;
    const latestMicros = (condition: SQL) => sql<string | null>`(extract(epoch from
      (max(${audit.createdAt}) filter (where ${condition}))) * 1000000)::bigint::text`;
    const recordIds = [...client.map(r => r.id), ...site.map(r => r.id), ...channel.map(r => r.id)];
    const history = await tx.select({
      entity: audit.entity, entityId: audit.entityId, lastImport: latestMicros(eq(audit.action, "import")),
      lastEdit: latestMicros(inArray(audit.action, ["update", "archive", "restore"])),
    }).from(audit).where(and(
      inArray(audit.entityId, recordIds), inArray(audit.entity, ["client", "site", "channel"]),
      inArray(audit.action, ["import", "update", "archive", "restore"]),
    )).groupBy(audit.entity, audit.entityId);
    const steps = planImport(groups, { client, site, channel }, history);
    if (!dryRun) {
      for (const step of steps) {
        if (step.action === "unchanged" || step.action === "protected") continue;
        const keys = { id: step.id, sourceId: step.sourceId };
        const updatedAt = sql`now()`;
        switch (step.entity) {
          case "client":
            await tx.insert(erpClients).values({ ...keys, ...step.data })
              .onConflictDoUpdate({ target: erpClients.sourceId, set: { ...step.data, updatedAt } });
            break;
          case "site":
            await tx.insert(erpSites).values({ ...keys, ...step.data })
              .onConflictDoUpdate({ target: erpSites.sourceId, set: { ...step.data, updatedAt } });
            break;
          case "channel":
            await tx.insert(erpChannels).values({ ...keys, ...step.data })
              .onConflictDoUpdate({ target: erpChannels.sourceId, set: { ...step.data, updatedAt } });
            break;
        }
        if (step.action === "update") await invalidateMasterBills(tx, step.entity, step.id, step.changes, null);
        await tx.insert(erpActivity).values({ entity: step.entity, entityId: step.id, action: "import",
          changes: step.changes, createdAt: sql`clock_timestamp()` });
      }
    }
    return steps;
  }, { isolationLevel: dryRun ? "repeatable read" : "read committed" });
}
