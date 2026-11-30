import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createHmac, timingSafeEqual, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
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

import { slackBankPreview, type CaptureEvidence, type SlackBankSource } from "../../shared/erp-slack-bank";
export type BankActor = { id: string; role: "owner" | "member" };
export type SavedRow = BankRow & { id: string; baseKey: string; occurrence: number };
type Parsed = Awaited<ReturnType<typeof parseBankFile>> & {captureEvidence?:CaptureEvidence};
export type LedgerPoint=Pick<BankRow,"tradedOn"|"tradedTime"|"balanceAfter"|"direction"|"amount"> & {id:string};
export type CaptureLedger={prior:LedgerPoint[];within:LedgerPoint[]};
type ImportInput = BankInput & {source?:SlackBankSource};
type Source = Pick<BankInput, "alias" | "kind"> & BankReviewChoices & { source?: SlackBankSource };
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
  captureLedger(alias:string,first:BankRow,last:BankRow):Promise<CaptureLedger>;
  sheetPeriods(alias: string, from:string, to:string):Promise<{from:string;to:string}[]>;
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
function sameCaptureRow(ledger: LedgerPoint, row: BankRow) {
  return ledger.tradedOn === row.tradedOn && ledger.tradedTime === row.tradedTime &&
    ledger.direction === row.direction && ledger.amount === row.amount && ledger.balanceAfter === row.balanceAfter;
}

