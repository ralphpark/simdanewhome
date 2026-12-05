import {SigningService} from "./sign-service";
import { approvalOwner } from "./billing-records";
import { depositPayers, depositFingerprint, checkDeposit, attachDeposit } from "./deposit-billing";
import type { DepositSource } from "../../shared/erp-slack-bank";
import { PaypleWithdrawals } from "./payple-withdrawals";
import { matchAfterCommit } from "./payment-ledger";
import { assertUnallocated, releaseForBill } from "./payment-postings";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  contractBills,
  erpClients,
  erpBills as b,
  erpApprovals as a,
  erpBillIssueAttempts as t,
  erpStaff as s,
  type ErpBill,
} from "../../shared/erp-schema";
import { billAmounts, lineAmounts } from "../../shared/erp-billing";
import { getBoltaClient } from "../bolta-client";
import {
  actor,
  checkVersion,
  closeApproval,
  duplicates,
  hasOpenAttempt,
  lockBill,
  lockParties,
  logBill,
  validParties,
  type BillingDb,
  type BillingTx,
} from "./billing-records";
import {
  actionInput,
  createBillInput,
  patchBillInput,
  defaults, normalizedLines,
  snapshot,
  snapshotMatches,
  approvalView,
  denied,
  conflict,
  missing,
  unavailable,
  deadline,
  expired,
  seoulDay,
  type Submission,
  type RequestInput,
  type DecisionInput,
  type ReviewInput,
} from "./billing-domain";
import {
  confirmedAbsent,
  hasReceipt,
  type Evidence,
  DbIssueLedger,
  inspectAttempt,
  processBill,
  syncErpBills,
  type Runtime,
} from "./bill-issue";
import { hasOriginalIssueEvidence, legacyBillReference } from "./notion-schema";
import { draftPreviewInput, type SlackInteraction } from "../../shared/erp-slack-billing";
import { ApprovalDelivery, checkDm, previewDraft, snapshotSummary } from "./slack-billing";
import { BillingRuleError, ErpStoreError } from "./error";

