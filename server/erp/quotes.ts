import { closeQuoteSigning,lockSigningQuote } from "./sign-service";
import { signRequests, erpApprovals } from "../../shared/erp-schema";
import { signLabels, type SendSnapshot } from "../../shared/erp-sign";
import { and, asc, desc, eq, ilike, isNotNull, isNull, inArray, or, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  erpActivity,
  erpOpportunities as o,
  erpQuoteFiles as f,
  erpQuoteRevisions as r,
  erpQuotes as q,
} from "../../shared/erp-schema";
import {
  defaultValidity,
  type expectedQuote,
  quoteAmounts,
  quoteTotalLabels,
  type QuoteCommand,
  type quoteFilter,
  type QuoteInput,
  quoteInput,
  type QuoteTerms,
} from "../../shared/erp-quotes";
import { cleanErpText, publicLabel, publicText } from "../../shared/erp-validation";
import { actor, type BillingDb, type BillingTx, lockParties, validParties } from "./billing-records";
import { conflict, denied, missing, seoulDay } from "./billing-domain";
import { supplierForIndustry } from "./supplier";
import { quoteSeal, renderQuotePdf, sha256 } from "./quote-pdf";
import { csvLine } from "./crm";
import { ErpStoreError } from "./error";
type Expected = z.infer<typeof expectedQuote>;
type Filter = z.infer<typeof quoteFilter>;
const now = () => new Date().toISOString();
async function audit(
  tx: BillingTx,
  staffId: string,
  id: string,
  action: "create" | "update" | "archive" | "restore" | "read",
  note: string,
) {
  await tx.insert(erpActivity).values({ entity: "quote", entityId: id, staffId, action, note });
}
async function opportunity(tx: BillingTx, id: string) {
  const [op] = await tx.select().from(o).where(eq(o.id, id)).for("share");
  if (!op || op.archivedAt || !op.clientId) throw conflict("사용 중인 기회에 거래처를 먼저 연결해 주세요.");
  return op;
}
async function termsFor(tx: BillingTx, input: QuoteInput, op: Awaited<ReturnType<typeof opportunity>>, today: string) {
  const year = Number(today.slice(0, 4));
  // 윤년의 2월 29일에서 한 해를 옮기면 2월 말일이다.
  const monthDay = today.slice(4) === "-02-29" ? "-02-28" : today.slice(4);
  if (input.writtenOn < (year - 1) + monthDay || input.writtenOn > (year + 1) + monthDay) {
    throw new ErpStoreError(400, "작성일은 서울 오늘 기준 앞뒤 1년 이내로 선택해 주세요.");
  }
  if (op.id !== input.opportunityId || op.clientId !== input.clientId) {
    throw conflict("기회에 연결된 거래처를 선택해 주세요.");
  }
  const parties = await lockParties(tx, [input.clientId], [input.siteId]);
  validParties(input.clientId, input.siteId, parties);
  const { opportunityId, clientId, siteId, ...fields } = input;
  const supplier = supplierForIndustry(input.industry), seal = input.useSeal ? quoteSeal() : null;
  if (input.useSeal && !seal) throw conflict("직인이 등록되지 않았습니다. 무직인으로 저장해 주세요.");
  const terms: QuoteTerms = {
    ...fields,
    ...quoteAmounts(input.lines, input.taxType),
    schemaVersion: 1,
    templateVersion: "견적-2",
    consentVersion: "계약-1",
    validUntil: input.validUntil ?? defaultValidity(input.writtenOn),
    sealVersion: seal ? sha256(seal) : null,
    clientName: cleanErpText(parties.clients[0].legalName || parties.clients[0].name),
    siteName: parties.sites[0] ? cleanErpText(parties.sites[0].name) : null,
    companyRecipient: supplier.manager.email,
    supplier: {
      organizationName: supplier.organizationName,
      identificationNumber: supplier.identificationNumber,
      representativeName: supplier.representativeName,
      address: supplier.address,
      businessType: supplier.businessType,
      businessItem: supplier.businessItem,
      email: supplier.manager.email,
    },
  };
  return terms;
}
async function head(tx: BillingTx, id: string, expected: Expected, allowArchive = false) {
  const quote = await lockSigningQuote(tx,id);
  if (!quote) throw missing();
  if ((quote.archivedAt && !allowArchive) || quote.latest !== expected.revision) throw conflict();
  const [rev] = await tx.select().from(r).where(and(eq(r.quoteId, id), eq(r.revision, quote.latest))).for(
    "update",
  );
  if (!rev || rev.contentVersion !== expected.expectedVersion) throw conflict();
  return { quote, rev };
}
async function bytes(db: BillingDb | BillingTx, quote: typeof q.$inferSelect, rev: typeof r.$inferSelect) {
  if (rev.frozenAt) {
    const [file] = await db.select().from(f).where(and(eq(f.revisionId, rev.id), eq(f.kind, "original")));
    if (!file?.sha256Sum || sha256(Buffer.from(file.pdf))!==Buffer.from(file.sha256Sum).toString("hex")) throw conflict("보관 원본을 확인해 주세요.");
    return {
      pdf: Buffer.from(file.pdf),
      hash: Buffer.from(file.sha256Sum).toString("hex"),
      signatureBox: file.signatureBox,
    };
  }
  const seal = rev.terms.useSeal ? quoteSeal() : null;
  if ((seal ? sha256(seal) : null) !== rev.terms.sealVersion) {
    throw conflict("직인이 바뀌었습니다. 초안을 다시 저장해 주세요.");
  }
  return renderQuotePdf(quote.quoteNo, rev.revision, rev.terms, seal);
}
export class QuoteService {
  constructor(private db: BillingDb, private clock = () => new Date()) {}
  async list(filter: Filter = {}, offset = 0, limit?: number) {
    const title = sql<string>`${r.terms}->>'title'`, client = sql<string>`${r.terms}->>'clientName'`;
    const pattern = "%" + (filter.q ?? "").replace(/[\\_%]/g, "\\$&") + "%";
    const query = this.db.select({
      id: q.id,
      quoteNo: q.quoteNo,
      opportunityId: q.opportunityId,
      archivedAt: q.archivedAt,
      revision: r.revision,
      revisionId: r.id,
      frozenAt: r.frozenAt,
      validUntil: r.validUntil,
      terms: r.terms,
    }).from(q)
      .innerJoin(r, and(eq(q.id, r.quoteId), eq(q.latest, r.revision))).where(
        and(
          filter.archived === "true" ? isNotNull(q.archivedAt) : isNull(q.archivedAt),
          filter.opportunityId ? eq(q.opportunityId, filter.opportunityId) : undefined,
          filter.q ? or(ilike(title, pattern), ilike(client, pattern), ilike(q.quoteNo, pattern)) : undefined,
        ),
      )
      .orderBy(desc(q.createdAt), asc(q.id)).offset(offset).$dynamic();
    const rows = limit === undefined ? await query : await query.limit(limit);
    return rows.map(({ terms, ...row }) => ({
      ...row,
      title: terms.title,
      client: terms.clientName,
      total: terms.total,
      serviceKind: terms.serviceKind,
    }));
  }
  async toolRows(name: string | undefined, offset: number, limit: number) {
    const rows = await this.list({ q: name && cleanErpText(name) }, offset, limit + 1);
    const page = rows.slice(0, limit), revisions = page.map(row => row.revisionId);
    const progress = new Map<string, string>();
    if (revisions.length) {
      const [invites, pending] = await Promise.all([
        this.db.select({ revisionId: signRequests.revisionId, state: signRequests.state, expiresAt: signRequests.expiresAt })
          .from(signRequests).where(inArray(signRequests.revisionId, revisions)).orderBy(desc(signRequests.createdAt), desc(signRequests.id)),
        this.db.select({ revisionId: erpApprovals.quoteRevisionId }).from(erpApprovals)
          .where(and(inArray(erpApprovals.quoteRevisionId, revisions), eq(erpApprovals.state, "pending"))),
      ]);
      for (const inv of invites) {
        if (progress.has(inv.revisionId)) continue;
        const expired = (inv.state === "open" || inv.state === "preparing") && Date.parse(inv.expiresAt) <= +this.clock();
        progress.set(inv.revisionId, signLabels[expired ? "expired" : inv.state]);
      }
      for (const request of pending) {
        if (request.revisionId) progress.set(request.revisionId, "발송 승인 대기");
      }
    }
    return {
      items: page.map(v => ({
        signingStatus: progress.get(v.revisionId) ?? "서명 요청 전",
        id: v.id,
        quoteNo: v.quoteNo,
        title: publicText(v.title),
        client: publicLabel(v.client),
        revision: v.revision,
        serviceKind: v.serviceKind,
        totalLabel: quoteTotalLabels[v.serviceKind],
        total: v.total,
        validUntil: v.validUntil,
        frozen: !!v.frozenAt,
      })),
      hasMore: rows.length > limit,
    };
  }
  async detail(id: string, revision?: number) {
    return this.db.transaction(async (tx) => {
      const [record] = await tx.select({quote:q, assignedTo:o.assignedTo}).from(q).innerJoin(o,eq(o.id,q.opportunityId)).where(eq(q.id,id)).for("share");
      if (!record) throw missing();
      const {quote, assignedTo}=record;
      const [rev] = await tx.select().from(r).where(
        and(eq(r.quoteId, id), eq(r.revision, revision ?? quote.latest)),
      );
      if (!rev) throw missing();
      const revisions = await tx.select({ revision: r.revision, frozenAt: r.frozenAt }).from(r).where(
        eq(r.quoteId, id),
      ).orderBy(desc(r.revision));
      return {
        id,
        quoteNo: quote.quoteNo,
        opportunityId: quote.opportunityId,
        assignedTo,
        archivedAt: quote.archivedAt,
        latest: quote.latest,
        rev,
        approvedForSeal:rev.terms.useSeal&&!!(await tx.select({id:erpApprovals.id}).from(erpApprovals).where(and(eq(erpApprovals.quoteRevisionId,rev.id),eq(erpApprovals.state,"consumed"))).limit(1))[0],
        revisions,
      };
    });
  }
  async document(id: string, revision: number, version: number, staffId: string) {
    return this.db.transaction(async (tx) => {
      const [quote] = await tx.select().from(q).where(eq(q.id, id)).for("share");
      if (!quote) throw missing();
      const [rev] = await tx.select().from(r).where(and(eq(r.quoteId, id), eq(r.revision, revision)));
      if (!rev) throw missing();
      const staff = await actor(tx, staffId);
      if (rev.contentVersion !== version) throw conflict();
      let approvedHash: string | undefined;
      if (rev.terms.useSeal && staff.role !== "owner") {
        const [approved] = await tx.select().from(erpApprovals).where(and(
          eq(erpApprovals.quoteRevisionId, rev.id), eq(erpApprovals.state, "consumed"),
        )).limit(1);
        if (!rev.frozenAt || !approved?.decidedBy || approved.decidedBy !== approved.assignedTo) throw denied();
        approvedHash = (approved.snapshot as SendSnapshot).hash;
        if (!approvedHash) throw conflict();
      }
      const file = await bytes(tx, quote, rev);
      if (approvedHash && file.hash !== approvedHash) throw conflict("승인한 원본 해시를 확인해 주세요.");
      return { ...file, quoteNo: quote.quoteNo };
    });
  }
  async create(staffId: string, input: QuoteInput, key: string, slackUser?: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, input.useSeal, slackUser);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${staffId + key}))`);
      const digest = sha256(JSON.stringify(input));
      const [old] = await tx.select().from(q).where(and(eq(q.createdBy, staffId), eq(q.creationKey, key)));
      if (old) {
        if (old.inputHash !== digest) throw conflict("같은 요청 키의 내용이 다릅니다.");
        return { id: old.id };
      }
      const today = seoulDay(this.clock());
      const op = await opportunity(tx, input.opportunityId), terms = await termsFor(tx, input, op, today);
      const n = await tx.execute<{ serial: string }>(
        sql`SELECT nextval('public.erp_quote_number_seq')::text AS serial`,
      );
      const quoteNo = "Q-" + today.slice(0, 4) + "-" + n.rows[0].serial.padStart(6, "0");
      const [quote] = await tx.insert(q).values({
        quoteNo,
        opportunityId: op.id,
        latest: 1,
        createdBy: staffId,
        creationKey: key,
        inputHash: digest,
      }).returning({ id: q.id });
      await tx.insert(r).values({
        quoteId: quote.id,
        revision: 1,
        contentVersion: 1,
        clientId: input.clientId,
        siteId: input.siteId,
        terms,
        validUntil: terms.validUntil,
      });
      await audit(tx, staffId, quote.id, "create", "1판 초안 작성");
      await tx.insert(erpActivity).values({
        entity: "opportunity",
        entityId: op.id,
        staffId,
        action: "update",
        note: "견적 작성 · " + quoteNo,
      });
      return quote;
    });
  }
  update(id: string, staffId: string, e: Expected, input: QuoteInput) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, input.useSeal);
      const { quote, rev } = await head(tx, id, e);
      if (
        rev.frozenAt || quote.opportunityId !== input.opportunityId ||
        rev.revision > 1 && rev.clientId !== input.clientId
      ) throw conflict("고정한 판이나 연결 대상을 변경할 수 없습니다.");
      const terms = await termsFor(tx, input, await opportunity(tx, input.opportunityId), seoulDay(this.clock()));
      await tx.update(r).set({
        contentVersion: e.expectedVersion + 1,
        clientId: input.clientId,
        siteId: input.siteId,
        terms,
        validUntil: terms.validUntil,
      }).where(eq(r.id, rev.id));
      await audit(tx, staffId, id, "update", rev.revision + "판 초안 수정");
      return { id };
    });
  }
  freeze(id: string, staffId: string, e: Expected, hash: string) {
    return this.db.transaction(async (tx) => {
      const staff = await actor(tx, staffId);
      const { quote, rev } = await head(tx, id, e);
      if (rev.terms.useSeal && staff.role !== "owner") throw denied();
      if (!rev.frozenAt && rev.validUntil < seoulDay(this.clock())) throw conflict("유효일이 지난 견적입니다. 유효일을 확인해 주세요.");
      const original = await bytes(tx, quote, rev);
      if (hash !== original.hash) throw conflict("미리보기 원본이 바뀌었습니다. 다시 확인해 주세요.");
      if (!rev.frozenAt) {
        const op = await opportunity(tx, quote.opportunityId);
        if (op.clientId !== rev.clientId) throw conflict("기회의 거래처가 변경되었습니다.");
        validParties(rev.clientId, rev.siteId, await lockParties(tx, [rev.clientId], [rev.siteId]));
        await tx.update(r).set({ frozenAt: now() }).where(eq(r.id, rev.id));
        await tx.insert(f).values({
          revisionId: rev.id,
          kind: "original",
          pdf: original.pdf,
          signatureBox: original.signatureBox,
        });
        await audit(tx, staffId, id, "update", rev.revision + "판 원본 고정 · " + hash);
      }
      return { id, hash };
    });
  }
  fork(id: string, staffId: string, e: Expected) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const { quote, rev } = await head(tx, id, e);
      if (!rev.frozenAt) throw conflict("현재 초안을 편집해 주세요.");
      const op = await opportunity(tx, quote.opportunityId);
      if (op.clientId !== rev.clientId) throw conflict("기회의 거래처가 변경되었습니다.");
      await closeQuoteSigning(tx,id,rev.id,"새 견적 판",this.clock().toISOString());
      const revision = quote.latest + 1, writtenOn = seoulDay(this.clock()), validUntil = defaultValidity(writtenOn);
      await tx.insert(r).values({
        quoteId: id,
        revision,
        contentVersion: 1,
        clientId: rev.clientId,
        siteId: rev.siteId,
        validUntil,
        terms: { ...rev.terms, templateVersion: "견적-2", writtenOn, validUntil, useSeal: false, sealVersion: null },
      });
      await tx.update(q).set({ latest: revision }).where(eq(q.id, id));
      await audit(tx, staffId, id, "create", revision + "판으로 복사");
      return { id, revision };
    });
  }
  archive(id: string, staffId: string, e: Expected, archive: boolean) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const { quote, rev } = await head(tx, id, e, true);
      if (!!quote.archivedAt === archive) throw conflict();
      if(archive)await closeQuoteSigning(tx,id,rev.id,"견적 보관",this.clock().toISOString(),true);
      await tx.update(q).set({ archivedAt: archive ? now() : null }).where(eq(q.id, id));
      await audit(tx, staffId, id, archive ? "archive" : "restore", "견적 " + (archive ? "보관" : "복원"));
      return { id };
    });
  }
  async commandPreview(cmd: QuoteCommand) {
    return this.db.transaction(async (tx) => {
      const op = await opportunity(tx, cmd.opportunityId);
      const today = seoulDay(this.clock());
      const input = quoteInput.parse({
        opportunityId: op.id,
        clientId: op.clientId,
        siteId: op.siteId,
        title: cmd.title,
        industry: cmd.industry,
        lines: cmd.lines,
        taxType: cmd.taxType,
        serviceKind: cmd.serviceKind,
        writtenOn: today,
      });
      const terms = await termsFor(tx, input, op, today);
      return {
        input,
        terms,
        opportunityTitle: op.title,
        fingerprint: sha256(JSON.stringify([op.version, input, terms])),
      };
    });
  }
  async confirmCommand(staffId: string, cmd: QuoteCommand, fingerprint: string, slackUser?: string) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId, false, slackUser);
      const scoped = new QuoteService(tx as unknown as BillingDb, this.clock);
      const view = await scoped.commandPreview(cmd);
      if (view.fingerprint !== fingerprint) {
        throw conflict("견적의 대상이나 조건이 바뀌었습니다. 새 미리보기를 확인해 주세요.");
      }
      return scoped.create(staffId, view.input, cmd.requestKey, slackUser);
    });
  }
  async export(filter: Filter, staffId: string, write: (v: string) => void) {
    return this.db.transaction(async (tx) => {
      await actor(tx, staffId);
      const scoped = new QuoteService(tx as unknown as BillingDb, this.clock);
      write("\uFEFF" + csvLine(["견적 번호", "판", "거래처", "제목", "서비스 유형", "금액 기준", "금액(원)", "유효일"]));
      for (let off = 0;; off += 250) {
        const batch = await scoped.list(filter, off, 250);
        write(
          batch.map((v) =>
            csvLine([
              v.quoteNo,
              v.revision,
              publicLabel(v.client),
              publicText(v.title),
              v.serviceKind === "monthly" ? "정기관리 (monthly)" : "단건 (once)",
              quoteTotalLabels[v.serviceKind],
              v.total,
              v.validUntil,
            ])
          ).join(""),
        );
        if (batch.length < 250) break;
      }
      await tx.insert(erpActivity).values({
        entity: "quote",
        action: "read",
        staffId,
        note: "견적 CSV 내보내기",
      });
    }, { isolationLevel: "repeatable read" });
  }
}
