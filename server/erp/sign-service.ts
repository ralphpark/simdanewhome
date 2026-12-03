import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";
import {
  erpActivity,
  erpApprovals as a,
  erpClients,
  erpOpportunities as o,
  erpQuoteFiles as f,
  erpQuoteRevisions as r,
  erpQuotes as q,
  erpStaff as aStaff,
  erpTasks,
  signContracts as contracts,
  signDeliveries as d,
  signEvents as e,
  signEvidence as evidence,
  signRequests as i,
} from "../../shared/erp-schema";
import {
  consentText,
  consentVersion,
  declineReasons,
  deliveryLabels,
  privacyText,
  privacyVersion,
  type Purpose,
  purposeLabels,
  quoteApprovalSummary,
  type SendSnapshot,
  signLabels,
  signSubmit,
} from "../../shared/erp-sign";
import { cleanErpText, publicText } from "../../shared/erp-validation";
import { actor, approvalOwner, type BillingDb, type BillingTx } from "./billing-records";
import { conflict, type DecisionInput, denied, missing, seoulDay } from "./billing-domain";
import { checkDm } from "./slack-billing";
import type { SlackInteraction } from "../../shared/erp-slack-billing";
import { completedPdf, signatureInk } from "./sign-pdf";
import { sha256 } from "./quote-pdf";
import { mailbox, mailConfig, sendSignMail, type SignMail } from "./sign-mail";
import { intakeError } from "./intake-log";
import { ErpStoreError } from "./error";

type Tx = BillingTx;
type Invite = typeof i.$inferSelect;
type Connection = { ip: string | null; device: string | null };
const unavailable = () =>
  new ErpStoreError(410, "사용할 수 없는 서명 링크입니다. 담당자에게 새 링크를 요청해 주세요.");
const active = ["preparing", "open"] as const;
function logSignError(action: string, error: unknown) {
  console.warn(action, { name: error instanceof ErpStoreError ? "ErpStoreError" : intakeError(error).name });
}
const timeText = (iso: string) =>
  new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }) + " (한국시간) · " +
  new Date(iso).toISOString();
