import { eq, sql } from "drizzle-orm";
import { fieldPhotos } from "../../shared/erp-schema";
import { assignFieldFollowups } from "./field-followups";
import { FieldPhotos } from "./field-photos";
import { type BillingDb } from "./billing-records";
import { withErpJobLock } from "./job-lock";
export async function maintainFieldReports(db: BillingDb, photos: FieldPhotos) {
  await withErpJobLock(db, "erp-visit-reports/retention", undefined, async (job) => {
    await job.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE public.erp_visit_deliveries SET state='review',error_class='receipt',result_at=now()
    WHERE state='sending' AND claimed_at<now()-interval '15 minutes'`,
      );
      await tx.execute(sql`SELECT public.erp_purge_field_reports()`);
    });
    await job.transaction(async tx=>{
      await tx.execute(sql`UPDATE public.erp_service_requests SET body=NULL,result=NULL,remote_reason=NULL,reply_summary=NULL,close_reason=NULL,purged_at=now() WHERE closed_at<now()-interval '1 year' AND purged_at IS NULL`);
      await tx.execute(sql`UPDATE public.erp_visit_surveys SET comment=NULL,purged_at=now() WHERE answered_at<now()-interval '1 year' AND purged_at IS NULL`);
      await tx.execute(sql`UPDATE public.erp_visit_surveys SET state='expired' WHERE state='open' AND expires_at<=now()`);
    });
    await job.transaction((tx) => assignFieldFollowups(tx));
    if (photos.enabled()) {
      const rows = await job.select().from(fieldPhotos).where(eq(fieldPhotos.state, "purging")).limit(32);
      for (const row of rows) await photos.purge(row);
    }
  });
}
