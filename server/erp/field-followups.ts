import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lte, ne, sql } from "drizzle-orm";
import { erpStaff, erpTasks, erpVisits, serviceRequests, visitSurveys } from "../../shared/erp-schema";
import { plusDays } from "../../shared/erp-subscriptions";
import type { BillingTx } from "./billing-records";
import { seoulDay } from "./billing-domain";
import { sha256 } from "./quote-pdf";
import { holidayNotice, holidays } from "./visit-calendar";

// 로그인 잠금은 업무 담당 자격을 바꾸지 않는다. 활성 대표가 돌아오면 보관 작업이 누락분을 채운다.
export async function assignFieldFollowups(tx: BillingTx, target?: { requestId: string } | { surveyId: string }) {
  const [owner] = await tx.select({ id: erpStaff.id }).from(erpStaff).where(
    and(eq(erpStaff.role, "owner"), eq(erpStaff.active, true), isNull(erpStaff.archivedAt)),
  ).orderBy(asc(erpStaff.id)).limit(1).for("share");
  if (!owner) return;
  if (!target || "requestId" in target) {
    const pending = await tx.select({
      id: serviceRequests.id, siteId: serviceRequests.siteId, createdBy: serviceRequests.createdBy,
      receivedAt: serviceRequests.receivedAt,
    }).from(serviceRequests)
      .leftJoin(erpTasks, eq(erpTasks.eventKey, sql`concat('urgent-request/',${serviceRequests.id})`))
      .where(and(eq(serviceRequests.priority, "urgent"), ne(serviceRequests.state, "closed"), isNull(erpTasks.id),
        target && eq(serviceRequests.id, target.requestId)))
      .orderBy(asc(serviceRequests.receivedAt)).limit(50).for("update", { of: serviceRequests });
    for (const r of pending) {
      const eventKey = "urgent-request/" + r.id;
      await tx.insert(erpTasks).values({
        entity: "site", entityId: r.siteId, assignedTo: owner.id, createdBy: r.createdBy,
        creationKey: randomUUID(), inputHash: sha256(eventKey), eventKey, dueOn: seoulDay(new Date(r.receivedAt)),
        body: "긴급 고객 요청 확인 · /erp/service-requests/" + r.id,
      }).onConflictDoNothing();
    }
  }
  if (!target || "surveyId" in target) {
    const pending = await tx.select({
      id: visitSurveys.id, answeredAt: visitSurveys.answeredAt, site: erpVisits.siteId,
    }).from(visitSurveys)
      .innerJoin(erpVisits, eq(erpVisits.id, visitSurveys.visitId))
      .where(and(eq(visitSurveys.state, "answered"), lte(visitSurveys.score, 2), isNull(visitSurveys.taskId),
        target && eq(visitSurveys.id, target.surveyId)))
      .orderBy(asc(visitSurveys.answeredAt)).limit(50).for("update", { of: visitSurveys });
    for (const s of pending) {
      let day = plusDays(seoulDay(new Date(s.answeredAt!)), 1);
      while (holidayNotice(day, await holidays(day, plusDays(day, 1), tx), day).closed) day = plusDays(day, 1);
      const [task] = await tx.insert(erpTasks).values({
        entity: "site", entityId: s.site, assignedTo: owner.id, createdBy: owner.id,
        creationKey: randomUUID(), inputHash: sha256(s.id), eventKey: s.id, dueOn: day,
        body: "방문 만족도 확인 · /erp/surveys/" + s.id,
      }).returning({ id: erpTasks.id });
      await tx.update(visitSurveys).set({ taskId: task.id }).where(eq(visitSurveys.id, s.id));
    }
  }
}
