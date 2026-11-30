import { createHmac, timingSafeEqual } from "node:crypto";
import {
  bankReviewChoices,
  bankInput,
  type BankInput,
  type BankReviewSnapshot,
  type BankReviewChoices,
  type BankRow,
  type BankPreview,
  type PreviewRow,
} from "../../shared/erp-bank";
import { digest, parseBankFile, parserVersion } from "./bank-parser";
import { ErpStoreError } from "./error";

export type BankActor = { id: string; role: "owner" | "member" };
export type SavedRow = BankRow & { id: string; baseKey: string; occurrence: number };
type Parsed = Awaited<ReturnType<typeof parseBankFile>>;
type Source = Pick<BankInput, "alias" | "kind"> & BankReviewChoices;
export type Review = {
  id: string;
  accountAlias: BankInput["alias"];
  sourceKind: BankInput["kind"];
  parserVersion: string;
  sourceSha256: string;
  inputDigest: string;
  submittedBy: string;
  submittedAt: string;
  snapshot: BankReviewSnapshot | null;
  status: "pending" | "approved" | "rejected";
  decidedBy: string | null;
  decisionDigest: string | null;
  importId: string | null;
};
type Submission = { staffId: string; at: string; version: string };
export type InsertRow = BankRow & { baseKey: string; keyKind: "composite" | "weak"; occurrence: number };
export type ImportResult = { id: string; warning?:string };
export type BankContext = {
  previous(key: string): Promise<{ staffId: string | null; inputDigest: string; resultIds: string[] } | undefined>;
  batch(alias: string, hash: string): Promise<{ id: string; submittedBy: string } | undefined>;
  candidates(alias: string, days: string[]): Promise<SavedRow[]>;
  insert(input: Source, parsed: Parsed, plan: Plan, submission: Submission): Promise<string>;
  review(id: string): Promise<Review | undefined>;
  pending(alias: BankInput["alias"], hash: string): Promise<{ id: string } | undefined>;
  enqueue(
    review: Pick<
      Review,
      | "id"
      | "accountAlias"
      | "sourceKind"
      | "parserVersion"
      | "sourceSha256"
      | "inputDigest"
      | "submittedBy"
      | "submittedAt"
      | "snapshot"
    >
  ): Promise<void>;
  finish(
    id: string,
    status: "approved" | "rejected",
    importId: string | null,
    decisionDigest: string | null
  ): Promise<void>;
  receipt(key: string, fingerprint: string, id: string): Promise<void>;
};
export type RunBank = <T>(
  actor: BankActor,
  alias: string | null,
  key: string,
  write: boolean,
  work: (ctx: BankContext) => Promise<T>
) => Promise<T>;
const bucket = (r: BankRow) => [r.tradedOn, r.direction, r.amount].join("/");
export const bankKey = (alias: string, r: BankRow) =>
  digest(JSON.stringify([alias, r.tradedOn, r.tradedTime, r.timePrecision, r.direction, r.amount, r.balanceAfter]));
const conflict = (message = "자료나 원장이 바뀌었습니다. 미리보기를 다시 확인해 주세요.") =>
  new ErpStoreError(409, message);
