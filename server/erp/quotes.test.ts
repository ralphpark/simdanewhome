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
import { maxPdfBytes, quoteSeal, renderQuotePdf, sha256 } from "./quote-pdf";
import { readTool } from "./tool-reads";
import { DrizzleErpStore } from "./store";
const line = { name: "실내 식물 관리", unit: "월" as const, quantity: 2, unitSupply: 5050, discount: 95 };
function setup() {
  const f = fixtureDatabase(),
    service = new QuoteService(f.db),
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
  const pdf = await s.service.document(id, 1, 1), again = await s.service.document(id, 1, 1);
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
  assert.deepEqual((await s.service.document(id, 1, 1)).pdf, pdf.pdf);
  assert.equal((await s.service.detail(id)).revisions.length, 2);
  const latest = { revision: 2, expectedVersion: 2 };
  await s.service.archive(id, s.staff, latest, true);
  assert.deepEqual(await s.service.list(), []);
  assert.equal((await s.service.list({ archived: "true" }))[0].title, "새 조건");
  assert.deepEqual((await s.service.document(id, 1, 1)).pdf, pdf.pdf);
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
  execFileSync("pdftoppm", [
    "-f",
    "1",
    "-l",
    "1",
    "-singlefile",
    "-scale-to",
    "650",
    "-gray",
    path,
    join(dir, "page"),
  ]);
  const image = readFileSync(join(dir, "page.pgm"));
  assert.ok(image.filter((v) => v < 115).length > 1000);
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
  const seal = quoteSeal(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/2n0AAAAASUVORK5CYII=",
  )!;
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
