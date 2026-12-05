import { eq, sql } from "drizzle-orm";
import { fieldPhotos } from "../../shared/erp-schema";
import { FieldPhotos } from "./field-photos";
import { type BillingDb } from "./billing-records";
import { withErpJobLock } from "./job-lock";
// 계약 없는 방문과 서명 단건은 방문일(미방문은 마지막 변경일)을 기준으로 한다.
const expiry =
  sql`(CASE WHEN c.service_kind='monthly' THEN coalesce(least(s.stop_on,s.current_end_on),nullif(q.terms->'serviceTerms'->>'endOn','')::date)
 ELSE coalesce(nullif(q.terms->'serviceTerms'->>'endOn','')::date,v.actual_on,(v.updated_at AT TIME ZONE 'Asia/Seoul')::date) END + interval '3 years')::date`;
const clearCheck =
  sql`internal_note='',customer_note='',next_advice='',general_reason='',no_photo_reason='',included='[]',excluded='[]',items='[]',purged_at=now()`;
export async function maintainFieldReports(db: BillingDb, photos: FieldPhotos) {
  await withErpJobLock(db, "erp-visit-reports/retention", undefined, async (job) => {
    await job.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE public.erp_visit_deliveries SET state='review',error_class='receipt',result_at=now()
    WHERE state='sending' AND claimed_at<now()-interval '15 minutes'`,
      );
      await tx.execute(
        sql`UPDATE public.erp_field_photos p SET state='purging' WHERE p.state IN ('ready','reserved') AND
    (p.state='reserved' AND p.created_at<=now()-interval '24 hours'
     OR p.retain_until<=(now() AT TIME ZONE 'Asia/Seoul')::date
     OR EXISTS(SELECT FROM public.erp_visits v WHERE v.id=p.visit_id AND v.state IN ('done','cancelled','missed') AND
       coalesce(v.completed_at,v.updated_at)+interval '1 year'<=now())
     OR EXISTS(SELECT FROM public.erp_site_assets a WHERE a.id=p.asset_id AND (a.archived_at IS NOT NULL OR a.state='retired') AND
       coalesce(a.archived_at,a.updated_at)+interval '1 year'<=now()))
    AND NOT EXISTS(SELECT FROM public.erp_visit_reports r WHERE r.visit_id=p.visit_id AND r.hold_until>(now() AT TIME ZONE 'Asia/Seoul')::date)`,
      );
      const expired = await tx.execute<{ id: string; visit_id: string; until: string }>(
        sql`SELECT r.id,r.visit_id,h.until::text FROM public.erp_visit_reports r
    JOIN public.erp_visits v ON v.id=r.visit_id LEFT JOIN public.erp_contracts c ON c.id=v.contract_id
    LEFT JOIN public.erp_subscription_terms s ON s.contract_id=c.id LEFT JOIN public.erp_quote_revisions q ON q.id=c.revision_id
    CROSS JOIN LATERAL (SELECT ${expiry} AS until) h
    WHERE r.purged_at IS NULL AND h.until<=(now() AT TIME ZONE 'Asia/Seoul')::date
      AND coalesce(r.hold_until,h.until)<=(now() AT TIME ZONE 'Asia/Seoul')::date
    ORDER BY r.visit_id,r.rev LIMIT 30 FOR UPDATE OF v,r`,
      );
      await tx.execute(sql`SELECT set_config('simda.field_purge','on',true)`);
      for (const r of expired.rows) {
        await tx.execute(
          sql`UPDATE public.erp_approvals SET state='closed',closed_at=now(),closed_reason='보관 기간 만료' WHERE visit_report_id=${r.id} AND state IN ('pending','approved')`,
        );
        await tx.execute(
          sql`UPDATE public.erp_visit_reports SET pdf=NULL,content=NULL,private_snapshot=NULL,reason=NULL,retain_until=${r.until}::date,purged_at=now() WHERE id=${r.id}`,
        );
        await tx.execute(
          sql`UPDATE public.erp_visit_recipients SET recipient=NULL,reply_to=NULL,subject=NULL,source=NULL,purged_at=now() WHERE report_id=${r.id}`,
        );
        await tx.execute(
          sql`UPDATE public.erp_visit_drive_copies SET state='review',error_class='retention' WHERE report_id=${r.id}`,
        );
        await tx.execute(sql`UPDATE public.erp_visit_checks SET ${clearCheck}
      WHERE visit_id=${r.visit_id} AND NOT EXISTS(SELECT FROM public.erp_visit_reports WHERE visit_id=${r.visit_id} AND purged_at IS NULL)`);
      }
      await tx.execute(
        sql`UPDATE public.erp_visit_checks d SET ${clearCheck} WHERE d.purged_at IS NULL AND d.visit_id IN (
    SELECT v.id FROM public.erp_visits v LEFT JOIN public.erp_contracts c ON c.id=v.contract_id
    LEFT JOIN public.erp_subscription_terms s ON s.contract_id=c.id LEFT JOIN public.erp_quote_revisions q ON q.id=c.revision_id
    WHERE v.state IN ('cancelled','missed') AND ${expiry}<=(now() AT TIME ZONE 'Asia/Seoul')::date
    AND NOT EXISTS(SELECT FROM public.erp_visit_reports r WHERE r.visit_id=v.id))`,
      );
    });
    if (photos.enabled()) {
      const rows = await job.select().from(fieldPhotos).where(eq(fieldPhotos.state, "purging")).limit(32);
      for (const row of rows) await photos.purge(row);
    }
  });
}