function won(current: number, amount: number) {
  const result = current + amount;
  if (!Number.isSafeInteger(result)) throw new ErpStoreError(400, "합계 금액 범위를 확인해 주세요.");
  return result;
}
export function planBank(
  input: Source,
  parsed: Parsed,
  existing: SavedRow[],
  role: BankActor["role"],
  existingId?: string
) {
  const owner = role === "owner",
    byBucket = new Map<string, SavedRow[]>(),
    counts = new Map<string, number>(),
    occurrences = new Map<string, number>();
  for (const r of existing) {
    const k = bucket(r),
      group = byBucket.get(k) ?? [];
    group.push(r);
    byBucket.set(k, group);
    occurrences.set(r.baseKey, Math.max(occurrences.get(r.baseKey) ?? 0, r.occurrence));
  }
  for (const r of parsed.rows) counts.set(bucket(r), (counts.get(bucket(r)) ?? 0) + 1);
  const issues = [...parsed.issues],
    rows: PreviewRow[] = [],
    inserts: InsertRow[] = [],
    state: unknown[] = [];
  let incoming = 0,
    outgoing = 0,
    addedIn = 0,
    addedOut = 0,
    duplicates = 0,
    skipped = 0,
    pending = 0;
  const sorted = parsed.rows
    .filter((r) => owner || r.direction === "in")
    .map((r) => r.tradedOn)
    .sort();
  const period = sorted.length ? [sorted[0], sorted[sorted.length - 1]] : [];
  const needsOwner = !owner && requiresOwner(parsed);
  const conflictRows = new Set<number>();
  for (const row of parsed.rows) {
    const key = bankKey(input.alias, row),
      matches = byBucket.get(bucket(row)) ?? [],
      repeated = counts.get(bucket(row))! > 1;
    const unique =
      matches.length === 1 &&
      !repeated &&
      row.balanceAfter !== null &&
      row.tradedTime !== null &&
      matches[0].baseKey === key &&
      matches[0].memoMasked === row.memoMasked &&
      matches[0].partyLabel === row.partyLabel;
    const status = existingId || unique ? "duplicate" : matches.length || repeated ? "conflict" : "new";
    const decision = input.decisions[String(row.sourceRow)];
    const ids = matches.map((r) => r.id).sort();
    state.push([row.sourceRow, key, status, ids]);
    if (status === "conflict") conflictRows.add(row.sourceRow);
    if (row.direction === "in") incoming = won(incoming, row.amount);
    else outgoing = won(outgoing, row.amount);
    if (status === "duplicate") duplicates++;
    else if (status === "conflict" && !decision) {
      if (owner || row.direction === "in") pending++;
    } else if (status === "conflict" && decision === "skip") skipped++;
    else {
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      inserts.push({
        ...row,
        baseKey: key,
        occurrence,
        keyKind: row.tradedTime && row.balanceAfter !== null ? "composite" : "weak",
      });
      if (row.direction === "in") addedIn = won(addedIn, row.amount);
      else addedOut = won(addedOut, row.amount);
    }
    if (owner || row.direction === "in") {
      const { balanceAfter, ...safe } = row;
      rows.push({
        ...safe,
        ...(owner && { balanceAfter }),
        status,
        candidates: matches
          .slice(0, 4)
          .map((r) =>
            [
              r.tradedOn,
              r.tradedTime ?? "시각 없음",
              r.partyLabel ?? "표기 없음",
              ...(owner
                ? [r.balanceAfter === null ? "잔액 없음" : "잔액 " + r.balanceAfter.toLocaleString("ko-KR") + "원"]
                : []),
            ].join(" · ")
          ),
      });
    }
  }
  if (Object.keys(input.decisions).some((k) => !conflictRows.has(Number(k))))
    issues.push("충돌 상태가 달라졌습니다. 행 선택을 초기화해 주세요.");
  if (pending) issues.push("충돌 " + pending + "건을 대조한 뒤 기존 거래 제외 또는 별개 거래를 선택해 주세요.");
  if (needsOwner) issues.push("출금 또는 잔액이 포함되어 있습니다. 대표 검수를 요청해 주세요.");
  if (owner && parsed.chain === "mismatch" && !input.acceptChain)
    issues.push("잔액 연쇄가 맞지 않습니다. 대표가 원본과 대조해 주세요.");
  const preview: BankPreview = {
    insertCount: inserts.filter((r) => owner || r.direction === "in").length,
    skippedCount: owner
      ? skipped
      : rows.filter((r) => r.status === "conflict" && input.decisions[r.sourceRow] === "skip").length,
    headers: parsed.headers,
    headerRow: parsed.headerRow,
    mapping: parsed.mapping,
    discarded: parsed.discarded,
    sensitiveDiscarded: parsed.sensitiveDiscarded,
    issues,
    rows,
    chain: owner ? parsed.chain : "unknown",
    period,
    incoming,
    addedIn,
    needsOwner,
    ...(owner && { outgoing, addedOut }),
    existingId,
  };
  return {
    preview,
    inserts,
    duplicates,
    skipped,
    addedIn,
    addedOut,
    state: digest(JSON.stringify([existingId ?? null, state])),
  };
}
export type Plan = ReturnType<typeof planBank>;

export const requiresOwner = (parsed: Parsed) =>
  parsed.sensitiveDiscarded.length > 0 ||
  parsed.rows.some((row) => row.direction === "out" || row.balanceAfter !== null);
function ownerOnly(actor: BankActor) {
  if (actor.role !== "owner") throw new ErpStoreError(403, "대표만 검수할 수 있습니다.");
}

