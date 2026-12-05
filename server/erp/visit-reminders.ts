import { fieldSchemaPending } from "./intake-log";
import { sql } from "drizzle-orm";
import type { BillingDb } from "./billing-records";
import { plusDays } from "../../shared/erp-subscriptions";
import { seoulDay } from "./billing-domain";
type Notice = { id: string; staffId: string; user: string; visitOn: string; attempt: number };
export function reminderWindow(now: Date) {
  const hour = (now.getUTCHours() + 9) % 24;
  return { tomorrow: plusDays(seoulDay(now), 1), open: hour >= 18 && hour < 21, closed: hour >= 21 };
}
export class VisitReminders {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  claim() {
    const w = reminderWindow(this.clock());
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE erp_visit_reminders SET state='review',result_at=now()
        WHERE state='sending' AND claimed_at<now()-interval '5 minutes'`);
      await tx.execute(
        sql`UPDATE erp_visit_reminders SET state=CASE WHEN attempts>=4 THEN 'off' ELSE 'pending' END WHERE state='claimed' AND claimed_at<now()-interval '5 minutes'`,
      );
      await tx.execute(sql`UPDATE erp_visit_reminders r SET state=CASE WHEN EXISTS(
          SELECT FROM erp_visits v JOIN erp_staff s ON s.id=v.assigned_to AND s.active AND s.archived_at IS NULL
            AND s.slack_user_id IS NOT NULL WHERE v.assigned_to=r.staff_id AND v.due_on=r.visit_on AND v.archived_at IS NULL
            AND v.state IN ('scheduled','postponed')) THEN 'missed' ELSE 'off' END,result_at=now()
        WHERE state='pending' AND (visit_on<${w.tomorrow} OR (visit_on=${w.tomorrow} AND ${w.closed}))`);
      if (!w.open) return null;
      await tx.execute(sql`UPDATE erp_visit_reminders r SET state='off',result_at=now()
        WHERE r.visit_on=${w.tomorrow} AND r.state='pending' AND (r.attempts>=4 OR NOT EXISTS(
          SELECT FROM erp_staff s WHERE s.id=r.staff_id AND s.active AND s.archived_at IS NULL AND s.slack_user_id IS NOT NULL))`);
      const row = await tx.execute<Notice>(sql`WITH candidate AS (
        SELECT r.id,s.slack_user_id FROM erp_visit_reminders r JOIN erp_staff s ON s.id=r.staff_id
        WHERE r.visit_on=${w.tomorrow} AND r.state='pending' AND r.attempts<4 AND s.active AND s.archived_at IS NULL AND s.slack_user_id IS NOT NULL
          AND EXISTS(SELECT FROM erp_visits v WHERE v.assigned_to=s.id AND v.due_on=r.visit_on AND v.archived_at IS NULL AND v.state IN ('scheduled','postponed'))
        ORDER BY r.attempts,r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED)
        UPDATE erp_visit_reminders r SET state='claimed',attempts=r.attempts+1,claimed_at=now()
        FROM candidate c WHERE r.id=c.id RETURNING r.id,r.staff_id AS "staffId",c.slack_user_id AS "user",
          to_char(r.visit_on,'YYYY-MM-DD') AS "visitOn",r.attempts AS attempt`);
      return row.rows[0] ?? null;
    }).catch(error => {
      if (fieldSchemaPending(error)) return null;
      throw error;
    });
  }
  async ready(id: string, attempt: number, user: string) {
    const w = reminderWindow(this.clock());
    if (!w.open) return null;
    const result = await this.db.execute<{ count: number }>(sql`WITH counted AS (
      SELECT r.id,(SELECT count(*)::int FROM erp_visits v WHERE v.assigned_to=r.staff_id AND v.due_on=r.visit_on
        AND v.archived_at IS NULL AND v.state IN ('scheduled','postponed')) AS n
      FROM erp_visit_reminders r JOIN erp_staff s ON s.id=r.staff_id AND s.active AND s.archived_at IS NULL AND s.slack_user_id=${user}
      WHERE r.id=${id} AND r.state='claimed' AND r.attempts=${attempt} AND r.visit_on=${w.tomorrow} FOR UPDATE OF r)
      UPDATE erp_visit_reminders r SET state=CASE WHEN c.n>0 THEN 'sending' WHEN attempts>=4 THEN 'off' ELSE 'pending' END,claimed_at=now()
      FROM counted c WHERE c.id=r.id RETURNING c.n AS count`);
    return result.rows[0]?.count ?? null;
  }
  async finish(id: string, attempt: number, state: "sent" | "review" | "off" | "pending") {
    await this.db.execute(
      sql`UPDATE erp_visit_reminders SET state=${state==="pending"&&attempt>=4?"off":state},result_at=now()
      WHERE id=${id} AND attempts=${attempt} AND ((state='sending' AND ${state} IN ('sent','review','pending'))
       OR (state='claimed' AND ${state} IN ('off','pending','review')))`,
    );
  }
}