const expires = (day: string) => Date.parse(day + "T00:00:00+09:00") + 86400000;
async function note(tx: Tx, quoteId: string, staffId: string | null, text: string) {
  await tx.insert(erpActivity).values({
    entity: "quote",
    entityId: quoteId,
    action: "update",
    staffId,
    note: text,
  });
}
export async function lockSigningQuote(tx: Tx, id: string) {
  const [parent] = await tx.select({ opportunityId: q.opportunityId, clientId: o.clientId }).from(q).innerJoin(
    o,
    eq(o.id, q.opportunityId),
  ).where(eq(q.id, id));
  if (!parent) throw missing();
  if (parent.clientId) {
    await tx.select({ id: erpClients.id }).from(erpClients).where(eq(erpClients.id, parent.clientId)).for("share");
  }
  // 기회 이동과 서명 처리 모두 기회 → 견적 순서로 잠근다.
  await tx.select({ id: o.id }).from(o).where(eq(o.id, parent.opportunityId)).for("update");
  const [quote] = await tx.select().from(q).where(eq(q.id, id)).for("update");
  if (!quote) throw missing();
  return quote;
}
async function original(tx: Tx, revisionId: string, kind: "original" | "signed", expected?: string) {
  const [file] = await tx.select().from(f).where(and(eq(f.revisionId, revisionId), eq(f.kind, kind)));
  if (!file?.sha256Sum) throw conflict("보관 문서를 확인해 주세요.");
  const pdf = Buffer.from(file.pdf), hash = sha256(pdf);
  if (hash !== Buffer.from(file.sha256Sum).toString("hex") || (expected && hash !== expected)) {
    throw conflict("문서 해시가 일치하지 않습니다.");
  }
  return { pdf, hash, box: file.signatureBox };
}
async function event(tx: Tx, id: string, event: string, at: string, connection?: Connection) {
  const [row] = await tx.insert(e).values({ requestId: id, event, at, ...connection }).returning({ id: e.id });
  return row.id;
}
async function closeInvite(
  tx: Tx,
  inv: Invite,
  state: "expired" | "declined" | "revoked",
  reason: string,
  at: string,
  connection?: Connection,
) {
  const closedDay = seoulDay(new Date(at));
  await tx.update(i).set({
    state,
    closedAt: at,
    closeReason: reason,
    tokenHash: null,
    purgeViewsAfter: (Number(closedDay.slice(0, 4)) + 1) + closedDay.slice(4).replace("-02-29", "-02-28"),
  }).where(eq(i.id, inv.id));
  await tx.update(a).set({ state: "closed", closedAt: at, closedReason: "대상 초대 " + signLabels[state] }).where(
    and(eq(a.quoteRevisionId, inv.revisionId), eq(a.state, "pending"), lt(a.requestedAt, inv.createdAt)),
  );
  await tx.update(d).set({ state: "off", resultAt: at }).where(
    and(eq(d.requestId, inv.id), eq(d.purpose, "invitation"), eq(d.state, "pending")),
  );
  await event(tx, inv.id, state, at, connection);
  await note(tx, inv.quoteId, null, "서명 " + signLabels[state] + " · " + reason);
  if (state !== "revoked") {
    const [quote] = await tx.select().from(q).where(eq(q.id, inv.quoteId));
    const [op] = await tx.select().from(o).where(eq(o.id, quote.opportunityId));
    if (!op.archivedAt && !["lost", "signed"].includes(op.stage)) {
      await tx.insert(erpTasks).values({
        entity: "opportunity",
        entityId: op.id,
        body: "견적 서명 " + signLabels[state] + " 후속 연락",
        dueOn: seoulDay(new Date(at)),
        assignedTo: op.assignedTo,
        createdBy: op.assignedTo,
        creationKey: randomUUID(),
        eventKey: "sign/" + inv.id,
        inputHash: sha256(inv.id),
      });
    }
  }
}
// 호출자는 견적 행을 먼저 잠근다. 새 판·보관·새 승인에 이전 세션도 함께 닫힌다.
export async function closeQuoteSigning(
  tx: Tx,
  quoteId: string,
  revisionId: string,
  why: string,
  at: string,
  allowSigned = false,
) {
  const [contract] = await tx.select({ id: contracts.id }).from(contracts).where(eq(contracts.quoteId, quoteId));
  if (contract && !allowSigned) throw conflict("계약이 성립한 견적입니다.");
  const open = await tx.select().from(i).where(and(eq(i.quoteId, quoteId), inArray(i.state, [...active])));
  for (const inv of open) await closeInvite(tx, inv, "revoked", why, at);
  await tx.update(a).set({ state: "closed", closedAt: at, closedReason: why }).where(
    and(eq(a.quoteRevisionId, revisionId), eq(a.state, "pending")),
  );
}
export async function closeSalesSigning(
  tx: Tx,
  subject: "client" | "opportunity",
  id: string,
  why: string,
  at: string,
  changingStage = false,
) {
  const rows = await tx.select({ quoteId: q.id, revId: r.id }).from(q)
    .innerJoin(o, eq(o.id, q.opportunityId)).innerJoin(r, and(eq(r.quoteId, q.id), eq(r.revision, q.latest)))
    .where(subject === "client" ? or(eq(o.clientId, id), eq(r.clientId, id)) : eq(o.id, id))
    .orderBy(asc(q.id)).for("update", { of: q });
  for (const row of rows) {
    const [contract] = await tx.select({ id: contracts.id }).from(contracts).where(
      eq(contracts.quoteId, row.quoteId),
    );
    if (contract) {
      if (changingStage) throw conflict("계약이 성립한 기회입니다.");
      continue;
    }
    await closeQuoteSigning(tx, row.quoteId, row.revId, why, at);
  }
}
async function advance(
  tx: Tx,
  quote: typeof q.$inferSelect,
  stage: "sent" | "signed",
  staffId: string | null,
  at: string,
) {
  const [op] = await tx.select().from(o).where(eq(o.id, quote.opportunityId)).for("update");
  if (stage === "sent" && (op.archivedAt || op.stage === "lost")) return op;
  if (op.archivedAt || op.stage === "lost") throw conflict("기회 상태를 확인해 주세요.");
  if (op.stage !== stage && op.stage !== "signed") {
    await tx.update(o).set({ stage, version: op.version + 1, updatedAt: at }).where(eq(o.id, op.id));
    await tx.insert(erpActivity).values({
      entity: "opportunity",
      entityId: op.id,
      staffId,
      action: "update",
      note: quote.quoteNo + " · " + (stage === "sent" ? "견적 전달" : "계약 서명 완료"),
    });
  }
  return op;
}
export class SigningService {
  constructor(
    private db: BillingDb,
    private now = () => new Date(),
    private config = mailConfig,
    private mail = sendSignMail,
  ) {}
  async request(
    id: string,
    staffId: string,
    v: {
      revision: number;
      expectedVersion: number;
      requestKey: string;
      mode: "manual" | "smtp";
      replyTo?: string;
    },
  ) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${staffId + v.requestKey}))`);
      const owner = await approvalOwner(tx), quote = await lockSigningQuote(tx, id);
      const [rev] = await tx.select().from(r).where(and(eq(r.quoteId, id), eq(r.revision, v.revision)));
      if (!rev) throw conflict("견적 판을 확인해 주세요.");
      const replyTo = mailbox.parse(cleanErpText(v.replyTo ?? rev.terms.supplier.email).trim());
      const [old] = await tx.select().from(a).where(
        and(eq(a.requestedBy, staffId), eq(a.requestKey, v.requestKey)),
      );
      if (old) {
        if (
          old.quoteRevisionId !== rev?.id || old.targetVersion !== v.expectedVersion ||
          (old.snapshot as SendSnapshot).mode !== v.mode || (old.snapshot as SendSnapshot).replyTo !== replyTo
        ) throw conflict();
        return { id: old.id };
      }
      if (
        !rev?.frozenAt || quote.archivedAt || quote.latest !== v.revision ||
        rev.contentVersion !== v.expectedVersion || this.now().getTime() >= expires(rev.validUntil)
      ) throw conflict("현재 유효한 고정 판을 선택해 주세요.");
      if (rev.terms.templateVersion !== "견적-2") {
        throw conflict("전자서명 약정이 포함된 새 견적 판을 만들어 주세요.");
      }
      const [customer] = await tx.select({ archived: erpClients.archivedAt }).from(erpClients).where(
        eq(erpClients.id, rev.clientId),
      );
      if (!customer || customer.archived) throw conflict("거래처 보관 상태를 확인해 주세요.");
      const [op] = await tx.select().from(o).where(eq(o.id, quote.opportunityId)).for("share");
      if (!op || op.archivedAt || op.stage === "lost" || op.clientId !== rev.clientId) {
        throw conflict("거래처와 기회를 확인해 주세요.");
      }
      const t = rev.terms, st = t.serviceTerms;
      if (
        !t.recipient || !mailbox.safeParse(t.recipient).success || !st.description ||
        (t.serviceKind === "monthly" && (!rev.siteId || !st.startOn || !st.endOn || !st.visitCycle))
      ) {
        throw conflict(
          "수신 이메일과 업무·계약 조건을 확인해 주세요. 정기관리는 현장·방문 주기·시작일·종료일이 필요합니다.",
        );
      }
      const cfg = this.config();
      if (v.mode === "smtp" && !cfg.enabled) {
        throw conflict("자동 메일이 꺼져 있습니다. 수동 전달을 선택해 주세요.");
      }
      const at = this.now().toISOString();
      const overdue = await tx.select().from(i).where(
        and(eq(i.quoteId, id), inArray(i.state, [...active]), lte(i.expiresAt, at)),
      );
      for (const inv of overdue) await closeInvite(tx, inv, "expired", "유효기간 경과", at);
      const [pending] = await tx.select().from(a).where(
        and(eq(a.quoteRevisionId, rev.id), eq(a.state, "pending")),
      );
      const [contract] = await tx.select().from(contracts).where(eq(contracts.quoteId, id));
      if (pending || contract) throw conflict("대기 중인 결재 또는 체결된 계약이 있습니다.");
      const file = await original(tx, rev.id, "original");
      const snapshot: SendSnapshot = {
        schemaVersion: 1,
        quoteId: id,
        quoteNo: quote.quoteNo,
        revision: rev.revision,
        version: rev.contentVersion,
        clientName: t.clientName,
        title: t.title,
        recipient: t.recipient,
        company: cfg.company,
        replyTo,
        serviceKind: t.serviceKind,
        total: t.total,
        tax: t.tax,
        validUntil: rev.validUntil,
        hash: file.hash,
        mode: v.mode,
        completion: "양쪽에 완료본 송부",
      };
      const [row] = await tx.insert(a).values({
        kind: "quote_send",
        quoteRevisionId: rev.id,
        requestedBy: staffId,
        requestedAt: at,
        assignedTo: owner.id,
        requestKey: v.requestKey,
        targetVersion: rev.contentVersion,
        snapshot,
        snapshotTotal: t.total,
        state: "pending",
      }).returning({ id: a.id });
      await note(tx, id, staffId, "견적 " + rev.revision + "판 발송 승인 요청");
      return row;
    });
  }
  async decision(
    id: string,
    staffId: string,
    decision: "approve" | "reject" | "inspect",
    input: DecisionInput,
    click?: SlackInteraction,
  ) {
    input = { ...input, reason: input.reason && cleanErpText(input.reason).trim() };
    const result = await this.db.transaction(async (tx) => {
      await actor(tx, staffId, true, click?.slackUserId);
      const [first] = await tx.select().from(a).where(eq(a.id, id));
      if (first?.kind !== "quote_send" || !first.quoteRevisionId) throw missing();
      const s = first.snapshot as SendSnapshot, quote = await lockSigningQuote(tx, s.quoteId);
      const [row] = await tx.select().from(a).where(eq(a.id, id)).for("update");
      if (row.assignedTo !== staffId) throw denied();
      if (click) checkDm(row, click);
      if (row.targetVersion !== input.expectedVersion) throw conflict();
      const self = row.requestedBy === staffId;
      if (
        decision !== "inspect" &&
        ((decision === "reject" || self) && !input.reason || decision === "approve" && self && !input.reconfirmed)
      ) throw new ErpStoreError(400, "내용을 재확인하고 사유를 입력해 주세요.");
      if (row.state !== "pending") {
        if (
          row.decidedBy === staffId && row.decisionReason === (input.reason ?? null) &&
          ((decision === "approve" && row.state === "consumed") ||
            (decision === "reject" && row.state === "rejected"))
        ) {
          const [pending] = decision === "approve" && s.mode === "smtp"
            ? await tx.select({ id: i.id }).from(i)
              .innerJoin(d, eq(d.requestId, i.id)).where(
                and(
                  eq(i.approvalId, id),
                  eq(i.state, "preparing"),
                  eq(d.purpose, "invitation"),
                  eq(d.state, "pending"),
                ),
              )
            : [];
          return { self, quote: quoteApprovalSummary(s), send: pending?.id };
        }
        throw conflict();
      }
      const at = this.now().toISOString();
      if (quote.archivedAt || quote.latest !== s.revision || Date.parse(at) >= expires(s.validUntil)) {
        throw conflict("견적이 변경되거나 만료되었습니다.");
      }
      const [rev] = await tx.select().from(r).where(eq(r.id, first.quoteRevisionId));
      if (
        !rev.frozenAt || rev.terms.recipient !== s.recipient || rev.terms.total !== s.total ||
        rev.contentVersion !== s.version
      ) throw conflict();
      if (decision !== "reject" && rev.terms.templateVersion !== "견적-2") {
        throw conflict("전자서명 약정이 포함된 새 판으로 발송을 요청해 주세요.");
      }
      if (decision !== "reject") await original(tx, rev.id, "original", s.hash);
      if (decision === "inspect") return { self, quote: quoteApprovalSummary(s) };
      await tx.update(a).set({
        state: decision === "approve" ? "consumed" : "rejected",
        decidedBy: staffId,
        decidedAt: at,
        decisionReason: input.reason ?? null,
        decisionVia: click ? "slack" : "web",
      }).where(eq(a.id, id));
      await note(
        tx,
        quote.id,
        staffId,
        (decision === "reject" ? "발송 반려" : self ? "발송 자기승인" : "발송 승인") + " · " +
          (input.reason ? publicText(input.reason) : s.quoteNo),
      );
      if (decision === "reject") return { self, quote: quoteApprovalSummary(s) };
      const [op] = await tx.select().from(o).where(eq(o.id, quote.opportunityId)).for("share");
      if (op.archivedAt || op.stage === "lost" || op.clientId !== rev.clientId) throw conflict();
      await closeQuoteSigning(tx, quote.id, rev.id, "새 발송 승인", at);
      const names = await tx.select({ id: aStaff.id, name: aStaff.name }).from(aStaff).where(
        inArray(aStaff.id, [row.requestedBy, staffId]),
      ).for("share");
      const requester = names.find((v) => v.id === row.requestedBy),
        approver = names.find((v) => v.id === staffId);
      if (!requester || !approver) throw conflict("결재 직원 정보를 확인해 주세요.");
      const [inv] = await tx.insert(i).values({
        requesterName: requester.name,
        approverName: approver.name,
        quoteId: quote.id,
        revisionId: rev.id,
        approvalId: id,
        state: "preparing",
        createdAt: at,
        expiresAt: new Date(Math.min(Date.parse(at) + 7 * 86400000, expires(s.validUntil))).toISOString(),
      }).returning({ id: i.id });
      await tx.insert(d).values({
        requestId: inv.id,
        purpose: "invitation",
        mode: s.mode,
        state: s.mode === "manual" ? "off" : "pending",
        messageId: "<" + inv.id + ".invitation@simda.kr>",
      });
      return { self, quote: quoteApprovalSummary(s), send: s.mode === "smtp" ? inv.id : undefined };
    });
    if (result.send) await this.issue(result.send, staffId, "smtp");
    return { self: result.self, quote: result.quote };
  }
  private async context(tx: Tx, id: string) {
    const [initial] = await tx.select().from(i).where(eq(i.id, id));
    if (!initial) throw unavailable();
    const quote = await lockSigningQuote(tx, initial.quoteId);
    const [inv] = await tx.select().from(i).where(eq(i.id, id)).for("update");
    const [approval] = await tx.select().from(a).where(eq(a.id, inv.approvalId));
    const snap = approval.snapshot as SendSnapshot;
    const [rev] = await tx.select().from(r).where(eq(r.id, inv.revisionId));
    const [op] = await tx.select({ stage: o.stage, archived: o.archivedAt, client: o.clientId }).from(o).where(
      eq(o.id, quote.opportunityId),
    );
    const [client] = await tx.select({ archived: erpClients.archivedAt }).from(erpClients).where(
      eq(erpClients.id, rev.clientId),
    );
    return {
      inv,
      quote,
      approval,
      snap,
      rev,
      available: !!op && !op.archived && op.stage !== "lost" && op.client === rev.clientId && !!client &&
        !client.archived,
    };
  }
  private live(c: Awaited<ReturnType<SigningService["context"]>>, state: "preparing" | "open") {
    if (
      !c.available || c.rev.terms.templateVersion !== "견적-2" || c.inv.state !== state || c.quote.archivedAt ||
      c.quote.latest !== c.snap.revision ||
      c.approval.state !== "consumed" || this.now().getTime() >= Date.parse(c.inv.expiresAt)
    ) throw unavailable();
  }
  async issue(id: string, staffId: string, mode: "manual" | "smtp") {
    const token = randomBytes(32).toString("base64url"), link = "https://simda.kr/sign#" + token;
    const message = await this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      const c = await this.context(tx, id);
      if (c.approval.decidedBy !== staffId || c.snap.mode !== mode) throw denied();
      if (mode === "smtp" && c.inv.state !== "preparing") return null;
      this.live(c, "preparing");
      await original(tx, c.rev.id, "original", c.snap.hash);
      const at = this.now().toISOString();
      await tx.update(i).set({ tokenHash: sha256(token), state: "open" }).where(eq(i.id, id));
      const [delivery] = await tx.select().from(d).where(and(eq(d.requestId, id), eq(d.purpose, "invitation")));
      await tx.update(d).set({ state: mode === "smtp" ? "sending" : "pending", claimedAt: at, attempts: 1 }).where(
        eq(d.id, delivery.id),
      );
      return { purpose: "invitation" as const, snapshot: c.snap, messageId: delivery.messageId!, link };
    });
    if (!message) return {};
    if (mode === "manual") return { link };
    await this.deliver(id, message);
    return {};
  }
  private async deliver(id: string, m: SignMail, attempt = 1) {
    const state = await this.mail(m).catch(() => "review" as const);
    await this.db.transaction(async (tx) => {
      const c = await this.context(tx, id), at = this.now().toISOString();
      const [row] = await tx.select().from(d).where(and(eq(d.requestId, id), eq(d.purpose, m.purpose)));
      if (row.attempts !== attempt || (row.state !== "sending" && row.state !== "review")) return;
      await tx.update(d).set({
        state,
        resultAt: at,
        errorClass: state === "failed" ? "미접수" : state === "review" ? "접수 불명" : null,
      }).where(eq(d.id, row.id));
      if (
        m.purpose === "invitation" && state === "accepted" && c.inv.state === "open" &&
        c.quote.latest === c.rev.revision && !c.quote.archivedAt
      ) {
        await advance(tx, c.quote, "sent", c.approval.decidedBy, at);
      }
      await note(
        tx,
        c.quote.id,
        null,
        "메일 송달 기록 · " + purposeLabels[m.purpose] + " · " + deliveryLabels[state],
      );
    });
  }
  async manualDone(id: string, staffId: string) {
    await this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      const c = await this.context(tx, id);
      if (c.approval.decidedBy !== staffId || c.snap.mode !== "manual") throw denied();
      const [row] = await tx.select().from(d).where(and(eq(d.requestId, id), eq(d.purpose, "invitation")));
      if (row.state === "manual_done") return;
      if (c.inv.state !== "signed") this.live(c, "open");
      if (row.state !== "pending") throw conflict();
      const at = this.now().toISOString();
      await tx.update(d).set({ state: "manual_done", resultAt: at }).where(eq(d.id, row.id));
      await event(tx, id, "manual_done", at);
      await advance(tx, c.quote, "sent", staffId, at);
      await note(tx, c.quote.id, staffId, "승인된 서명 링크 수동 전달");
    });
  }
  async view(token: string, connection: Connection) {
    return this.db.transaction(async (tx) => {
      const [match] = await tx.select({ id: i.id }).from(i).where(eq(i.tokenHash, sha256(token)));
      if (!match) throw unavailable();
      const c = await this.context(tx, match.id);
      this.live(c, "open");
      await original(tx, c.rev.id, "original", c.snap.hash);
      const at = this.now().toISOString(), viewId = await event(tx, c.inv.id, "viewed", at, connection);
      await note(tx, c.quote.id, null, "고객이 서명 문서를 열람함");
      const t = c.rev.terms;
      return {
        id: c.inv.id,
        viewId,
        expiresAt: c.inv.expiresAt,
        details: {
          title: t.title,
          quoteNo: c.snap.quoteNo,
          revision: c.snap.revision,
          lines: t.lines,
          serviceKind: t.serviceKind,
          total: t.total,
          terms: t.serviceTerms,
          validUntil: t.validUntil,
          hash: c.snap.hash,
          consentText,
          consentVersion,
          privacyText,
          privacyVersion,
        },
      };
    });
  }
  async file(id: string, viewId: string, signed: boolean) {
    return this.db.transaction(async (tx) => {
      const c = await this.context(tx, id);
      if (!signed) {
        this.live(c, "open");
        return (await original(tx, c.rev.id, "original", c.snap.hash)).pdf;
      }
      const [proof] = await tx.select().from(evidence).where(eq(evidence.requestId, id));
      if (
        c.inv.state !== "signed" || proof?.viewId !== viewId || +this.now() >= Date.parse(proof.signedAt) + 600000
      ) throw unavailable();
      return (await original(tx, c.rev.id, "signed", proof.completedHash)).pdf;
    });
  }
  async decline(id: string, reason: typeof declineReasons[number], connection?: Connection) {
    await this.db.transaction(async (tx) => {
      const c = await this.context(tx, id);
      this.live(c, "open");
      await closeInvite(tx, c.inv, "declined", reason, this.now().toISOString(), connection);
    });
  }
  async submit(id: string, viewId: string, raw: unknown, connection: Connection) {
    const input = signSubmit.parse(raw);
    const hash = await this.db.transaction(async (tx) => {
      const c = await this.context(tx, id);
      if (c.inv.state === "signed") {
        const [old] = await tx.select().from(evidence).where(eq(evidence.requestId, id));
        if (old?.viewId !== viewId || +this.now() >= Date.parse(old.signedAt) + 600000) throw unavailable();
        await original(tx, c.rev.id, "signed", old.completedHash);
        return old.completedHash;
      }
      this.live(c, "open");
      const [view] = await tx.select().from(e).where(
        and(eq(e.id, viewId), eq(e.requestId, id), eq(e.event, "viewed")),
      );
      if (!view || input.hash !== c.snap.hash || c.rev.terms.consentVersion !== consentVersion) {
        throw unavailable();
      }
      const file = await original(tx, c.rev.id, "original", input.hash), at = this.now().toISOString();
      const ink = input.signature.method === "draw" ? signatureInk(input.signature.png) : null;
      const [delivery] = await tx.select().from(d).where(and(eq(d.requestId, id), eq(d.purpose, "invitation")));
      const verification = c.snap.mode === "smtp" ? "이메일 링크" : "수동 전달 링크";
      const views = await tx.select().from(e).where(and(eq(e.requestId, id), eq(e.event, "viewed"))).orderBy(
        asc(e.at),
        asc(e.id),
      );
      const past = await tx.select().from(i).where(
        and(eq(i.revisionId, c.rev.id), inArray(i.state, ["declined", "revoked", "expired"])),
      ).orderBy(asc(i.closedAt), asc(i.id));
      const proof = [
        c.snap.quoteNo + " · " + c.snap.revision + "판 · 원본 " + c.snap.quoteNo + "-v" + c.snap.revision + ".pdf",
        "발송 요청 " + (c.inv.requesterName ?? "당시 이름 미기록") + " · " + timeText(c.approval.requestedAt),
        "승인 " + (c.inv.approverName ?? "당시 이름 미기록") + " · " + timeText(c.approval.decidedAt!),
        "확인 수단 " + verification + " · 승인 수신처 " + c.snap.recipient,
        "송달 " + (delivery.mode === "smtp" ? "이메일" : "수동 전달") + " · " + deliveryLabels[delivery.state] +
        " · " +
        (delivery.resultAt ? timeText(delivery.resultAt) : "전달 확인 전") + " · " +
        (delivery.mode === "smtp" ? delivery.messageId : "수동 전달"),
        "이전 종료 초대 · " +
        (past.map((v) => signLabels[v.state] + " " + timeText(v.closedAt!)).join(" / ") || "없음"),
        "열람 " + views.length + "회 · 첫 열람 " + timeText(views[0].at) + " · 마지막 열람 " +
        timeText(views[views.length - 1].at),
        ...views.map((v, n) =>
          (n + 1) + "번째 열람 " + timeText(v.at) + " · " + (v.ip ?? "IP 확인 불가") + " · " +
          (v.device ?? "기기 확인 불가")
        ),
        "서명자 " + input.name + " · " + input.capacity,
        "제출·동의 " + timeText(at) + " · " + (connection.ip ?? "IP 확인 불가") + " · " +
        (connection.device?.slice(0, 180) ?? "기기 확인 불가"),
        consentVersion + " · " + consentText,
        privacyVersion + " · " + privacyText,
        "원본 SHA-256 " + file.hash,
        "완료본 해시와 양쪽 송달 결과는 서명 원장에 기록합니다.",
      ];
      const pdf = await completedPdf(file.pdf, file.box, input.name, ink, proof), completedHash = sha256(pdf);
      this.live(c, "open");
      const op = await advance(tx, c.quote, "signed", null, at);
      if (op.clientId !== c.rev.clientId) throw conflict();
      await tx.insert(f).values({ revisionId: c.rev.id, kind: "signed", pdf, signatureBox: file.box });
      await tx.insert(evidence).values({
        requestId: id,
        revisionId: c.rev.id,
        viewId,
        signerName: input.name,
        capacity: input.capacity,
        method: input.signature.method,
        typed: input.signature.method === "typed" ? input.signature.text : null,
        signaturePng: ink,
        signedAt: at,
        ...connection,
        consentAt: at,
        consentVersion,
        consentText,
        privacyVersion,
        privacyText,
        verification,
        originalHash: file.hash,
        completedHash,
      });
      const end = c.rev.terms.serviceTerms.endOn;
      await tx.insert(contracts).values({
        quoteId: c.quote.id,
        revisionId: c.rev.id,
        requestId: id,
        clientId: c.rev.clientId,
        siteId: c.rev.siteId,
        assignedTo: op.assignedTo,
        serviceKind: c.snap.serviceKind,
        createdAt: at,
        retainThrough: end && !c.rev.terms.serviceTerms.autoRenew
          ? (Number(end.slice(0, 4)) + 10) + "-12-31"
          : null,
      });
      await tx.update(i).set({ state: "signed", closedAt: at, tokenHash: null }).where(eq(i.id, id));
      await tx.update(a).set({ state: "closed", closedAt: at, closedReason: "서명 완료" }).where(
        and(eq(a.quoteRevisionId, c.rev.id), eq(a.state, "pending")),
      );
      await event(tx, id, "signed", at, connection);
      await note(tx, c.quote.id, null, "서명 완료 · SHA-256 " + completedHash);
      for (const purpose of ["signed_customer", "signed_company"] as const) {
        const enabled = this.config().enabled && (purpose === "signed_customer" || !!c.snap.company);
        await tx.insert(d).values({
          requestId: id,
          purpose,
          mode: "smtp",
          state: enabled ? "pending" : "off",
          messageId: "<" + id + "." + purpose + "@simda.kr>",
        });
      }
      return completedHash;
    });
    return { hash };
  }
  async dispatchCompleted(id: string) {
    for (const purpose of ["signed_customer", "signed_company"] as const) {
      try {
        await this.sendCompleted(id, purpose);
      } catch (error) {
        logSignError("[서명 완료 메일]", error);
      }
    }
  }
  async sendCompleted(
    id: string,
    purpose: Exclude<Purpose, "invitation">,
    retryBy?: string,
    confirmedAttempt?: number,
  ) {
    const m = await this.db.transaction(async (tx) => {
      const c = await this.context(tx, id);
      const [row] = await tx.select().from(d).where(and(eq(d.requestId, id), eq(d.purpose, purpose)));
      if (retryBy) await actor(tx, retryBy, true);
      if (row && retryBy && confirmedAttempt !== undefined) {
        const stale = row.state === "sending" && row.claimedAt &&
          +this.now() - Date.parse(row.claimedAt) >= 300000;
        if (row.attempts !== confirmedAttempt || row.state !== "review" && !stale) {
          throw conflict("송달 상태가 바뀌었습니다. 다시 확인해 주세요.");
        }
        await tx.update(d).set({
          state: "failed",
          errorClass: "대표 미수신 확인",
          resultAt: this.now().toISOString(),
        }).where(eq(d.id, row.id));
        await note(tx, c.quote.id, retryBy, purposeLabels[purpose] + " 미수신 확인 후 재시도");
        row.state = "failed";
      }
      if (
        !row || !(row.state === "pending" || retryBy && ["failed", "off"].includes(row.state)) ||
        !this.config().enabled || purpose === "signed_company" && !c.snap.company
      ) return;
      const [proof] = await tx.select().from(evidence).where(eq(evidence.requestId, id));
      const file = await original(tx, c.rev.id, "signed", proof.completedHash);
      await tx.update(d).set({ state: "sending", attempts: row.attempts + 1, claimedAt: this.now().toISOString() })
        .where(eq(d.id, row.id));
      return {
        snapshot: c.snap,
        purpose,
        attempt: row.attempts + 1,
        messageId: row.messageId!,
        pdf: file.pdf,
        hash: file.hash,
      };
    });
    if (m) await this.deliver(id, m, m.attempt);
  }
  async withdraw(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      const staff = await actor(tx, staffId);
      const [prior] = await tx.select().from(a).where(eq(a.id, id));
      if (prior?.kind !== "quote_send") throw missing();
      const snap = prior.snapshot as SendSnapshot;
      await lockSigningQuote(tx, snap.quoteId);
      const [row] = await tx.select().from(a).where(eq(a.id, id)).for("update");
      if (row.requestedBy !== staffId && staff.role !== "owner") throw denied();
      const at = this.now().toISOString();
      if (row.state === "pending") {
        await tx.update(a).set({ state: "closed", closedAt: at, closedReason: "발송 요청 철회" }).where(
          eq(a.id, id),
        );
        await note(tx, snap.quoteId, staffId, "발송 요청 철회");
        return;
      }
      const [invite] = await tx.select().from(i).where(eq(i.approvalId, id));
      if (!invite || !active.some((v) => v === invite.state)) throw conflict();
      await closeInvite(tx, invite, "revoked", "직원 회수", at);
    });
  }
  async detail(quoteId: string, staffId: string) {
    const invites = await this.db.select().from(i).where(eq(i.quoteId, quoteId)).orderBy(
      desc(i.createdAt),
      desc(i.id),
    );
    const pending = await this.db.select({ id: a.id, revision: r.revision, requester: a.requestedBy }).from(a)
      .innerJoin(r, eq(r.id, a.quoteRevisionId)).where(and(eq(r.quoteId, quoteId), eq(a.state, "pending")));
    const cfg = this.config();
    const [staff] = await this.db.select({ role: aStaff.role }).from(aStaff).where(eq(aStaff.id, staffId));
    const [contract] = await this.db.select({ id: contracts.id, assignedTo: contracts.assignedTo }).from(contracts)
      .where(
        eq(contracts.quoteId, quoteId),
      );
    const canDownload = staff?.role === "owner" || contract?.assignedTo === staffId;
    const requests = await Promise.all(invites.map(async (inv) => {
      const [approval] = await this.db.select().from(a).where(eq(a.id, inv.approvalId));
      const deliveries = await this.db.select().from(d).where(eq(d.requestId, inv.id));
      const views = await this.db.select({ at: e.at }).from(e).where(
        and(eq(e.requestId, inv.id), eq(e.event, "viewed")),
      ).orderBy(desc(e.at));
      const state = active.some((s) => s === inv.state) && Date.parse(inv.expiresAt) <= this.now().getTime()
        ? "expired"
        : inv.state;
      return {
        id: inv.id,
        approvalId: approval.id,
        requester: approval.requestedBy,
        revision: (approval.snapshot as SendSnapshot).revision,
        state,
        expiresAt: inv.expiresAt,
        viewCount: views.length,
        lastViewed: views[0]?.at,
        owner: approval.decidedBy,
        mode: (approval.snapshot as SendSnapshot).mode,
        hasArchiveTarget: !!(approval.snapshot as SendSnapshot).company,
        deliveries: deliveries.map((v) => ({
          purpose: v.purpose,
          attempts: v.attempts,
          state: v.state === "sending" && v.claimedAt && Date.parse(v.claimedAt) + 300000 < this.now().getTime()
            ? "review" as const
            : v.state,
          resultAt: v.resultAt,
        })),
      };
    }));
    return { canDownload, contractId: contract?.id, smtp: cfg.enabled, company: !!cfg.company, pending, requests };
  }
  async approvalDetail(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, true);
      const [row] = await tx.select().from(a).where(eq(a.id, id));
      if (row?.kind !== "quote_send") throw missing();
      if (row.assignedTo !== staffId) throw denied();
      return {
        snapshot: row.snapshot as SendSnapshot,
        state: row.state,
        self: row.requestedBy === staffId,
        reason: row.decisionReason ?? row.closedReason,
      };
    });
  }
  async staffFile(id: string, staffId: string) {
    return this.db.transaction(async (tx) => {
      const staff = await actor(tx, staffId);
      const c = await this.context(tx, id);
      const [contract] = await tx.select({ assignedTo: contracts.assignedTo }).from(contracts).where(
        eq(contracts.requestId, id),
      );
      if (staff.role !== "owner" && contract?.assignedTo !== staffId) throw denied();
      const [p] = await tx.select().from(evidence).where(eq(evidence.requestId, id));
      if (!p || c.inv.state !== "signed") throw missing();
      const file = await original(tx, c.rev.id, "signed", p.completedHash);
      await tx.insert(erpActivity).values({
        entity: "quote",
        entityId: c.quote.id,
        staffId,
        action: "read",
        note: "서명 완료본 열람 · " + c.snap.quoteNo + " " + c.snap.revision + "판",
      });
      return file.pdf;
    });
  }
  async maintain() {
    const now = this.now().toISOString();
    const expired = await this.db.select().from(i).where(and(inArray(i.state, [...active]), lte(i.expiresAt, now)))
      .limit(100);
    for (const inv of expired) {
      try {
        await this.db.transaction(async (tx) => {
          const c = await this.context(tx, inv.id);
          if (
            active.some((s) => s === c.inv.state) && Date.parse(c.inv.expiresAt) <= Date.parse(now)
          ) await closeInvite(tx, c.inv, "expired", "유효기간 경과", now);
        });
      } catch (error) {
        logSignError("[서명 만료 점검]", error);
      }
    }
    await this.db.update(d).set({ state: "review", errorClass: "접수 확인 필요" }).where(
      and(eq(d.state, "sending"), lte(d.claimedAt, new Date(Date.parse(now) - 300000).toISOString())),
    );
    const pending = await this.db.select().from(d).where(and(eq(d.state, "pending"), eq(d.mode, "smtp"))).orderBy(
      d.id,
    ).limit(50);
    for (const row of pending) {
      try {
        if (row.purpose !== "invitation") {
          await this.sendCompleted(row.requestId, row.purpose);
          continue;
        }
        const [inv] = await this.db.select().from(i).where(eq(i.id, row.requestId));
        if (inv?.state === "preparing") {
          const [approval] = await this.db.select().from(a).where(eq(a.id, inv.approvalId));
          await this.issue(inv.id, approval.assignedTo, "smtp");
        }
      } catch (error) {
        logSignError("[서명 송달 점검]", error);
      }
    }
    await this.db.update(a).set({ state: "closed", closedReason: "견적 유효기간 만료", closedAt: now }).where(
      and(
        eq(a.kind, "quote_send"),
        eq(a.state, "pending"),
        sql`(${a.snapshot}->>'validUntil')::date < ${seoulDay(this.now())}::date`,
      ),
    );
  }
}