export class BankImports {
  constructor(
    private readonly run: RunBank,
    private readonly secret = () => process.env.SESSION_SECRET,
    private readonly now = Date.now,
    private readonly afterImport?: (id:string)=>Promise<{warning?:string}>
  ) {}
  private mac(parts: unknown[]) {
    const key = this.secret();
    if (!key) throw new ErpStoreError(503, "미리보기 인증 설정을 확인해 주세요.");
    return createHmac("sha256", key)
      .update(JSON.stringify(["erp-bank-preview-v2", ...parts]))
      .digest("hex");
  }
  private fingerprint(input: BankInput, parsed: Parsed) {
    return digest(
      JSON.stringify([
        parserVersion,
        input.kind,
        input.alias,
        parsed.hash,
        parsed.headerRow,
        parsed.mapping,
        parsed.discarded,
        Object.entries(input.decisions).sort(),
        input.acceptChain,
      ])
    );
  }
  private token(actor: BankActor, session: string, purpose: string, key: string, fingerprint: string, state: string) {
    const issued = this.now();
    const sig = this.mac([session, actor.id, actor.role, purpose, key, fingerprint, issued, state]);
    return { value: [issued, state, sig].join("."), expiresAt: new Date(issued + 600000).toISOString() };
  }
  private verify(actor: BankActor, session: string, purpose: string, key: string, fingerprint: string, token: string) {
    const parts = /^(\d{13})\.([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(token);
    if (!parts) throw conflict("유효한 미리보기를 다시 확인해 주세요.");
    const issued = Number(parts[1]),
      state = parts[2];
    const sig = this.mac([session, actor.id, actor.role, purpose, key, fingerprint, issued, state]);
    if (!timingSafeEqual(Buffer.from(parts[3], "hex"), Buffer.from(sig, "hex")))
      throw conflict("유효한 미리보기를 다시 확인해 주세요.");
    return { issued, state };
  }
  private fresh(issued: number) {
    if (this.now() - issued >= 600000) throw conflict("미리보기 시간이 만료되었습니다.");
  }
  private async plan(ctx: BankContext, actor: BankActor, input: Source, parsed: Parsed) {
    const batch = await ctx.batch(input.alias, parsed.hash);
    if (batch && actor.role !== "owner" && batch.submittedBy !== actor.id) throw conflict("이미 등록된 자료입니다.");
    const days = Array.from(new Set(parsed.rows.map((r) => r.tradedOn)));
    const existing = batch || !days.length ? [] : await ctx.candidates(input.alias, days);
    return planBank(input, parsed, existing, actor.role, batch?.id);
  }
  private async ensureNotQueued(ctx: BankContext, alias: BankInput["alias"], hash: string) {
    if (await ctx.pending(alias, hash))
      throw conflict("이미 대표 검수 대기 중인 자료입니다. 가져오기 기록에서 확인해 주세요.");
  }
  async preview(actor: BankActor, raw: unknown, session: string) {
    const input = bankInput.parse(raw),
      parsed = await parseBankFile(input);
    return this.run(actor, input.alias, input.requestKey, false, async (ctx) => {
      await this.ensureNotQueued(ctx, input.alias, parsed.hash);
      const { preview, state } = await this.plan(ctx, actor, input, parsed);
      if (!parsed.issues.length && ((preview.needsOwner && !preview.existingId) || !preview.issues.length)) {
        const handoff = preview.needsOwner;
        const token = this.token(
          actor,
          session,
          handoff ? "submit" : "direct",
          input.requestKey,
          this.fingerprint(input, parsed),
          state
        );
        if (handoff) preview.reviewToken = token.value;
        else preview.token = token.value;
        preview.expiresAt = token.expiresAt;
      }
      return preview;
    });
  }
  async confirm(actor: BankActor, raw: unknown, session: string, token: string): Promise<ImportResult> {
    const input = bankInput.parse(raw),
      parsed = await parseBankFile(input),
      finger = this.fingerprint(input, parsed);
    const proof = this.verify(actor, session, "direct", input.requestKey, finger, token);
    const saved=await this.run(actor, input.alias, input.requestKey, true, async (ctx) => {
      const prior = await ctx.previous(input.requestKey);
      if (prior) {
        if (prior.staffId !== actor.id || prior.inputDigest !== finger)
          throw conflict("이미 다른 내용으로 처리된 요청입니다.");
        return { id: prior.resultIds[0] };
      }
      this.fresh(proof.issued);
      if (await ctx.review(input.requestKey)) throw conflict();
      await this.ensureNotQueued(ctx, input.alias, parsed.hash);
      const plan = await this.plan(ctx, actor, input, parsed);
      if (plan.preview.issues.length || plan.state !== proof.state) throw conflict();
      const id =
        plan.preview.existingId ??
        (await ctx.insert(input, parsed, plan, {
          staffId: actor.id,
          at: new Date(proof.issued).toISOString(),
          version: parserVersion,
        }));
      await ctx.receipt(input.requestKey, finger, id);
      return { id };
    });
    return {...saved,...await this.afterImport?.(saved.id)};
  }
  async submitReview(actor: BankActor, raw: unknown, session: string, token: string) {
    const input = bankInput.parse(raw),
      parsed = await parseBankFile(input),
      finger = this.fingerprint(input, parsed);
    const proof = this.verify(actor, session, "submit", input.requestKey, finger, token);
    return this.run(actor, input.alias, input.requestKey, true, async (ctx) => {
      const previous = await ctx.review(input.requestKey);
      if (previous) {
        if (previous.submittedBy !== actor.id || previous.inputDigest !== finger) throw conflict();
        return { id: previous.id, status: previous.status };
      }
      this.fresh(proof.issued);
      if (await ctx.previous(input.requestKey)) throw conflict();
      await this.ensureNotQueued(ctx, input.alias, parsed.hash);
      const plan = await this.plan(ctx, actor, input, parsed);
      if (parsed.issues.length || !plan.preview.needsOwner || plan.preview.existingId || plan.state !== proof.state)
        throw conflict();
      const { hash, rows, headers, headerRow, mapping, discarded, sensitiveDiscarded, chain } = parsed;
      await ctx.enqueue({
        id: input.requestKey,
        accountAlias: input.alias,
        sourceKind: input.kind,
        sourceSha256: hash,
        inputDigest: finger,
        parserVersion,
        submittedBy: actor.id,
        submittedAt: new Date(this.now()).toISOString(),
        snapshot: { hash, rows, headers, headerRow, mapping, discarded, sensitiveDiscarded, chain },
      });
      return { id: input.requestKey, status: "pending" as const };
    });
  }
  private async getReview(ctx: BankContext, id: string) {
    const review = await ctx.review(id);
    if (!review) throw new ErpStoreError(404, "검수 요청을 찾을 수 없습니다.");
    return review;
  }
  private async reviewPlan(ctx: BankContext, actor: BankActor, review: Review, choices: BankReviewChoices) {
    if (!review.snapshot || review.status !== "pending") throw conflict("이미 처리된 검수 요청입니다.");
    const parsed: Parsed = { ...review.snapshot, issues: [] };
    const source: Source = { alias: review.accountAlias, kind: review.sourceKind, ...choices };
    return { parsed, source, plan: await this.plan(ctx, actor, source, parsed) };
  }
  private choiceDigest(review: Review, choices: BankReviewChoices) {
    return digest(JSON.stringify([review.inputDigest, Object.entries(choices.decisions).sort(), choices.acceptChain]));
  }
  async reviewPreview(actor: BankActor, id: string, raw: unknown, session: string) {
    ownerOnly(actor);
    const choices = bankReviewChoices.parse(raw);
    return this.run(actor, null, id, false, async (ctx) => {
      const review = await this.getReview(ctx, id);
      const { plan } = await this.reviewPlan(ctx, actor, review, choices);
      if (!plan.preview.issues.length) {
        const t = this.token(actor, session, "approve", id, this.choiceDigest(review, choices), plan.state);
        plan.preview.token = t.value;
        plan.preview.expiresAt = t.expiresAt;
      }
      return plan.preview;
    });
  }
  async approveReview(actor: BankActor, id: string, raw: unknown, session: string, token: string) {
    ownerOnly(actor);
    const choices = bankReviewChoices.parse(raw);
    const saved=await this.run(actor, null, id, true, async (ctx) => {
      const review = await this.getReview(ctx, id),
        finger = this.choiceDigest(review, choices);
      const proof = this.verify(actor, session, "approve", id, finger, token);
      if (
        review.status === "approved" &&
        review.decidedBy === actor.id &&
        review.decisionDigest === finger &&
        review.importId
      )
        return { id: review.importId };
      this.fresh(proof.issued);
      const { source, parsed, plan } = await this.reviewPlan(ctx, actor, review, choices);
      if (plan.preview.issues.length || plan.state !== proof.state) throw conflict();
      const batchId =
        plan.preview.existingId ??
        (await ctx.insert(source, parsed, plan, {
          staffId: review.submittedBy,
          at: review.submittedAt,
          version: review.parserVersion,
        }));
      await ctx.finish(id, "approved", batchId, finger);
      return { id: batchId };
    });
    return {...saved,...await this.afterImport?.(saved.id)};
  }
  async rejectReview(actor: BankActor, id: string) {
    ownerOnly(actor);
    return this.run(actor, null, id, true, async (ctx) => {
      const review = await this.getReview(ctx, id);
      if (review.status === "rejected" && review.decidedBy === actor.id) return { id };
      if (review.status !== "pending") throw conflict("이미 처리된 검수 요청입니다.");
      await ctx.finish(id, "rejected", null, null);
      return { id };
    });
  }
}
