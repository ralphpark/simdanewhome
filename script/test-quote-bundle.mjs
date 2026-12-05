import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PDFDocument, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { verifyQuoteGlyphs, wrappedClientName } from "./verify-quote-glyphs.mjs";

const dir = fs.mkdtempSync(join(tmpdir(), "simda-quote-fn-"));
const read = fs.readFileSync;
try {
  fs.cpSync(".vercel/output/functions/api.func", dir, { recursive: true });
  assert.deepEqual(Object.keys(await import(pathToFileURL(join(dir, "index.mjs")).href)), ["default"]);
  fs.copyFileSync(".vercel/quote-smoke.mjs", join(dir, "quote-smoke.mjs"));
  const fontReads = [];
  fs.readFileSync = function(path, ...args) {
    const file = path instanceof URL ? path.pathname : String(path);
    if (file.endsWith(".ttf")) fontReads.push(basename(file));
    return read.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  const { renderQuotePdf, completedPdf, renderReportPdf } = await import(pathToFileURL(join(dir, "quote-smoke.mjs")).href);
  const terms = {
    title: "똠방각하 뷁 햏",
    writtenOn: "2026-12-03",
    validUntil: "2027-01-02",
    clientName: wrappedClientName,
    supplier: {
      organizationName: "심다", representativeName: "담당", identificationNumber: "시험",
      address: "서울", businessType: "서비스", businessItem: "정원", email: "",
    },
    serviceKind: "once", serviceTerms: {},
    lines: [{ name: "정원", quantity: 1, unit: "식", unitSupply: 100, discount: 0, supplyAmount: 100 }],
    supply: 100, tax: 10, total: 110,
  };
  const { pdf, signatureBox } = await renderQuotePdf("Q-2026-000001", 1, terms);
  const report=await renderReportPdf({client:"심다",site:"실내 정원",actualOn:"2026-12-03",completedAt:"2026-12-03T03:00:00Z",staff:"박근수",next:null,items:[],customerNote:"잎 상태 양호",nextAdvice:"물주기",photos:[]},1,[]);
  assert.equal((await PDFDocument.load(report)).getPageCount(),1);
  assert.ok(report.length<4194304);
  console.log("번들 현장 방문 보고서 한글 PDF 1쪽 검사 통과");
  const second = await renderQuotePdf("Q-2026-000001", 1, terms);
  assert.deepEqual(second.pdf, pdf);
  assert.deepEqual(fontReads.sort(), ["Pretendard-Bold.ttf", "Pretendard-Regular.ttf"]);
  assert.ok(pdf.length < 4194304);
  assert.equal(signatureBox.page, 0);
  const doc = await PDFDocument.load(pdf);
  assert.equal(doc.getPageCount(), 1);
  const signed = await completedPdf(pdf, signatureBox, "이정원", null, ["계약-1 · 원본 SHA-256"]);
  assert.equal((await PDFDocument.load(signed)).getPageCount(), 2);
  assert.ok(signed.length < 4194304);
  for (const asset of ["sign.js", "sign.css"]) assert.ok(fs.statSync(join(".vercel/output/static/sign-assets", asset)).size > 0);
  const routes=JSON.parse(fs.readFileSync(".vercel/output/config.json","utf8")).routes;
  const firstRoute=path=>routes.find(r=>r.handle==="filesystem" || r.src && new RegExp(r.src).test(path));
  for (const path of ["/sign","/sign/","/sign/잘못된주소","/sign/one/two"]) assert.equal(firstRoute(path).dest,"/api");
  for (const name of ["sign.js","sign.css"]) assert.equal(firstRoute("/sign-assets/"+name).handle,"filesystem");
  for(const path of ["/survey","/survey/","/survey/invalid"])assert.equal(firstRoute(path).dest,"/api");
  for(const file of ["survey.js","survey.css"]){
    assert.equal(firstRoute("/survey-assets/"+file).handle,"filesystem");
    assert.ok(fs.statSync(join(".vercel/output/static/survey-assets",file)).size>0);
  }
  const pickerRoute=firstRoute("/erp-drive-picker.html");
  assert.equal(pickerRoute.headers["Content-Security-Policy"],"frame-ancestors 'self'");
  assert.equal(pickerRoute.headers["X-Frame-Options"],"SAMEORIGIN");
  assert.equal(pickerRoute.continue,true);
  assert.ok(fs.statSync(".vercel/output/static/erp-drive-picker.html").size>0);
  console.log("번들 서명 완료본 2쪽과 공개 페이지 자산 2개 검사 통과");
  const cmaps = doc.context.enumerateIndirectObjects().flatMap(([, obj]) =>
    obj instanceof PDFRawStream && obj.dict.toString().includes("/FlateDecode")
      ? [Buffer.from(decodePDFRawStream(obj).decode()).toString("latin1")] : []
  ).filter(s => s.includes("begincmap")).join("");
  for (const glyph of ["똠", "뷁", "햏"]) assert.ok(cmaps.includes("<" + glyph.charCodeAt(0).toString(16) + ">"));
  // Vercel에는 Poppler가 없을 수 있다. 로컬 회귀 시험은 항상 픽셀을 검사한다.
  if (["pdftotext", "pdftoppm"].every(bin => !spawnSync(bin, ["-v"]).error)) {
    const path = join(dir, "quote.pdf");
    fs.writeFileSync(path, pdf);
    verifyQuoteGlyphs(path, dir);
    console.log("번들 PDF 글자별 획과 상호 줄바꿈 검사 통과");
  }
  console.log("api.func 한글 PDF 1쪽, 드문 글자 3개, 글꼴 2개 각각 한 번 읽기 통과");
} finally {
  fs.readFileSync = read;
  syncBuiltinESMExports();
  fs.rmSync(dir, { recursive: true, force: true });
}
