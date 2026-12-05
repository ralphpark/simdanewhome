import { and, desc, eq, sql } from "drizzle-orm";
import { erpOpportunities, erpActivity, erpBills, erpChannels, erpClients, erpSites } from "../../../shared/erp-schema";
import {opportunitySourceLabels} from "../../../shared/erp-options";
import type { ConfirmDetail } from "../../../shared/erp-mcp-confirm";
import type { ErpStore } from "../store";
import { actor, type BillingTx, lockParties, validParties } from "../billing-records";
import { conflict, missing } from "../billing-domain";
import { previewDraft, snapshotSummary } from "../slack-billing";
import { ErpStoreError } from "../error";
import { type Authority, visitScope, crmScope, requestScope, resource } from "./oauth";
import type { WriteCommand } from "./write-input";

export type TicketActor = Pick<Authority, "staffId" | "connectionId" | "role">;
export type Review = {
  detail: ConfirmDetail;
  revision: unknown;
  duplicateIds?: string[];
  assignedTo?: string;
};
const targets = { client: erpClients, site: erpSites, channel: erpChannels, bill: erpBills };
export function writeUnit(tx: BillingTx, store: ErpStore) {
  return {
    async authorize(user: TicketActor, scope?:string) {
      if(scope===visitScope)await tx.execute(sql`SELECT id FROM erp_staff WHERE id=${user.staffId} FOR NO KEY UPDATE`);
      const staff = await actor(tx, user.staffId);
      if (staff.role !== user.role) throw new ErpStoreError(403, "직원 권한이 변경되었습니다.");
      const grant = await tx.execute(sql`SELECT g.id FROM erp_mcp_connections g
        WHERE g.id=${user.connectionId} AND g.staff_id=${user.staffId} AND g.resource=${resource}
        AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp() AND ${requestScope}=ANY(g.scopes)
        ${scope?sql`AND ${scope}=ANY(g.scopes)`:sql.empty()}
        AND EXISTS (SELECT FROM erp_mcp_tokens t WHERE t.connection_id=g.id AND t.kind='refresh'
          AND t.consumed_at IS NULL AND t.expires_at>clock_timestamp() AND ${requestScope}=ANY(t.scopes) ${scope?sql`AND ${scope}=ANY(t.scopes)`:sql.empty()}) FOR SHARE OF g`);
      if (!grant.rows.length) {
        throw new ErpStoreError(403, "Claude 연결과 작성 미리보기 동의를 확인해 주세요.");
      }
    },
    async inspect(user: TicketActor, cmd: WriteCommand): Promise<Review> {
      if(cmd.tool==="create_visit"){
        const p=await store.visits.preview({id:user.staffId,role:user.role},cmd.input);
        const time=cmd.input.startsAt?cmd.input.startsAt+"~"+cmd.input.endsAt:"시간 미정";
        return {detail:{tool:cmd.tool,target:p.site,targetId:cmd.input.siteId,dueOn:cmd.input.dueOn,title:time,note:cmd.input.purpose},revision:p.fingerprint};
      }
      if(cmd.tool==="create_quote_draft"){
        const v=await store.quotes.commandPreview(cmd.input),t=v.terms;
        return {detail:{tool:cmd.tool,target:t.clientName,targetId:cmd.input.opportunityId,title:t.title,site:t.siteName,industry:t.industry,quote:{lines:t.lines,supply:t.supply,tax:t.tax,total:t.total,validUntil:t.validUntil,serviceKind:t.serviceKind}},revision:v.fingerprint};
      }
      if(cmd.tool==="create_opportunity") {
        return {detail:{tool:cmd.tool,target:"내 담당 기회",targetId:user.staffId,title:cmd.input.title,source:opportunitySourceLabels[cmd.input.source],expectedWon:cmd.input.expectedWon??null},revision:1};
      }
      if(cmd.tool==="schedule_activity") {
        const [row]=await tx.select().from(erpOpportunities).where(eq(erpOpportunities.id,cmd.input.entityId)).for("share");
        if(!row || row.archivedAt) throw conflict("활성 기회를 다시 선택해 주세요.");
        return {detail:{tool:cmd.tool,target:row.title,targetId:row.id,note:cmd.input.body,dueOn:cmd.input.dueOn,version:row.version},revision:row.version};
      }
      if (cmd.tool === "add_note") {
        const { entity, entityId, text } = cmd.input, t = targets[entity];
        const [row] = await tx.select().from(t).where(eq(t.id, entityId)).for("update");
        if (!row) throw missing();
        const target = "name" in row ? row.name : "site" in row ? row.site : row.title;
        const [last] = await tx.select({ id: erpActivity.id }).from(erpActivity)
          .where(
            and(
              eq(erpActivity.entity, entity),
              eq(erpActivity.entityId, entityId),
              eq(erpActivity.action, "note"),
            ),
          )
          .orderBy(desc(erpActivity.createdAt), desc(erpActivity.id)).limit(1);
        return {
          detail: { tool: cmd.tool, target: target ?? "이름 미등록", targetId: entityId, entity, note: text },
          revision: [row.updatedAt, "contentVersion" in row ? row.contentVersion : null, last?.id ?? null],
        };
      }
      if (cmd.tool === "create_bill_draft") {
        const { siteId, ...input } = cmd.input;
        const parties = await lockParties(tx, [input.clientId], [siteId]);
        validParties(input.clientId, siteId, parties);
        const result = await previewDraft(tx, input);
        return {
          detail: {
            tool: cmd.tool,
            targetId: input.clientId,
            target: result.summary.clientName,
            title: input.title,
            industry: input.industry ?? "정기 식물관리",
            site: parties.sites[0]?.name ?? null,
            summary: result.summary,
            duplicates: result.duplicates.map((b) => b.billNo ?? "번호 미상"),
          },
          revision: [result.fingerprint, parties.sites[0]?.updatedAt ?? null],
        };
      }
      const { snapshot, duplicates, owner, billNo } = await store.billing.preview(
        cmd.input.billId,
        user.staffId,
        cmd.input.expectedVersion,
      );
      if (!owner) throw conflict();
      return {
        detail: {
          tool: cmd.tool,
          targetId: cmd.input.billId,
          billNo,
          version: snapshot.version,
          target: snapshot.clientName,
          title: snapshot.title,
          site: snapshot.siteName,
          industry: snapshot.industry,
          summary: snapshotSummary(snapshot),
          approver: owner.name,
          duplicates: duplicates.map((b) => b.billNo ?? "번호 미상"),
        },
        revision: snapshot,
        duplicateIds: duplicates.map((b) => b.id),
        assignedTo: owner.id,
      };
    },
    async alreadySaved(staffId: string, key: string, hash: string) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${staffId + key}))`);
      const { rows } = await tx.execute<{ hash: string }>(sql`SELECT encode(input_hmac,'hex') AS hash
        FROM erp_mcp_write_receipts WHERE staff_id=${staffId} AND request_key=${key}`);
      if (!rows.length) return false;
      if (rows[0].hash !== hash) throw conflict("같은 요청 키로 다른 내용이 확정되었습니다.");
      return true;
    },
    async save(user: TicketActor, cmd: WriteCommand, review: Review) {
      if(cmd.tool==="create_visit")return (await store.visits.create(user.staffId,cmd.input,undefined,String(review.revision))).id;
      if(cmd.tool==="create_quote_draft")return (await store.quotes.confirmCommand(user.staffId,cmd.input,String(review.revision))).id;
      if(cmd.tool==="create_opportunity") return (await store.crm.create(user.staffId,cmd.input)).id;
      if(cmd.tool==="schedule_activity") return (await store.crm.schedule(user.staffId,{...cmd.input,expectedVersion:review.detail.version})).id;
      if (cmd.tool === "add_note") {
        await store.note(cmd.input.entity, cmd.input.entityId, cmd.input.text, user.staffId);
        return cmd.input.entityId;
      }
      if (cmd.tool === "create_bill_draft") return (await store.billing.create(user.staffId, cmd.input)).id;
      return (await store.billing.request(cmd.input.billId, user.staffId, {
        requestKey: cmd.input.requestKey,
        expectedVersion: cmd.input.expectedVersion,
        assignedTo: review.assignedTo,
        duplicateIds: review.duplicateIds ?? [],
      }, undefined, 2)).id;
    },
    async finish(user: TicketActor, cmd: WriteCommand, hash: string, resultId: string) {
      await tx.execute(
        sql`INSERT INTO erp_mcp_write_receipts (staff_id,request_key,tool_name,input_hmac,result_id)
        VALUES (${user.staffId},${cmd.input.requestKey},${cmd.tool},decode(${hash},'hex'),${resultId})`,
      );
      await tx.execute(sql`INSERT INTO erp_activity(entity,action,staff_id,via,mcp_tool_name,mcp_result_count)
        VALUES ('auth','create',${user.staffId},'mcp',${cmd.tool},1)`);
    },
  };
}
export type WriteUnit = ReturnType<typeof writeUnit>;
