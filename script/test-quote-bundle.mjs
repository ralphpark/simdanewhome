import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const dir = mkdtempSync(join(tmpdir(), "simda-quote-fn-"));
try {
  cpSync(".vercel/output/functions/api.func", dir, { recursive: true });
  const { renderQuotePdf } = await import(pathToFileURL(join(dir, "index.mjs")).href);
  const terms = {
    title: "똠방각하 뷁",
    writtenOn: "2026-12-03",
    validUntil: "2027-01-02",
    clientName: "심다",
    supplier: {
      organizationName: "심다",
      representativeName: "담당",
      identificationNumber: "시험",
      address: "서울",
      businessType: "서비스",
      businessItem: "정원",
      email: "",
    },
    serviceKind: "once",
    serviceTerms: {},
    lines: [{ name: "정원", quantity: 1, unit: "식", unitSupply: 100, discount: 0, supplyAmount: 100 }],
    supply: 100,
    tax: 10,
    total: 110,
  };
  const { pdf, signatureBox } = await renderQuotePdf("Q-2026-000001", 1, terms);
  assert.ok(pdf.length < 4194304);
  assert.equal(signatureBox.page, 0);
  assert.match(execFileSync("pdfinfo", ["-"], { input: pdf, encoding: "utf8" }), /^Pages:\s+1$/m);
  assert.match(execFileSync("pdftotext", ["-", "-"], { input: pdf, encoding: "utf8" }), /똠방각하 뷁/);
  console.log("복사한 api.func에서 한글 PDF 1쪽 생성·텍스트 추출 통과");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