function verifiedCapture(parsed: Parsed, first: BankRow, last: BankRow, ledger: CaptureLedger) {
  const evidence = parsed.captureEvidence;
  if (parsed.chain !== "ok" || !evidence?.period || evidence.openingBalance == null ||
      evidence.period.from !== first.tradedOn || evidence.period.to !== last.tradedOn) return false;
  const [prior, second] = ledger.prior;
  if (!prior || prior.balanceAfter !== evidence.openingBalance) return false;
  if (second?.tradedOn === prior.tradedOn && (!prior.tradedTime || prior.tradedTime === second.tradedTime)) return false;

  // An intervening ledger entry absent from the capture can indicate a missing row or a misread date.
  const remaining = [...parsed.rows];
  for (const point of ledger.within) {
    const index = remaining.findIndex(row => sameCaptureRow(point, row));
    if (index < 0 || !point.tradedTime) return false;
    remaining.splice(index, 1);
  }
  return true;
}
export function planBank(
  input: Source,
  parsed: Parsed,
  existing: SavedRow[],
  role: BankActor["role"],
  existingId?: string,
  sheetPeriods: {from:string;to:string}[] = []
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
  let period = sorted.length ? [sorted[0], sorted[sorted.length - 1]] : [];
  const capture = input.source?.kind === "image";
  const needsOriginal = capture && parsed.chain !== "ok";
  const needsOwner = !owner && (requiresOwner(parsed) || needsOriginal);
  let sheetExcluded = 0, covered = 0;
  const conflictRows = new Set<number>();
  for (const row of parsed.rows) {
    if (capture && sheetPeriods.some(p => p.from <= row.tradedOn && row.tradedOn <= p.to)) {
      covered++;
      if (owner || row.direction === "in") sheetExcluded++;
      skipped++;
      state.push([row.sourceRow, "sheet"]);
      continue;
    }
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
  if (sheetExcluded) {
    const visibleDays=rows.map(r=>r.tradedOn).sort();
    if(visibleDays.length) period=[visibleDays[0],visibleDays[visibleDays.length-1]];
  }
  if(covered && covered===parsed.rows.length) issues.push("같은 기간 거래표가 이미 있어 캡처에서 가져올 행이 없습니다.");
  if (Object.keys(input.decisions).some((k) => !conflictRows.has(Number(k))))
    issues.push("충돌 상태가 달라졌습니다. 행 선택을 초기화해 주세요.");
  if (pending) issues.push("충돌 " + pending + "건을 대조한 뒤 기존 거래 제외 또는 별개 거래를 선택해 주세요.");
  if (needsOwner) issues.push("출금 또는 잔액이 포함되어 있습니다. 대표 검수를 요청해 주세요.");
  if (owner && (parsed.chain === "mismatch" || needsOriginal) && !input.acceptChain)
    issues.push(capture ? "캡처의 거래 기간·직전 원장 잔액·행별 잔액을 검증할 수 없습니다. 대표가 날짜와 금액을 원본과 대조해 주세요." : "잔액 연쇄가 맞지 않습니다. 대표가 원본과 대조해 주세요.");
  const preview: BankPreview = {
    insertCount: inserts.filter((r) => owner || r.direction === "in").length,
    skippedCount: owner
      ? skipped
      : rows.filter((r) => r.status === "conflict" && input.decisions[r.sourceRow] === "skip").length,
    ...(input.source && {slackFileId:input.source.fileId}),
    ...(capture && {capture:true,sheetExcluded}),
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
    covered,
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
  private fingerprint(input: ImportInput, parsed: Parsed) {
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
        ...(input.source ? [input.source, digest(JSON.stringify([parsed.chain, parsed.rows, parsed.captureEvidence]))] : []),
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
    const ordered = days.sort();
    const periods = input.source?.kind === "image" && ordered.length
      ? await ctx.sheetPeriods(input.alias,ordered[0],ordered[ordered.length-1]) : [];
    if (input.source?.kind !== "image" || !days.length) return planBank(input, parsed, existing, actor.role, batch?.id, periods);
    const sorted = [...parsed.rows].sort((a, b) => a.tradedOn.localeCompare(b.tradedOn) ||
      (a.tradedTime ?? "").localeCompare(b.tradedTime ?? ""));
    const first = sorted[0], last = sorted[sorted.length - 1];
    const ledger = await ctx.captureLedger(input.alias, first, last);
    const chain = verifiedCapture(parsed, first, last, ledger) ? "ok" : parsed.chain === "mismatch" ? "mismatch" : "unknown";
    const plan = planBank(input, { ...parsed, chain }, existing, actor.role, batch?.id, periods);
    return { ...plan, state: digest(JSON.stringify([plan.state, chain, ledger])) };
  }
  private async ensureNotQueued(ctx: BankContext, alias: BankInput["alias"], hash: string) {
    if (await ctx.pending(alias, hash))
      throw conflict("이미 대표 검수 대기 중인 자료입니다. 가져오기 기록에서 확인해 주세요.");
  }
  async preview(actor: BankActor, raw: unknown, session: string) {
    const input = bankInput.parse(raw);
    return this.previewParsed(actor,input,await parseBankFile(input),session);
  }
  private async previewParsed(actor: BankActor, input: ImportInput, parsed: Parsed, session: string) {
    return this.run(actor, input.alias, input.requestKey, false, async (ctx) => {
      await this.ensureNotQueued(ctx, input.alias, parsed.hash);
      const { preview, state, covered } = await this.plan(ctx, actor, input, parsed);
      const handoff = !preview.existingId && (preview.needsOwner || !!input.source && preview.issues.length > 0);
      if (!parsed.issues.length && covered < parsed.rows.length && (handoff || !preview.issues.length)) {
        const token = this.token(
          actor,
          session,
          handoff ? "submit" : "direct",
          input.requestKey,
          this.fingerprint(input, parsed),
          state,
        );
        if (handoff) preview.reviewToken = token.value;
        else preview.token = token.value;
        preview.expiresAt = token.expiresAt;
      }
      return preview;
    });
  }
  async confirm(actor: BankActor, raw: unknown, session: string, token: string): Promise<ImportResult> {
    const input = bankInput.parse(raw);
    return this.confirmParsed(actor,input,await parseBankFile(input),session,token);
  }
  private async confirmParsed(actor:BankActor,input:ImportInput,parsed:Parsed,session:string,token:string) {
    const finger = this.fingerprint(input, parsed);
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
    const input = bankInput.parse(raw);
    return this.submitParsed(actor,input,await parseBankFile(input),session,token);
  }
  private async submitParsed(actor:BankActor,input:ImportInput,parsed:Parsed,session:string,token:string) {
    const finger = this.fingerprint(input, parsed);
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
      if (parsed.issues.length || !(plan.preview.needsOwner || input.source && plan.preview.issues.length) || plan.preview.existingId || plan.state !== proof.state)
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
        snapshot: { ...(parsed.captureEvidence && {captureEvidence:parsed.captureEvidence}), ...(input.source && {source:input.source}), hash, rows, headers, headerRow, mapping, discarded, sensitiveDiscarded, chain },
      });
      return { id: input.requestKey, status: "pending" as const };
    });
  }
  // Only normalized, masked rows leave the parser. The bot holds an opaque, expiring ticket in memory.
  private ticketKey() {
    return Buffer.from(this.mac(["slack-bank-ticket-v1"]), "hex");
  }
  async slackPreview(actor: BankActor, raw: unknown, session: string) {
    const { source, requestKey, content, capture, expectedPeriod } = slackBankPreview.parse(raw);
    if (source.kind === "image" ? (!capture || content) : (!content || capture)) {
      throw conflict("자료 형식을 확인해 주세요.");
    }
    const csv = capture && [
      ["거래일", "시각", "입금액", "출금액", "잔액", "입금자명", "적요"],
      ...capture.rows.map(
        (r) => [
          r.date,
          r.time,
          r.direction === "in" ? r.amount : null,
          r.direction === "out" ? r.amount : null,
          r.balance,
          r.party,
          r.memo,
        ]
      ),
    ].map((row) => row.map((v) => '"' + String(v ?? "").replaceAll('"', '""') + '"').join(",")).join("\n");
    const input = {
      ...bankInput.parse({
        kind: source.kind === "image" ? "paste" : source.kind,
        alias: "주거래",
        encoded: !capture,
        content: csv || content,
        requestKey,
      }),
      source,
    };
    const parsed:Parsed = await parseBankFile(input);
    if (!capture && parsed.hash !== source.sha256) throw conflict("파일 지문이 다릅니다.");
    if (capture) {
      parsed.hash = source.sha256;
      parsed.captureEvidence={openingBalance:capture.openingBalance,period:expectedPeriod};
      const validOrder = (rs: typeof parsed.rows) =>
        rs.every((r, i) => {
          const previousRow=rs[i-1];
          if(previousRow && previousRow.tradedOn===r.tradedOn && previousRow.tradedTime && r.tradedTime && previousRow.tradedTime>r.tradedTime) return false;
          const prev = i ? previousRow.balanceAfter : capture.openingBalance;
          return prev !== null && r.balanceAfter !== null &&
            BigInt(prev) + BigInt(r.direction === "in" ? r.amount : -r.amount) === BigInt(r.balanceAfter) &&
            (!i || rs[i - 1].tradedOn <= r.tradedOn);
        });
      if (
        parsed.chain === "ok" && (capture.uncertain || parsed.rows.length !== capture.rows.length ||
          !(validOrder(parsed.rows) || validOrder([...parsed.rows].reverse())))
      ) parsed.chain = "unknown";
    }
    const p = await this.previewParsed(actor, input, parsed, session);
    const { token, reviewToken, rows } = p;
    const counts = { new: 0, duplicate: 0, conflict: 0 };
    rows.forEach((r) => counts[r.status]++);
    const result = {
      period: p.period,
      count: rows.length,
      counts,
      incoming: p.incoming,
      outgoing: p.outgoing,
      issues: p.issues,
      sheetExcluded: p.sheetExcluded ?? 0,
      review: !!reviewToken,
      capture: !!capture,
      rows: rows.map((r) => ({
        day: r.tradedOn,
        time: r.tradedTime,
        amount: r.amount,
        direction: r.direction,
        party: r.partyLabel,
        status: r.status,
        ...(actor.role === "owner" && { balance: r.balanceAfter }),
      })),
    };
    if (!(token || reviewToken)) return result;
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.ticketKey(), iv);
    const payload = JSON.stringify({
      parsed,
      input: { ...input, content: "" },
      token: token || reviewToken,
      review: !!reviewToken,
    });
    const encrypted = Buffer.concat([cipher.update(deflateRawSync(Buffer.from(payload))), cipher.final()]);
    return { ...result, ticket: Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url") };
  }
  async slackConfirm(actor: BankActor, ticket: string, session: string) {
    let payload: {
      parsed: Parsed;
      input: BankInput & { source: SlackBankSource };
      token: string;
      review: boolean;
    };
    try {
      const bytes = Buffer.from(ticket, "base64url"),
        cipher = createDecipheriv("aes-256-gcm", this.ticketKey(), bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(12, 28));
      payload = JSON.parse(
        inflateRawSync(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]), {
          maxOutputLength: 6 * 1024 * 1024,
        }).toString(),
      );
    } catch {
      throw conflict("유효한 미리보기를 다시 확인해 주세요.");
    }
    const { parsed, input, token, review } = payload;
    return review
      ? this.submitParsed(actor, input, parsed, session, token)
      : this.confirmParsed(actor, input, parsed, session, token);
  }
  private async getReview(ctx: BankContext, id: string) {
    const review = await ctx.review(id);
    if (!review) throw new ErpStoreError(404, "검수 요청을 찾을 수 없습니다.");
    return review;
  }
  private async reviewPlan(ctx: BankContext, actor: BankActor, review: Review, choices: BankReviewChoices) {
    if (!review.snapshot || review.status !== "pending") throw conflict("이미 처리된 검수 요청입니다.");
    const parsed: Parsed = { ...review.snapshot, issues: [] };
    const source: Source = { alias: review.accountAlias, kind: review.sourceKind, source:review.snapshot.source, ...choices };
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