const nextVersion = sql`content_version + 1`;
const now = sql`now()`;
const noteReason = (reason?: string) => (reason ? " · " + reason : "");
export const systemRuntime: Runtime = {
  mode: () => process.env.ERP_TAX_ISSUE_MODE ?? "notion",
  bolta: getBoltaClient,
  now: () => new Date(),
};
async function reviewSource(tx: BillingTx, id: string, staffId: string, input: ReviewInput) {
  await actor(tx, staffId, true);
  const { bill } = await lockBill(tx, id);
  if (bill.status !== "review" || !bill.sourceId) throw conflict();
  checkVersion(bill, input.expectedVersion);
  const [attempt] = await tx
    .select()
    .from(t)
    .where(and(eq(t.billId, id), inArray(t.state, ["pending", "review"])))
    .for("update");
  if (
    attempt &&
    (attempt.origin !== "notion" ||
      attempt.state !== "review" ||
      (attempt.environment && attempt.environment !== input.environment))
  )
    throw conflict("원본 발행 환경과 시도를 확인해 주세요.");

  const references = new Set([bill.notionReference, bill.boltaReference, attempt?.reference].filter(Boolean));
  const keys = new Set([bill.boltaKey, attempt?.issuanceKey].filter(Boolean));
  if (references.size > 1 || keys.size > 1) throw conflict("원본과 시도 이력의 발행 식별자가 다릅니다.");
  const original = bill.notionReference ?? bill.boltaReference ?? attempt?.reference;
  const key = bill.boltaKey ?? attempt?.issuanceKey ?? null;
  const evidence = hasOriginalIssueEvidence(bill) || !!attempt;
  // Only the Notion page UUID can produce a legacy reference. User input is an assertion, never a lookup target.
  const needLegacy =
    input.reference !== undefined || input.target === "issuing" || (!key && (evidence || input.target === "issued"));
  const reference =
    original ??
    (needLegacy && (z.string().uuid().safeParse(bill.sourceId).success || /^[0-9a-f]{32}$/i.test(bill.sourceId))
      ? legacyBillReference(bill.sourceId)
      : null);
  if (
    (input.reference !== undefined && input.reference !== reference) ||
    (input.issuanceKey !== undefined && input.issuanceKey !== key)
  )
    throw conflict("이 청구의 원본 또는 시도 이력에 있는 식별자만 사용할 수 있습니다.");
  if (reference && !attempt) {
    const [other] = await tx.select({ id: t.billId }).from(t).where(eq(t.reference, reference)).for("update");
    if (other) throw conflict("이미 다른 시도에 기록된 참조번호입니다.");
  }
  const importTime = Math.max(
    Date.parse(bill.createdAt),
    Date.parse(bill.updatedAt ?? bill.createdAt),
    Date.parse(bill.notionEditedAt ?? bill.createdAt),
  );
  const startedAt = attempt?.startedAt ?? (Number.isFinite(importTime) ? new Date(importTime).toISOString() : null);
  return {
    reference,
    key,
    attempt: attempt ?? null,
    evidence,
    startedAt,
    nts: bill.ntsTransactionId,
    sourceId: bill.sourceId,
  };
}
export class BillingService {
  readonly delivery: ApprovalDelivery;
  private ledger: DbIssueLedger;
  constructor(
    private db: BillingDb,
    private rt: Runtime = systemRuntime,
  ) {
    this.delivery = new ApprovalDelivery(db);
    this.ledger = new DbIssueLedger(db, rt);
  }
  private bolta() {
    const client = this.rt.bolta();
    if (!client) throw unavailable();
    return client;
  }
  private async bill(id: string) {
    const [bill] = await this.db.select().from(b).where(eq(b.id, id));
    if (!bill) throw missing();
    return bill;
  }
  async due(id: string) {
    return deadline(this.rt.bolta(), (await this.bill(id)).writtenOn, this.rt.now);
  }
  async billingCustomer(name: string) {
    const rows = await this.db.select({ id: erpClients.id, name: erpClients.name }).from(erpClients)
      .where(and(eq(erpClients.name, name),isNull(erpClients.archivedAt))).limit(2);
    if (rows.length !== 1) throw conflict("거래처를 특정할 수 없습니다. ERP에 등록된 정확한 거래처명을 확인해 주세요.");
    return rows[0];
  }
  async depositPayers(bankId:string) { return this.db.transaction(tx=>depositPayers(tx,bankId)); }
  async draftPreview(staffId:string, user:string, input:z.infer<typeof draftPreviewInput>,requestApproval=false,deposit?:DepositSource) {
    return this.db.transaction(async tx => {
      await actor(tx,staffId,false,user);
      const result=await previewDraft(tx,input,requestApproval);
      if(deposit) await checkDeposit(tx,deposit,result.summary.totalAmount);
      return {...result,fingerprint:depositFingerprint(result.fingerprint,deposit)};
    });
  }
  async create(staffId: string, input: z.infer<typeof createBillInput>, slack?: {user:string; fingerprint:string}) {
    return this.db.transaction(tx=>this.createDraftIn(tx,staffId,input,slack));
  }
  async createDraftIn(tx:BillingTx,staffId:string,input:z.infer<typeof createBillInput>,slack?:{user:string;fingerprint:string},automaticQuoteNo?:string) {
    return {id:(await this.createIn(tx,staffId,input,slack,automaticQuoteNo)).id};
  }
  async createAndRequest(staffId:string,input:z.infer<typeof draftPreviewInput>,slack:{user:string;fingerprint:string},duplicateIds:string[],deposit?:DepositSource) {
    return this.db.transaction(async tx=>{
      const bill=await this.createIn(tx,staffId,input,{...slack,requestApproval:true,deposit});
      const approval=await this.requestIn(tx,bill.id,staffId,{requestKey:input.requestKey,expectedVersion:1,duplicateIds},slack.user,bill.owner);
      if(deposit && bill.created) {
        await checkDeposit(tx,deposit,bill.total,true);
        await attachDeposit(tx,deposit,bill.id,approval.id,staffId);
      }
      return {id:bill.id,approvalId:approval.id};
    });
  }
  private async createIn(tx:BillingTx,staffId:string,input:z.infer<typeof createBillInput>,slack?:{user:string;fingerprint:string;requestApproval?:boolean;deposit?:DepositSource},automaticQuoteNo?:string) {
      const creationInput=slack?.requestApproval ? {...input,requestApproval:true,...(slack.deposit && {deposit:slack.deposit})} : input;
      await actor(tx, staffId, false, slack?.user);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${staffId + input.requestKey}))`);
      const [existing] = await tx
        .select()
        .from(b)
        .where(and(eq(b.createdBy, staffId), eq(b.creationKey, input.requestKey)));
      if (existing) {
        if (!isDeepStrictEqual(existing.creationInput, creationInput)) throw conflict("같은 요청 키에 다른 청구 내용이 있습니다.");
        return { id: existing.id, created:false, total:existing.totalAmount, owner:undefined };
      }
      const owner=slack?.requestApproval ? await approvalOwner(tx) : undefined;
      if(slack) {
        const preview=await previewDraft(tx,draftPreviewInput.parse(input),slack.requestApproval);
        if(depositFingerprint(preview.fingerprint,slack.deposit)!==slack.fingerprint)
          throw conflict("거래처·입금·수신처 또는 중복 건이 바뀌었습니다. 새 등록 제안을 받아 주세요.");
      }
      const data = defaults(input);
      validParties(data.clientId, data.siteId, await lockParties(tx, [data.clientId], [data.siteId]));
      validateAmount(data);
      const [row] = await tx
        .insert(b)
        .values({ ...data, createdBy: staffId, creationKey: input.requestKey, creationInput })
        .returning({ id: b.id, total:b.totalAmount });
      await logBill(tx, row.id, staffId, (automaticQuoteNo ? "정기 자동(" + automaticQuoteNo + ") " : slack ? "via: slack\n" : "") + "청구 초안 등록", "create");
      return {...row,created:true,owner};
  }
  async patch(id: string, staffId: string, input: z.infer<typeof patchBillInput>) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const ctx = await lockBill(tx, id, input);
      return this.patchIn(tx, ctx, staffId, input);
    });
  }
  async patchIn(tx: BillingTx, ctx: Awaited<ReturnType<typeof lockBill>>, staffId: string, input: z.infer<typeof patchBillInput>, automatic = false) {
    await actor(tx, staffId);
    const { expectedVersion, expectedStatus, ...patch } = input, { bill } = ctx, id = bill.id;
    checkVersion(bill, expectedVersion);
    if (!["draft", "requested", "approved"].includes(bill.status) || bill.status !== expectedStatus) throw conflict();
    const fields = {...patch,...normalizedLines(patch,bill)};
    const updated = { ...bill, ...fields };
    validParties(updated.clientId, updated.siteId, ctx);
    if (bill.clientId !== updated.clientId || bill.siteId !== updated.siteId || bill.supplyMonth !== updated.supplyMonth) {
      const [source] = await tx.select({ id: contractBills.contractId }).from(contractBills).where(eq(contractBills.billId,id));
      if (source) throw conflict("계약에 연결한 청구는 거래처·현장·공급월을 바꿀 수 없습니다.");
    }
    validateAmount(updated);
    if (!Object.entries(fields).some(([k, v]) => !isDeepStrictEqual(bill[k as keyof ErpBill],v))) return { id };
    if (bill.clientId !== updated.clientId || amountsFor(bill).total !== amountsFor(updated).total) await assertUnallocated(tx,id);
    await closeApproval(tx, id, staffId, "청구 내용 변경");
    await tx
      .update(b)
      .set({ ...fields, status: "draft", contentVersion: nextVersion, updatedAt: now })
      .where(eq(b.id, id));
    const oldAmounts = amountsFor(bill);
    const newAmounts = amountsFor(updated);
    await logBill(tx, id, automatic ? null : staffId, automatic ? "자동 처리 · 방문 추가 작업 배부" : "청구 내용 변경", "update", "bill", {
      ...(bill.supplyAmount !== updated.supplyAmount && { supplyAmount: [bill.supplyAmount, updated.supplyAmount] }),
      ...(oldAmounts.tax !== newAmounts.tax && { taxAmount: [oldAmounts.tax, newAmounts.tax] }),
      ...(oldAmounts.total !== newAmounts.total && { totalAmount: [oldAmounts.total, newAmounts.total] }),
      ...(bill.status !== "draft" && { status: [bill.status, "draft"] }),
    });
    return { id };
  }
  async preview(id: string, staffId: string, requestVersion?: number) {
    const bolta = this.bolta();
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const owner = requestVersion === undefined ? undefined : await approvalOwner(tx);
      const ctx = await lockBill(tx, id);
      if (requestVersion !== undefined) await checkRequestable(tx, ctx.bill, requestVersion);
      return {
        snapshot: approvalView(snapshot(ctx, bolta.environment, requestVersion === undefined ? 1 : 2)),
        duplicates: await duplicates(tx, ctx.bill),
        ...(owner && { owner, billNo: ctx.bill.billNo }),
      };
    });
  }
  async request(id: string, staffId: string, input: RequestInput, slackUser?: string, snapshotVersion: 1 | 2 = 1) {
    return this.db.transaction(tx=>this.requestIn(tx,id,staffId,input,slackUser,undefined,snapshotVersion));
  }
  private async requestIn(tx:BillingTx,id:string,staffId:string,input:RequestInput,slackUser?:string,prelockedOwner?:{id:string},snapshotVersion: 1 | 2 = 1) {
      await actor(tx, staffId, false, slackUser);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${staffId + input.requestKey}))`);
      const [prior] = await tx
        .select()
        .from(a)
        .where(and(eq(a.requestedBy, staffId), eq(a.requestKey, input.requestKey)));
      if (prior) {
        if (prior.billId !== id || !isDeepStrictEqual((prior.snapshot as Submission).request, input))
          throw conflict("같은 요청 키에 다른 결재 내용이 있습니다.");
        return { id: prior.id };
      }
      const owner = prelockedOwner ?? await approvalOwner(tx,input.assignedTo);
      const ctx = await lockBill(tx, id),
        bill = ctx.bill;
      await checkRequestable(tx, bill, input.expectedVersion);
      const submission = snapshot(ctx, this.bolta().environment, snapshotVersion);
      const matches = await duplicates(tx, bill);
      if (!isDeepStrictEqual(matches.map((r) => r.id).sort(), [...input.duplicateIds].sort()))
        throw conflict("같은 거래처·공급월·금액의 완료 건을 다시 확인해 주세요.");
      const [approval] = await tx
        .insert(a)
        .values({
          billId: id,
          kind: "tax_invoice_issue",
          requestedBy: staffId,
          assignedTo: owner.id,
          requestKey: input.requestKey,
          targetVersion: bill.contentVersion,
          snapshot: { ...submission, request: input },
          snapshotTotal: submission.totalAmount,
          state: "pending",
        })
        .returning({ id: a.id });
      await tx.update(b).set({ status: "requested", updatedAt: now }).where(eq(b.id, id));
      const message = (slackUser ? "via: slack\n" : "") + "계산서 발행 승인 요청" + (matches.length ? ` · 유사 완료 건 ${matches.length}건 확인` : "");
      await logBill(tx, id, staffId, message, "request_approval", "bill", {
        approvalId: [null, approval.id],
        status: ["draft", "requested"],
      });
      await logBill(tx, approval.id, staffId, message, "request_approval", "approval");
      return approval;
  }
  async approvals(staffId: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      const items = await tx
        .select({
          id: a.id, kind:a.kind,
          billId: a.billId,
          billNo: b.billNo,
          state: a.state,
          requestedAt: a.requestedAt,
          requester: s.name,
          total: a.snapshotTotal,
          delivery: sql<string>`CASE WHEN ${a.slackDeliveryError} is not null THEN ${a.slackDeliveryError}
            WHEN ${a.slackDmTs} is not null THEN '승인 DM 송달'
            WHEN NOT EXISTS (SELECT 1 FROM erp_staff owner_staff WHERE owner_staff.id = ${a.assignedTo} AND owner_staff.slack_user_id IS NOT NULL)
              THEN '슬랙 직원 연결 필요' WHEN ${a.state} = 'pending' THEN '승인 DM 송달 대기' ELSE '승인 DM 미송달' END`,
          title: sql<string>`case when ${a.kind}='visit_report_send' then '현장 방문 보고서 발송' when ${a.kind}='payple_withdrawal' then '페이플 예치금 꺼내기' else ${a.snapshot}->>'title' end`,
          clientName: sql<string>`${a.snapshot}->>'clientName'`,
          writtenOn: sql<string>`${a.snapshot}->'invoice'->>'date'`,
        })
        .from(a)
        .leftJoin(b, eq(b.id, a.billId))
        .innerJoin(s, eq(s.id, a.requestedBy))
        .where(eq(a.assignedTo, staffId))
        .orderBy(sql`case when ${a.state}='pending' then 0 else 1 end`, asc(a.requestedAt), asc(a.id));
      const [recovery] = await tx
        .select({
          ready: sql<number>`count(*) filter (where ${b.status}='approved')::integer`,
          tracking: sql<number>`count(*) filter (where ${b.status}='issuing')::integer`,
          older: sql<number>`count(*) filter (where ${b.status}='issuing' and ${t.startedAt} <= now() - interval '30 minutes')::integer`,
        })
        .from(b)
        .leftJoin(t, and(eq(t.billId, b.id), eq(t.reference, b.boltaReference)))
        .where(inArray(b.status, ["approved", "issuing"]));
      return { items, pending: items.filter((x) => x.state === "pending").length, recovery };
    });
  }
  async approval(id: string, staffId: string) {
    return this.db.transaction(
      async (tx) => {
        await actor(tx, staffId, true);
        const [row] = await tx.select().from(a).where(eq(a.id, id));
        if (!row) throw missing();
        if (row.assignedTo !== staffId) throw denied();
        if (!row.billId || row.kind==="payple_withdrawal") throw missing();
        const ctx = await lockBill(tx, row.billId);
        const { request: _request, ...original } = row.snapshot as Submission;
        let current = null;
        try {
          current = snapshot(ctx, this.rt.bolta()?.environment ?? original.environment, original.schemaVersion);
        } catch {
          /* Show saved request even when current information is incomplete. */
        }
        const [requester] = await tx.select({ name: s.name }).from(s).where(eq(s.id, row.requestedBy));
        const [decider] = row.decidedBy ? await tx.select({ name: s.name }).from(s).where(eq(s.id, row.decidedBy)) : [];
        return {
          id,
          billId: row.billId,
          state: row.state,
          decider: decider?.name,
          requestedBy: row.requestedBy,
          requester: requester?.name,
          requestedAt: row.requestedAt,
          version: row.targetVersion,
          snapshot: approvalView(original),
          current: current && approvalView(current),
          matchesRequest: !!current && isDeepStrictEqual(original, current),
          billStatus: ctx.bill.status,
          decidedAt: row.decidedAt,
          reason: row.closedReason ?? row.decisionReason,
        };
      },
      { isolationLevel: "repeatable read" },
    );
  }
  async slackInteraction(id:string, staffId:string, click:SlackInteraction) {
    const [target]=await this.db.select({kind:a.kind}).from(a).where(eq(a.id,id));
    if(target?.kind==="quote_send")return new SigningService(this.db).decision(id,staffId,"inspect",{expectedVersion:click.expectedVersion},click);
    if(target?.kind==="payple_withdrawal") return new PaypleWithdrawals(this.db).decide(id,staffId,"inspect",{expectedVersion:click.expectedVersion},click);
    return this.db.transaction(async tx => {
      await actor(tx,staffId,true,click.slackUserId);
      const [initial] = await tx.select().from(a).where(eq(a.id,id));
      if (!initial) throw missing();
      if (initial.kind === "visit_report_send") throw denied();
      if (initial.assignedTo !== staffId) throw denied();
      if(!initial.billId) throw missing();
      const {bill} = await lockBill(tx,initial.billId);
      const [row] = await tx.select().from(a).where(eq(a.id,id)).for("update");
      checkDm(row,click);
      if (row.state !== "pending" || bill.status !== "requested" || row.targetVersion !== click.expectedVersion ||
        bill.contentVersion !== click.expectedVersion) throw conflict("결재 상태나 내용이 변경되었습니다.");
      return {self:row.requestedBy === staffId, summary:snapshotSummary(row.snapshot as Submission)};
    });
  }
  async decide(id: string, staffId: string, decision: "approve" | "reject", input: DecisionInput, click?: SlackInteraction) {
    const [initial] = await this.db.select().from(a).where(eq(a.id, id));
    if (!initial) throw missing();
    if (initial.assignedTo !== staffId) throw denied();
    if(initial.kind==="visit_report_send") throw denied();
    if(initial.kind==="quote_send"){
      await new SigningService(this.db).decision(id,staffId,decision,input,click);
      return {id,decision,issueNotice:undefined};
    }
    if(initial.kind==="payple_withdrawal") {
      await new PaypleWithdrawals(this.db).decide(id,staffId,decision,input,click);
      return {id,decision,issueNotice:undefined};
    }
    const billId=initial.billId;
    if(!billId) throw missing();
    if (click) await this.slackInteraction(id,staffId,click);
    const pre = initial.snapshot as Submission;
    const due =
      decision === "approve" && initial.state === "pending"
        ? await deadline(this.rt.bolta(), pre.invoice.date, this.rt.now)
        : null;
    const result = await this.db.transaction(async (tx) => {
      await actor(tx, staffId, true, click?.slackUserId);
      const ctx = await lockBill(tx, billId),
        bill = ctx.bill;
      const [row] = await tx.select().from(a).where(eq(a.id, id)).for("update");
      if (row.assignedTo !== staffId) throw denied();
      if (click) checkDm(row,click);
      const self = row.requestedBy === staffId;
      if (((decision === "reject" || self) && !input.reason) || (decision === "approve" && self && !input.reconfirmed))
        throw new ErpStoreError(400, "내용을 재확인하고 사유를 입력해 주세요.");
      if (row.targetVersion !== input.expectedVersion) throw conflict();
      if (row.state !== "pending") {
        const same = decision === "reject" ? row.state === "rejected" : ["approved", "consumed"].includes(row.state);
        if (same && row.decidedBy === staffId && row.decisionReason === (input.reason ?? null)) return { send: false };
        throw conflict();
      }
      checkVersion(bill, input.expectedVersion);
      if (bill.status !== "requested") throw conflict();
      const bolta = decision === "approve" ? this.bolta() : null;
      if (due && due.today !== seoulDay(this.rt.now())) throw conflict("날짜가 바뀌었습니다. 마감일을 다시 확인해 주세요.");
      if (
        decision === "approve" &&
        (!due || due.days < 0 || !snapshotMatches(row.snapshot as Submission, ctx, bolta!.environment))
      ) {
        const message = due && due.days < 0 ? expired : "요청 내용이 변경되어 새 승인이 필요합니다.";
        await closeApproval(tx, bill.id, staffId, message);
        await tx.update(b).set({ status: "draft", contentVersion: nextVersion, updatedAt: now }).where(eq(b.id, bill.id));
        await logBill(tx, bill.id, staffId, message, "close_approval");
        return { error: message, send: false };
      }
      const approved = decision === "approve",
        message = (click ? "via: slack\n" : "") + (approved ? (self ? "자기승인" : "발행 승인") : "반려") + noteReason(input.reason);
      await tx
        .update(a)
        .set({
          state: approved ? "approved" : "rejected",
          decidedBy: staffId,
          decisionVia: click ? "slack" : "web",
          decidedAt: now,
          decisionReason: input.reason ?? null,
        })
        .where(eq(a.id, id));
      await tx
        .update(b)
        .set({ status: approved ? "approved" : "draft", updatedAt: now, ...(!approved && { contentVersion: nextVersion }) })
        .where(eq(b.id, bill.id));
      if (!approved) await releaseForBill(tx,bill.id,staffId,"bill_rejected");
      await logBill(tx, bill.id, staffId, message, decision, "bill", {
        approvalId: [null, id],
        status: ["requested", approved ? "approved" : "draft"],
      });
      await logBill(tx, id, staffId, message, decision, "approval", { version: [null,row.targetVersion], selfApproval: [null,approved && self] });
      return { send: approved };
    });
    if (result.error) throw conflict(result.error);
    let issueNotice: string | undefined;
    if (result.send) {
      try {
        await processBill(billId, this.ledger, this.rt);
      } catch {
        issueNotice = "승인을 기록했습니다. 발행 상태를 다시 확인해 주세요.";
      }
    }
    return { id, billId: billId, decision, status: (await this.bill(billId)).status, issueNotice };
  }
  async transition(
    id: string,
    staffId: string,
    action: "withdraw" | "reopen" | "cancel",
    input: z.infer<typeof actionInput>,
  ) {
    const before = await this.bill(id);
    checkVersion(before, input.expectedVersion);
    const previous =
      before.status === "failed" && before.boltaReference
        ? (
            await this.db
              .select()
              .from(t)
              .where(and(eq(t.billId, id), eq(t.reference, before.boltaReference)))
          )[0]
        : null;
    let recheck: Evidence | null = null;
    if (before.status === "failed" && hasOriginalIssueEvidence(before)) {
      if (
        !previous ||
        previous.state !== "failed" ||
        previous.issuanceKey ||
        previous.acceptedAt ||
        previous.postAcknowledged ||
        previous.ntsTransactionId ||
        before.boltaKey ||
        before.ntsTransactionId
      )
        throw conflict("기존 발행 증거를 확인하기 전에는 청구를 닫거나 다시 발행할 수 없습니다.");
      const bolta = this.bolta();
      if (bolta.environment !== previous.environment) throw conflict("원래 발행 환경을 확인해 주세요.");
      recheck = await inspectAttempt(bolta, previous.reference, null);
      if (!hasReceipt(recheck) && !confirmedAbsent(recheck, previous.startedAt, false, this.rt.now()))
        throw conflict("기존 참조의 미접수를 재확인할 수 없습니다.");
    }
    const result = await this.db.transaction(async (tx) => {
      const staff = await actor(tx, staffId);
      const { bill } = await lockBill(tx, id);
      checkVersion(bill, input.expectedVersion);
      if (
        bill.status !== before.status ||
        bill.boltaReference !== before.boltaReference ||
        bill.boltaKey !== before.boltaKey ||
        hasOriginalIssueEvidence(bill) !== hasOriginalIssueEvidence(before) ||
        bill.ntsTransactionId ||
        (await hasOpenAttempt(tx, id))
      )
        throw conflict();
      if (previous) {
        const [locked] = await tx
          .select()
          .from(t)
          .where(and(eq(t.billId, id), eq(t.reference, previous.reference)))
          .for("update");
        if (!isDeepStrictEqual(locked, previous)) throw conflict();
        if (hasReceipt(recheck)) {
          // The original reference was received after all: lift the failure and let the issue ledger
          // apply this evidence (and later cron lookups) under the same rules as any issuing bill.
          await tx
            .update(t)
            .set({ state: "pending", endedAt: null, failureReason: null, nonReceiptConfirmedAt: null })
            .where(eq(t.reference, locked.reference));
          await tx
            .update(b)
            .set({ status: "issuing", issueError: null, contentVersion: nextVersion, updatedAt: now })
            .where(eq(b.id, id));
          await logBill(tx, id, staffId, "재조회로 접수 확인" + noteReason(input.reason), "reconcile", "bill", {
            status: ["failed", "issuing"],
          });
          return { id, resumed: previous };
        }
        // Persist proof together with the transition, including older failed attempts without a structured timestamp.
        await tx
          .update(t)
          .set({ nonReceiptConfirmedAt: this.rt.now().toISOString() })
          .where(eq(t.reference, previous.reference));
      }
      if (action === "withdraw") {
        const [approval] = await tx
          .select()
          .from(a)
          .where(and(eq(a.billId, id), inArray(a.state, ["approved", "pending"])))
          .for("update");
        if (!approval || !["approved", "requested"].includes(bill.status)) throw conflict();
        if (staff.role !== "owner" && (bill.status === "approved" || approval.requestedBy !== staffId)) throw denied();
        await closeApproval(tx, id, staffId, "승인 철회" + noteReason(input.reason));
      } else {
        if (action === "cancel") await assertUnallocated(tx,id);
        if (action === "reopen" ? bill.status !== "failed" : !["draft", "failed"].includes(bill.status)) throw conflict();
        if (!input.reason) throw new ErpStoreError(400, "사유를 입력해 주세요.");
      }
      await tx
        .update(b)
        .set({
          status: action === "cancel" ? "cancelled" : "draft",
          contentVersion: nextVersion,
          updatedAt: now,
          ...(action === "reopen" && { boltaReference: null, boltaKey: null, issueError: null }),
        })
        .where(eq(b.id, id));
      await logBill(
        tx,
        id,
        staffId,
        { withdraw: "승인 철회", reopen: "실패 원인 확인 · 초안 복귀", cancel: "청구 취소" }[action] +
          noteReason(input.reason),
        action,
      );
      return { id };
    });
    if (result.resumed && recheck) {
      try {
        await this.ledger.record(result.resumed, recheck);
      } catch {
        /* The bill stays issuing on its original reference; the next reconcile records the evidence. */
      }
    }
    return { id };
  }
  async retry(id: string, staffId: string, only: boolean, input: z.infer<typeof actionInput>) {
    await this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      const { bill } = await lockBill(tx, id);
      checkVersion(bill, input.expectedVersion);
      if (!(only ? ["issuing"] : ["approved", "issuing"]).includes(bill.status)) throw conflict();
      await logBill(tx, id, staffId, only ? "기존 참조 대조 요청" : "지금 다시 시도", only ? "reconcile" : "issue");
    });
    const outcome = await processBill(id, this.ledger, this.rt, only);
    return { id, outcome, status: (await this.bill(id)).status };
  }
  sync() {
    return syncErpBills(this.ledger, this.rt);
  }
  async resolve(id: string, staffId: string, input: ReviewInput) {
    const source = await this.db.transaction((tx) => reviewSource(tx, id, staffId, input));
    const { reference, key } = source;
    const bolta = this.bolta();
    if (input.environment !== bolta.environment) throw conflict("볼타 환경과 원본 발행 환경을 확인해 주세요.");
    const proof = reference || key ? await inspectAttempt(bolta, reference, key) : null;
    const result = await this.db.transaction(async (tx) => {
      const checked = await reviewSource(tx, id, staffId, input);
      if (!isDeepStrictEqual(checked, source)) throw conflict("대조 중 원본 또는 시도 이력이 변경되었습니다.");
      const { attempt } = checked;
      const received = Boolean(
        checked.nts || key || attempt?.acceptedAt || attempt?.postAcknowledged || attempt?.ntsTransactionId,
      );
      const definitiveAbsence = !!checked.startedAt && confirmedAbsent(proof, checked.startedAt, received, this.rt.now());
      const release = definitiveAbsence || (!checked.evidence && !proof);
      const accepted =
        input.target === "issued"
          ? proof?.kind === "issued" && (!checked.nts || checked.nts === proof.nts)
          : input.target === "issuing"
            ? !!reference && proof?.kind === "accepted" && !checked.nts
            : release;
      const insufficient = "선택한 결과를 뒷받침하는 원본 증거가 부족합니다.";
      if (!accepted && !(reference && hasReceipt(proof))) throw conflict(insufficient);
      // A rejected release must retain a receipt already observed, even if a later lookup returns 404.
      const terminal = accepted && input.target !== "issuing",
        at = this.rt.now().toISOString();
      const state = !accepted
        ? "review"
        : input.target === "draft"
          ? "withdrawn"
          : input.target === "issuing"
            ? "pending"
            : input.target === "issued"
              ? "completed"
              : "failed";
      const fields = {
        state,
        acceptedAt: attempt?.acceptedAt ?? (hasReceipt(proof) ? at : null),
        issuanceKey: proof?.key ?? key,
        ntsTransactionId: state === "completed" ? (proof?.nts ?? null) : null,
        environment: input.environment,
        nonReceiptConfirmedAt: definitiveAbsence ? at : null,
        endedAt: terminal ? at : null,
        lastCheckedAt: at,
        failureReason:
          accepted && input.target === "failed" ? (definitiveAbsence ? "미접수 확인 · " : "") + input.reason : null,
      } as const;
      if (reference) {
        if (attempt) await tx.update(t).set(fields).where(eq(t.reference, reference));
        else
          await tx
            .insert(t)
            .values({ ...fields, billId: id, reference, origin: "notion", startedAt: checked.startedAt ?? at });
      }
      if (!accepted) {
        await logBill(tx, id, staffId, "원본 참조에서 접수 확인 · 이관 상태 변경 차단", "reconcile");
        return null;
      }
      await tx
        .update(b)
        .set({
          status: input.target,
          reviewedBy: staffId,
          reviewedAt: at,
          reviewReason: input.reason,
          updatedAt: at,
          contentVersion: nextVersion,
          boltaReference: input.target === "draft" ? null : reference,
          boltaKey: input.target === "draft" ? null : fields.issuanceKey,
          issuedAt: proof?.issuedAt ?? null,
          ntsTransactionId: proof?.nts ?? null,
          issueError: fields.failureReason,
          lastCheckedAt: at,
        })
        .where(eq(b.id, id));
      if (input.target === "failed" || input.target === "draft") await releaseForBill(tx,id,staffId,input.target==="failed"?"bill_failed":"bill_withdrawn");
      await logBill(tx, id, staffId, "이관 자료 확인 · " + input.reason, "resolve_review", "bill", {
        status: ["review", input.target],
      });
      return { id, status: input.target };
    });
    if (!result) throw conflict("기존 참조에서 접수가 확인되었습니다. 원본 발행 결과를 대조해 주세요.");
    if(result.status==="issued") await matchAfterCommit(this.db,{billId:id});
    return result;
  }
}
async function checkRequestable(tx: BillingTx, bill: ErpBill, version: number) {
  checkVersion(bill, version);
  if (bill.status !== "draft" || bill.ntsTransactionId || bill.boltaKey || bill.boltaReference || await hasOpenAttempt(tx, bill.id)) {
    throw new BillingRuleError("not_draft");
  }
}
type AmountFields = {supplyAmount?:number|null; taxType?:ErpBill["taxType"]; lineItems?:ErpBill["lineItems"]};
function amountsFor(fields:AmountFields) {
  return fields.lineItems ? lineAmounts(fields.lineItems,fields.taxType??null) : billAmounts(fields.supplyAmount??null,fields.taxType??null);
}
function validateAmount(fields:AmountFields) {
  if (fields.supplyAmount && fields.taxType && amountsFor(fields).total === null)
    throw new ErpStoreError(400,"합계가 입력 가능한 금액 범위를 벗어났습니다.");
}
