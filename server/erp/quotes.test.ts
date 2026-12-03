import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  defaultValidity,
  quoteAmounts,
  quoteCommand,
  type QuoteInput,
  quoteInput,
} from "../../shared/erp-quotes";
import {
  erpActivity,
  erpApprovals,
  erpClients,
  erpOpportunities,
  erpQuoteFiles,
  erpQuoteRevisions,
  erpQuotes,
  erpSites,
  erpStaff,
} from "../../shared/erp-schema";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { QuoteService } from "./quotes";
import { SigningService } from "./sign-service";
import { maxPdfBytes, quoteSeal, renderQuotePdf, sha256 } from "./quote-pdf";
import { verifyQuoteGlyphs, wrappedClientName } from "../../script/verify-quote-glyphs.mjs";
import { readTool } from "./tool-reads";
import { DrizzleErpStore } from "./store";
const validSeal = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const line = { name: "실내 식물 관리", unit: "월" as const, quantity: 2, unitSupply: 5050, discount: 95 };
function setup(clock = () => new Date("2026-12-03T00:00:00Z")) {
  const f = fixtureDatabase(),
    service = new QuoteService(f.db, clock),
    staff = randomUUID(),
    clientId = randomUUID(),
    siteId = randomUUID(),
    opportunityId = randomUUID();
  f.rows(erpStaff).push({ id: staff, name: "담당", role: "owner", active: true });
  f.rows(erpClients).push({
    id: clientId,
    name: "아주긴거래처상호의한글줄바꿈과문서보관을확인하는기관",
    legalName: null,
  });
  f.rows(erpSites).push({ id: siteId, clientId, name: "본관" });
  f.rows(erpOpportunities).push({ id: opportunityId, clientId, siteId, title: "정원 상담", version: 1 });
  const input = quoteInput.parse({
    opportunityId,
    clientId,
    siteId,
    title: "똠방각하 뷁 햏",
    industry: "정기 식물관리",
    taxType: "TAXABLE",
    lines: [line, line],
    serviceKind: "monthly",
    writtenOn: "2026-12-03",
    recipient: "customer@example.invalid",
    serviceTerms: { description: "방문 관리와 토양 확인" },
  });
  return { ...f, service, staff, input };
}
const first = { revision: 1, expectedVersion: 1 };
test("수량·공급 단가·줄 할인·세액은 1B와 일치하고 면세와 상한·날짜 경계를 검사한다", () => {
  const { input } = setup();
  assert.deepEqual(quoteAmounts(input.lines, "TAXABLE"), {
    lines: input.lines.map((l) => ({ ...l, supplyAmount: 10005 })),
    supply: 20010,
    tax: 2002,
    total: 22012,
  });
  assert.equal(quoteAmounts(input.lines, "TAX_FREE").tax, null);
  assert.equal(defaultValidity("2028-02-25"), "2028-03-26");
  for (
    const lines of [
      [],
      Array(17).fill(line),
      [{ ...line, quantity: 0 }],
      [{ ...line, quantity: 1.5 }],
      [{ ...line, discount: 10100 }],
      [{ ...line, quantity: 2, unitSupply: Number.MAX_SAFE_INTEGER }],
      [{ ...line, quantity: 1, discount: 0, unitSupply: Number.MAX_SAFE_INTEGER }],
    ]
  ) {
    assert.equal(quoteInput.safeParse({ ...input, lines }).success, false);
  }
  assert.ok(quoteInput.safeParse({ ...input, lines: Array(16).fill(line) }).success);
  assert.ok(!quoteInput.safeParse({ ...input, validUntil: "2026-12-02" }).success);
  assert.equal(quoteInput.parse({ ...input, title: "  정\u200b원  " }).title, "정원");
});
test("동시 번호와 재시도는 유일하고 다른 거래처·현장·기회의 판은 저장되지 않는다", async () => {
  const s = setup(), key = randomUUID();
  const [a, b, c] = await Promise.all(
    [key, key, randomUUID()].map((k) => s.service.create(s.staff, s.input, k)),
  );
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, c.id);
  assert.deepEqual(s.rows(erpQuotes).map((r) => r.quoteNo), ["Q-2026-000001", "Q-2026-000002"]);
  await assert.rejects(s.service.create(s.staff, { ...s.input, title: "다름" }, key), { status: 409 });
  const other = randomUUID(), site = randomUUID();
  s.rows(erpClients).push({ id: other, name: "다른 업체" });
  s.rows(erpSites).push({ id: site, clientId: other, name: "별관" });
  for (const data of [{ ...s.input, clientId: other }, { ...s.input, siteId: site }]) {
    await assert.rejects(s.service.update(a.id, s.staff, first, data), { status: 409 });
  }
  await assert.rejects(s.service.create(randomUUID(), s.input, randomUUID()), { status: 403 });
  assert.equal((await s.service.detail(a.id)).rev.validUntil, "2027-01-02");
});
test("미리보기·다운로드와 고정 원본은 같은 바이트이며 새 판만 수정되고 이력과 활동은 보존된다", async () => {
  const s = setup(), { id } = await s.service.create(s.staff, s.input, randomUUID());
  const pdf = await s.service.document(id, 1, 1, s.staff), again = await s.service.document(id, 1, 1, s.staff);
  assert.deepEqual(pdf.pdf, again.pdf);
  assert.equal(pdf.hash, sha256(pdf.pdf));
  assert.equal(pdf.signatureBox.origin, "bottom-left");
  await assert.rejects(s.service.freeze(id, s.staff, first, "0".repeat(64)), { status: 409 });
  await Promise.all([1, 2].map(() => s.service.freeze(id, s.staff, first, pdf.hash)));
  assert.equal(s.rows(erpQuoteFiles).length, 1);
  assert.equal(s.rows(erpQuoteRevisions).filter((r) => r.frozenAt).length, 1);
  await assert.rejects(s.service.update(id, s.staff, first, s.input), { status: 409 });
  s.rows(erpOpportunities)[0].clientId = randomUUID();
  await assert.rejects(s.service.fork(id, s.staff, first), { status: 409 });
  s.rows(erpOpportunities)[0].clientId = s.input.clientId;
  const race = await Promise.allSettled([1, 2].map(() => s.service.fork(id, s.staff, first)));
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(race.find((r) => r.status === "rejected")?.reason.status, 409);
  await s.service.update(id, s.staff, { revision: 2, expectedVersion: 1 }, { ...s.input, title: "새 조건" });
  await assert.rejects(s.service.update(id, s.staff, { revision: 2, expectedVersion: 1 }, s.input), {
    status: 409,
  });
  assert.deepEqual((await s.service.document(id, 1, 1, s.staff)).pdf, pdf.pdf);
  assert.equal((await s.service.detail(id)).revisions.length, 2);
  const latest = { revision: 2, expectedVersion: 2 };
  await s.service.archive(id, s.staff, latest, true);
  assert.deepEqual(await s.service.list(), []);
  assert.equal((await s.service.list({ archived: "true" }))[0].title, "새 조건");
  assert.deepEqual((await s.service.document(id, 1, 1, s.staff)).pdf, pdf.pdf);
  await s.service.archive(id, s.staff, latest, false);
  assert.equal((await s.service.list({ q: "조건" }))[0].id, id);
  assert.ok(s.rows(erpActivity).some((a) => a.entity === "quote" && a.note?.includes(pdf.hash)));
  const migration = readFileSync(new URL("../../docs/erp/PHASE2A-02.sql", import.meta.url), "utf8");
  assert.match(
    migration,
    /BEFORE UPDATE OR DELETE ON public.erp_quote_revisions[\s\S]*OLD.frozen_at IS NOT NULL/,
  );
  assert.match(migration, /BEFORE UPDATE OR DELETE ON public.erp_quote_files/);
  assert.match(migration, /GENERATED ALWAYS AS \(sha256\(pdf\)\) STORED/);
});
test("한글 글꼴과 드문 글자를 임베드하고 다쪽 표 머리글·쪽 번호·서명 위치를 실제 PDF에서 확인한다", async (t) => {
  const s = setup(),
    { id } = await s.service.create(s.staff, s.input, randomUUID()),
    rev = (await s.service.detail(id)).rev;
  const longName = "장기계약을위한기업고객실내정원및옥외조경유지관리서비스 ".repeat(4);
  const terms = {
    ...rev.terms,
    clientName: wrappedClientName,
    siteName: null,
    lines: Array.from({ length: 16 }, (_, i) => ({ ...rev.terms.lines[0], name: (i + 1) + " " + longName })),
  };
  const { pdf, signatureBox } = await renderQuotePdf("Q-2026-000123", 2, terms);
  const dir = mkdtempSync(join(tmpdir(), "quote-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "quote.pdf");
  writeFileSync(path, pdf);
  const pages = Number(execFileSync("pdfinfo", [path], { encoding: "utf8" }).match(/Pages:\s+(\d+)/)?.[1]);
  const text = execFileSync("pdftotext", ["-layout", path, "-"], { encoding: "utf8" });
  assert.ok(pages >= 2);
  assert.match(text, /똠방각하 뷁 햏/);
  assert.ok(text.match(/공급가액/g)!.length >= 2);
  for (let i = 1; i <= pages; i++) assert.ok(text.includes(i + " / " + pages));
  assert.equal(signatureBox.page, pages - 1);
  assert.ok(signatureBox.y > 40 && signatureBox.height > 0);
  assert.match(execFileSync("pdffonts", [path], { encoding: "utf8" }), /Pretendard.*yes\s+yes/);
  verifyQuoteGlyphs(path, dir);
  const { PDFDocument } = await import("pdf-lib");
  const signed = await PDFDocument.load(pdf);
  const proof = await renderQuotePdf("Q-2026-000123", 2, {
    ...rev.terms,
    title: "증명 쪽 분량 검사용",
    lines: [rev.terms.lines[0]],
    serviceTerms: {
      ...rev.terms.serviceTerms,
      description: [
        "서명자·소속",
        "요청 시각",
        "서명 시각",
        "IP·기기",
        "동의 문구",
        "원본 SHA-256 " + sha256(pdf),
      ].join("\n"),
    },
  });
  const proofDoc = await PDFDocument.load(proof.pdf);
  const [proofPage] = await signed.copyPages(proofDoc, [0]);
  signed.addPage(proofPage);
  assert.ok((await signed.save()).length < maxPdfBytes);
  assert.equal(quoteSeal(""), null);
  assert.throws(() => quoteSeal("bm90YXBuZw=="), { status: 503 });
  // 60줄은 표 렌더러 성능 표본이다. 사용자 견적 입력 상한은 16줄이다.
  const start = performance.now();
  const bench = await renderQuotePdf("Q-2026-000124", 1, {
    ...rev.terms,
    lines: Array(60).fill(rev.terms.lines[0]),
  });
  const elapsed = performance.now() - start;
  t.diagnostic("60줄 직접 그리기 " + Math.round(elapsed) + " ms");
  assert.ok(elapsed < 1000, "60줄 품목표를 1초 안에 생성");
  assert.ok(bench.pdf.length < maxPdfBytes);
});
test("견적 조회는 20건과 커서·가림을 적용하고 저장할 때 확인한 기회 버전을 다시 검사한다", async () => {
  const s = setup();
  for (let i = 0; i < 21; i++) {
    await s.service.create(s.staff, { ...s.input, title: "메일 담당@example.invalid" }, randomUUID());
  }
  const store = new DrizzleErpStore(s.db),
    auth = {
      staffId: s.staff,
      connectionId: randomUUID(),
      clientId: "fixture",
      role: "owner" as const,
      scopes: ["erp:read"],
      expiresAt: 2e9,
    };
  await assert.rejects(readTool(store, auth, "find_quotes", {}, "fixture"), { reason: "denied" });
  auth.scopes.push("erp:quotes:read");
  const page = (await readTool(store, auth, "find_quotes", {}, "fixture")).structuredContent;
  assert.equal((page.items as unknown[]).length, 20);
  assert.equal(page.hasMore, true);
  assert.doesNotMatch(JSON.stringify(page), /@example|customer@|@gmail/);
  const end =
    (await readTool(store, auth, "find_quotes", { cursor: page.nextCursor }, "fixture")).structuredContent;
  assert.equal((end.items as unknown[]).length, 1);
  assert.equal(end.hasMore, false);
  const cmd = quoteCommand.parse({
    title: "방문 견적",
    lines: [line],
    industry: s.input.industry,
    taxType: "TAX_FREE",
    serviceKind: "once",
    opportunityId: s.input.opportunityId,
    requestKey: randomUUID(),
  });
  const before = await s.service.commandPreview(cmd);
  s.rows(erpOpportunities)[0].version++;
  await assert.rejects(s.service.confirmCommand(s.staff, cmd, before.fingerprint), { status: 409 });
  const fresh = await s.service.commandPreview(cmd);
  await s.service.confirmCommand(s.staff, cmd, fresh.fingerprint);
  assert.equal(s.rows(erpQuoteFiles).length, 0);
});

test("선택한 직인 PNG만 PDF에 포함되고 한도 밖 직인은 읽지 않는다", async () => {
  const s = setup(),
    { id } = await s.service.create(s.staff, s.input, randomUUID()),
    t = (await s.service.detail(id)).rev.terms;
  const seal = quoteSeal(validSeal)!;
  const stamped = await renderQuotePdf(
    "Q-2026-000001",
    1,
    { ...t, useSeal: true, sealVersion: sha256(seal) },
    seal,
  );
  const plain = await renderQuotePdf("Q-2026-000001", 1, t);
  assert.notEqual(stamped.hash, plain.hash);
  assert.match(stamped.pdf.toString("latin1"), /\/Subtype \/Image/);
  assert.doesNotMatch(plain.pdf.toString("latin1"), /\/Subtype \/Image/);
  assert.throws(() => quoteSeal("A".repeat(350001)), { status: 503 });
});

test("직인은 대표만 선택·고정·열람하며 직원이 만든 새 판에는 이전 직인이 복제되지 않는다", async (t) => {
  const saved = process.env.ERP_QUOTE_SEAL_PNG_BASE64;
  t.after(() => {
    if (saved === undefined) delete process.env.ERP_QUOTE_SEAL_PNG_BASE64;
    else process.env.ERP_QUOTE_SEAL_PNG_BASE64 = saved;
  });
  process.env.ERP_QUOTE_SEAL_PNG_BASE64 = validSeal;
  const s = setup(), member = randomUUID(), stamped = { ...s.input, useSeal: true };
  s.rows(erpStaff).push({ id: member, name: "직원", role: "member", active: true });
  await assert.rejects(s.service.create(member, stamped, randomUUID()), { status: 403 });
  const { id } = await s.service.create(member, s.input, randomUUID());
  assert.ok((await s.service.document(id, 1, 1, member)).pdf.length);
  await assert.rejects(s.service.update(id, member, first, stamped), { status: 403 });
  await s.service.update(id, s.staff, first, stamped);
  const e = { revision: 1, expectedVersion: 2 };
  const pdf = await s.service.document(id, 1, 2, s.staff);
  for (const frozen of [false, true]) {
    if (frozen) await s.service.freeze(id, s.staff, e, pdf.hash);
    await assert.rejects(s.service.document(id, 1, 2, member), { status: 403 });
    await assert.rejects(s.service.freeze(id, member, e, pdf.hash), { status: 403 });
  }
  const signing = new SigningService(s.db, () => new Date("2026-12-03T00:00:00Z"));
  await s.service.fork(id, member, e);
  const revised = { ...s.input, serviceKind: "once" as const, useSeal: true };
  await s.service.update(id, s.staff, { revision: 2, expectedVersion: 1 }, revised);
  const ver = { revision: 2, expectedVersion: 2 };
  const original = await s.service.document(id, 2, 2, s.staff);
  await s.service.freeze(id, s.staff, ver, original.hash);
  const { id: approval } = await signing.request(id, member, { ...ver, mode: "manual", requestKey: randomUUID() });
  await assert.rejects(s.service.document(id, 2, 2, member), { status: 403 });
  await signing.decision(approval, s.staff, "approve", { expectedVersion: 2 });
  assert.deepEqual((await s.service.document(id, 2, 2, member)).pdf, original.pdf);
  s.rows(erpApprovals)[0].snapshot.hash = "0".repeat(64);
  await assert.rejects(s.service.document(id, 2, 2, member), { status: 409 });
  await s.service.fork(id, member, ver);
  const rev = (await s.service.detail(id)).rev;
  assert.equal(rev.terms.useSeal, false);
  assert.equal(rev.terms.sealVersion, null);
  assert.doesNotMatch((await s.service.document(id, 3, 1, member)).pdf.toString("latin1"), /\/Subtype \/Image/);
});

test("유효일 당일은 고정할 수 있고 서울 자정 이후 만료된 초안은 거절하며 새 판은 오늘부터 30일이다", async () => {
  let time = new Date("2026-12-03T14:59:59Z");
  const s = setup(() => time), terms = { ...s.input, validUntil: "2026-12-03" };
  const a = await s.service.create(s.staff, terms, randomUUID()), b = await s.service.create(s.staff, terms, randomUUID());
  const pdf = await s.service.document(a.id, 1, 1, s.staff);
  await s.service.freeze(a.id, s.staff, first, pdf.hash);
  time = new Date("2026-12-03T15:00:00Z");
  const old = await s.service.document(b.id, 1, 1, s.staff);
  await assert.rejects(s.service.freeze(b.id, s.staff, first, old.hash), { status: 409, message: /유효일/ });
  assert.equal((await s.service.detail(b.id)).rev.frozenAt, null);
  await s.service.freeze(a.id, s.staff, first, pdf.hash);
  await s.service.fork(a.id, s.staff, first);
  const { rev } = await s.service.detail(a.id);
  assert.deepEqual([rev.terms.writtenOn, rev.terms.validUntil, rev.validUntil], ["2026-12-04", "2027-01-03", "2027-01-03"]);
  assert.equal((await s.service.document(a.id, 1, 1, s.staff)).hash, pdf.hash);
});

test("번호는 생성 시점의 서울 연도를 쓰고 작성일은 오늘 앞뒤 한 해로 제한한다", async () => {
  const s = setup(() => new Date("2026-12-31T15:00:00Z")); // 서울 2027-01-01
  for (const writtenOn of ["2026-01-01", "2028-01-01"]) {
    const { id } = await s.service.create(s.staff, { ...s.input, writtenOn }, randomUUID());
    assert.match((await s.service.detail(id)).quoteNo, /^Q-2027-/);
    await assert.rejects(s.service.update(id, s.staff, first, { ...s.input, writtenOn: "2028-01-02" }), { status: 400 });
  }
  for (const writtenOn of ["2025-12-31", "2028-01-02", "2999-01-01"]) {
    await assert.rejects(s.service.create(s.staff, { ...s.input, writtenOn }, randomUUID()), { status: 400 });
  }
  const leap = setup(() => new Date("2028-02-29T00:00:00Z"));
  for (const writtenOn of ["2027-02-28", "2029-02-28"]) {
    await leap.service.create(leap.staff, { ...leap.input, writtenOn }, randomUUID());
  }
  await assert.rejects(leap.service.create(leap.staff, { ...leap.input, writtenOn: "2029-03-01" }, randomUUID()), { status: 400 });
});

test("월정액과 단건의 기준을 MCP·슬랙 조회와 CSV에 같은 금액과 함께 남긴다", async () => {
  const s = setup();
  for (const serviceKind of ["monthly", "once"] as const) {
    await s.service.create(s.staff, { ...s.input, serviceKind }, randomUUID());
  }
  const expected = [["monthly", "월 합계", 22012], ["once", "총액", 22012]];
  const auth = { staffId: s.staff, connectionId: randomUUID(), clientId: "test", role: "owner" as const, scopes: ["erp:read", "erp:quotes:read"], expiresAt: 2e9 };
  const mcp = (await readTool(new DrizzleErpStore(s.db), auth, "find_quotes", {}, "fixture")).structuredContent;
  const { createToolExecutor } = await import("../slack/erp-tools");
  const bot = createToolExecutor("U12345678", async () => Response.json(await s.service.toolRows(undefined, 0, 20)), { baseUrl: "https://erp.invalid", token: "fixture" });
  const slack = JSON.parse(String((await bot({ id: "read", name: "find_quotes", input: {} })).content));
  for (const response of [mcp, slack]) {
    assert.deepEqual(response.items.map((v: any) => [v.serviceKind, v.totalLabel, v.total]).sort(), expected);
  }
  let csv = "";
  await s.service.export({}, s.staff, str => { csv += str; });
  assert.match(csv, /정기관리.*월 합계.*22012/);
  assert.match(csv, /단건.*총액.*22012/);
});

test("직인 픽셀 형식·실제 디코딩 실패는 503이며 무직인 PDF 생성은 계속된다", async () => {
  const { crc32 } = await import("node:zlib");
  const original = Buffer.from(validSeal, "base64");
  for (const [offset, value] of [[24, 16], [25, 1], [25, 5], [41, 0]]) {
    const b = Buffer.from(original);
    b[offset] = value;
    if (offset < 33) b.writeUInt32BE(crc32(b.subarray(12, 29)), 29);
    else b.writeUInt32BE(crc32(b.subarray(37, 52)), 52);
    assert.throws(() => quoteSeal(b.toString("base64")), { status: 503, message: /줄바꿈 없이/ });
  }
  assert.throws(() => quoteSeal(validSeal + "\n"), { status: 503 });
  assert.strictEqual(quoteSeal(validSeal), quoteSeal(validSeal));
  const s = setup(), { id } = await s.service.create(s.staff, s.input, randomUUID());
  const terms = (await s.service.detail(id)).rev.terms;
  await assert.rejects(renderQuotePdf("시험", 1, { ...terms, useSeal: true }, Buffer.from("PNG")), { status: 503 });
  assert.ok((await renderQuotePdf("시험", 1, terms)).pdf.length);
});

test("원본 저장 실패는 판 고정도 되돌리며 SQL은 식별자·고정 판·원본을 보호한다", async () => {
  const s = setup(), { id } = await s.service.create(s.staff, s.input, randomUUID());
  const pdf = await s.service.document(id, 1, 1, s.staff);
  s.failCommitWhen(() => true);
  await assert.rejects(s.service.freeze(id, s.staff, first, pdf.hash), /모의 커밋 실패/);
  assert.equal((await s.service.detail(id)).rev.frozenAt, null);
  assert.equal(s.rows(erpQuoteFiles).length, 0);
  await s.service.freeze(id, s.staff, first, pdf.hash);
  const sql = readFileSync(new URL("../../docs/erp/PHASE2A-02.sql", import.meta.url), "utf8");
  for (const table of ["erp_quotes", "erp_quote_revisions", "erp_quote_files"]) {
    assert.ok(sql.includes("BEFORE TRUNCATE ON public." + table + "\n FOR EACH STATEMENT EXECUTE FUNCTION public.erp_quote_immutable()"));
  }
  assert.match(sql, /BEFORE UPDATE ON public.erp_quotes\s+FOR EACH ROW WHEN \(OLD.quote_no IS DISTINCT FROM NEW.quote_no OR OLD.opportunity_id IS DISTINCT FROM NEW.opportunity_id\)/);
  assert.match(sql, /BEFORE INSERT ON public.erp_quote_files\s+FOR EACH ROW EXECUTE FUNCTION public.erp_quote_file_requires_frozen\(\)/);
  assert.match(sql, /FROM public.erp_quote_revisions WHERE id = NEW.revision_id AND frozen_at IS NOT NULL FOR SHARE;\s+IF NOT FOUND THEN RAISE/);
  assert.equal(sql.match(/RETURNS trigger LANGUAGE plpgsql SET search_path = ''/g)?.length, 2);
});

test("①에서 ②로 교체하는 네 CHECK의 이름·표·기존 허용 목록·검증 순서가 일치한다", () => {
  const sql = (n: string) => readFileSync(new URL("../../docs/erp/PHASE2A-" + n + ".sql", import.meta.url), "utf8");
  const before = sql("01"), after = sql("02");
  const drops = [...after.matchAll(/ALTER TABLE (public\.\w+) DROP CONSTRAINT (\w+_crm);/g)];
  assert.equal(drops.length, 4);
  for (const [drop, table, oldName] of drops) {
    const nextName = oldName.replace(/_crm$/, "_quotes");
    const check = (source: string, name: string) => {
      const m = source.match(new RegExp("ALTER TABLE " + table + " ADD CONSTRAINT " + name + "\\s+(CHECK[^;]+) NOT VALID;"));
      assert.ok(m, table + " " + name);
      return m[1].replace(/\s/g, "");
    };
    const prior = check(before, oldName), current = check(after, nextName);
    const added = table.endsWith("activity") ? ["find_quotes", "create_quote_draft"] :
      table.endsWith("receipts") ? ["create_quote_draft"] : ["erp:quotes:read"];
    let withoutNew = current;
    for (const value of added) {
      assert.ok(withoutNew.includes("'" + value + "'"));
      withoutNew = withoutNew.replace(new RegExp(",'" + value + "'|'" + value + "',"), "");
    }
    assert.equal(withoutNew, prior);
    const validate = after.indexOf("ALTER TABLE " + table + " VALIDATE CONSTRAINT " + nextName);
    assert.ok(validate > after.indexOf("ADD CONSTRAINT " + nextName) && validate < after.indexOf(drop));
  }
});
