import { quoteApprovalSummary, type SendSnapshot } from "../../shared/erp-sign";
import { BillingRuleError } from "./error";
import { type WithdrawalSnapshot, stateText } from "../../shared/erp-payple";
import { paypleWithdrawals as w } from "../../shared/erp-payple-schema";
import { createHash } from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { erpApprovals as a, erpBills as b, erpClients, erpStaff as s } from "../../shared/erp-schema";
import { billAmounts, lineAmounts, monthEnd } from "../../shared/erp-billing";
import { billStatusLabels } from "../../shared/erp-options";
import {
  type BillSummary,
  dmLocation,
  draftPreviewInput,
  type SlackInteraction,
} from "../../shared/erp-slack-billing";
import { slackUserId } from "../../shared/erp-validation";
import {
  type approvalView,
  conflict,
  denied,
  missing,
  normalizedLines,
  type Snapshot,
  validInvoiceClient,
} from "./billing-domain";
import { actor, type Approval, type BillingDb, type BillingTx, duplicates } from "./billing-records";

export function snapshotSummary(value: ReturnType<typeof approvalView>): BillSummary {
  return {
    clientName: value.clientName,
    recipient: value.invoice.supplied.organizationName + " · " + value.invoice.supplied.managers[0].email,
    itemName: value.invoice.items[0].name,
    items: value.invoice.items.map((i) => ({ name: i.name, supplyAmount: i.supplyCost, tax: i.tax })),
    writtenOn: value.invoice.date,
    supplyMonth: value.supplyMonth,
    taxType: value.invoice.taxType,
    supplyAmount: value.supplyAmount,
    taxAmount: value.taxAmount,
    totalAmount: value.totalAmount,
  };
}
export async function previewDraft(
  tx: BillingTx,
  input: z.infer<typeof draftPreviewInput>,
  requestApproval = false,
) {
  const [client] = await tx.select().from(erpClients).where(
    and(eq(erpClients.id, input.clientId), isNull(erpClients.archivedAt)),
  ).for("share");
  if (!client) throw conflict("거래처를 다시 조회해 주세요.");
  if (requestApproval) validInvoiceClient(client);
  const lines = normalizedLines(input).lineItems!;
  const amounts = lineAmounts(lines, input.taxType);
  if (amounts.total === null) throw new BillingRuleError("amount_out_of_range");
  const summary: BillSummary = {
    clientName: client.name,
    recipient: client.invoiceEmail ? [client.legalName, client.invoiceEmail].filter(Boolean).join(" · ") : null,
    itemName: lines[0].name,
    items: lines.map((l) => ({ ...l, tax: billAmounts(l.supplyAmount, input.taxType).tax })),
    supplyMonth: input.supplyMonth,
    writtenOn: input.writtenOn ?? monthEnd(input.supplyMonth.slice(0, 7)),
    taxType: input.taxType,
    supplyAmount: amounts.supply,
    totalAmount: amounts.total,
    taxAmount: amounts.tax,
  };
  const matches = await duplicates(tx, { ...input, supplyAmount: amounts.supply, totalAmount: amounts.total });
  const fingerprint = createHash("sha256").update(
    JSON.stringify([draftPreviewInput.parse(input), summary, client.updatedAt, matches]),
  ).digest(
    "hex",
  );
  return { summary, duplicates: matches, fingerprint };
}
export function checkDm(row: Approval, click: SlackInteraction) {
  if (
    row.slackRecipientId !== click.slackUserId || row.slackTeamId !== click.team ||
    row.slackDmChannel !== click.channel || row.slackDmTs !== click.ts
  ) throw denied();
  if (row.targetVersion !== click.expectedVersion) throw conflict();
}

const versionKey = sql<string>`concat_ws('/', ${a.state}, ${b.status}, ${b.contentVersion}, ${w.version}, ${w.recordedAt})`;
const available = sql<boolean>`${s.active} and ${s.archivedAt} is null
  and (${s.lockedUntil} is null or ${s.lockedUntil} <= now()) and ${s.slackUserId} is not null`;
const eligible = sql<boolean>`(${available}) and ${s.role} = 'owner'`;
export const deliveryInput = z.discriminatedUnion("action", [
  dmLocation.extend({ action: z.literal("bind"), user: slackUserId, version: z.number().int().positive() }),
  dmLocation.extend({ action: z.literal("render"), key: z.string().max(128) }),
  dmLocation.extend({ action: z.literal("release") }),
  z.object({ action: z.literal("receipt"), user: slackUserId, ts: dmLocation.shape.ts }).strict(),
  z.object({ action: z.literal("failed") }).strict(),
]);
export class ApprovalDelivery {
  constructor(private db: BillingDb) {}
  async queue(after?: string) {
    const rows = await this.db.select({ id: a.id }).from(a).leftJoin(b, eq(b.id, a.billId)).leftJoin(w, eq(w.id,a.withdrawalId)).innerJoin(
      s,
      eq(s.id, a.assignedTo),
    )
      .where(and(
        after ? gt(a.id, after) : undefined,
        sql`(
        (${a.slackDmTs} is null and ${a.state} = 'pending' and (${eligible})) or
        (${a.slackDmTs} is not null and (${a.slackRenderedState} is distinct from ${versionKey}
           or ${a.slackRecipientId} is distinct from ${s.slackUserId} or not (${eligible}))) or
        (${a.decidedAt} is not null and ${a.kind}<>'visit_report_send' and ${a.state} <> 'rejected' and ${a.slackReceiptTs} is null and (${available}) and (${a.kind}='tax_invoice_issue' or (${eligible}))))`,
      ))
      .orderBy(asc(a.id)).limit(51);
    return { ids: rows.slice(0, 50).map((r) => r.id), after: rows.length > 50 ? rows[49].id : null };
  }
  async read(id: string) {
    const [row] = await this.db.select({
      approval: a,
      billNo: b.billNo,
      billStatus: b.status,
      version: b.contentVersion, withdrawalVersion:w.version, recorded:w.recordedAt,
      owner: s.name,
      user: s.slackUserId,
      eligible,
      available,
      key: versionKey,
      requester: sql<string>`(select staff.name from erp_staff staff where staff.id = ${a.requestedBy})`,
    }).from(a).leftJoin(b, eq(b.id, a.billId)).leftJoin(w, eq(w.id,a.withdrawalId)).innerJoin(s, eq(s.id, a.assignedTo)).where(eq(a.id, id));
    if (!row) throw missing();
    const r = row.approval;
    const withdrawal=r.kind==="payple_withdrawal" ? r.snapshot as WithdrawalSnapshot : null;
    const quote=r.kind==="quote_send"?quoteApprovalSummary(r.snapshot as SendSnapshot):undefined;
    const report=r.kind==="visit_report_send";
    const pending = report || quote ? r.state==="pending" : withdrawal ? r.state==="pending" && row.withdrawalVersion===r.targetVersion : r.state === "pending" && row.billStatus === "requested" && row.version === r.targetVersion;
    const state = withdrawal ? (row.recorded && r.state==="consumed" ? "완료 증빙 기록" : stateText[r.state]) : r.state === "rejected"
      ? "반려"
      : r.state === "closed"
      ? (r.closedReason?.includes("철회") ? "철회" : r.closedReason?.includes("취소") ? "취소" : "내용 변경됨")
      : r.state === "pending"
      ? (pending ? "승인 대기" : "내용 변경됨")
      : "승인";
    return {
      id,
      version: r.targetVersion,
      pending,
      state,
      billNo: row.billNo,
      self: r.requestedBy === r.assignedTo,
      ...(report && {report:true}),
      ...(quote && {quote}),
      summary: report || withdrawal || quote ? null : snapshotSummary(r.snapshot as Snapshot),
      ...(withdrawal && {withdrawal}),
      requester: row.requester,
      owner: row.owner,
      user: row.eligible ? row.user : null,
      receiptUser: (withdrawal || quote ? row.eligible : row.available) && r.decidedBy === r.assignedTo ? row.user : null,
      location: r.slackDmTs
        ? { team: r.slackTeamId!, channel: r.slackDmChannel!, ts: r.slackDmTs, user: r.slackRecipientId }
        : null,
      key: row.key,
      rendered: r.slackRenderedState,
      receiptNeeded: !report && !!r.decidedAt && r.state !== "rejected" && !r.slackReceiptTs,
      decidedAt: r.decidedAt,
      via: r.decisionVia === "slack" ? "슬랙" : "웹",
      issueStatus: report || withdrawal || quote ? state : row.billStatus === "approved" ? "발행 대기" : billStatusLabels[row.billStatus!],
    };
  }
  async record(id: string, input: z.infer<typeof deliveryInput>) {
    await this.db.transaction(async (tx) => {
      if (input.action === "bind" || input.action === "receipt") {
        const [initial] = await tx.select({ staffId: a.assignedTo, kind:a.kind }).from(a).where(eq(a.id, id));
        if (!initial) throw missing();
        // 직원 변경·결정 트랜잭션과 같은 순서로 직원 → 결재를 잠근다.
        await actor(tx, initial.staffId, input.action === "bind" || initial.kind!=="tax_invoice_issue", input.user);
      }
      const [row] = await tx.select().from(a).where(eq(a.id, id)).for("update");
      if (!row) throw missing();
      if (input.action === "failed") {
        await tx.update(a).set({ slackDeliveryError: "슬랙 통지 실패 · 재시도 대기", slackRenderedState: null })
          .where(eq(a.id, id));
        return;
      }
      if (input.action === "bind") {
        if (row.state !== "pending" || row.targetVersion !== input.version || row.slackDmTs) throw conflict();
        await tx.update(a).set({
          slackDmTs: input.ts,
          slackDmChannel: input.channel,
          slackTeamId: input.team,
          slackRecipientId: input.user,
          slackRenderedState: null,
          slackDeliveryError: null,
        }).where(eq(a.id, id));
      } else if (input.action === "receipt") {
        if (!row.decidedAt || row.state === "rejected") throw conflict();
        if (!row.slackReceiptTs) {
          await tx.update(a).set({ slackReceiptTs: input.ts, slackDeliveryError: null }).where(eq(a.id, id));
        }
      } else {
        if (
          !row.slackDmTs || row.slackDmTs !== input.ts || row.slackTeamId !== input.team ||
          row.slackDmChannel !== input.channel
        ) throw conflict();
        await tx.update(a).set(
          input.action === "render" ? { slackRenderedState: input.key, slackDeliveryError: null } : {
            slackDmTs: null,
            slackDmChannel: null,
            slackTeamId: null,
            slackRecipientId: null,
            slackRenderedState: null,
          },
        ).where(eq(a.id, id));
      }
    });
    return { success: true };
  }
}
export type DeliveryNotice = Awaited<ReturnType<ApprovalDelivery["read"]>>;
