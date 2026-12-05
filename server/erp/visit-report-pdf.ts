import PDFDocument from "pdfkit";
import { defaultFont, maxPdfBytes, numberPages, quoteFonts, sha256 } from "./quote-pdf";
import { checks, type PublicReport, results } from "../../shared/erp-visit-report";
import { ErpStoreError } from "./error";
export async function renderReportPdf(report: PublicReport, rev: number, pictures: Buffer[]) {
  if (
    pictures.length !== report.photos.length || pictures.some((p, i) => sha256(p) !== report.photos[i].hash)
  ) throw new ErpStoreError(409, "포함 사진을 다시 확인해 주세요.");
  const doc = new PDFDocument({
    size: "A4",
    bufferPages: true,
    font: defaultFont(),
    margins: { left: 42, right: 42, top: 42, bottom: 62 },
    info: { Title: "현장 방문 보고서", Author: "심다", CreationDate: new Date(report.completedAt) },
  });
  const fonts = quoteFonts();
  doc.registerFont("body", fonts.regular).registerFont("bold", fonts.bold);
  const chunks: Buffer[] = [];
  let size = 0;
  const pdf = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (b: Buffer) => {
      size += b.length;
      if (size > maxPdfBytes) {
        doc.destroy(new ErpStoreError(413, "PDF가 4MiB를 넘습니다. 포함 사진을 다시 고르세요."));
      } else chunks.push(b);
    });
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
  });
  const width = doc.page.width - 84;
  function line(s: string, bold = false, size = 10) {
    doc.font(bold ? "bold" : "body").fontSize(size).fillColor(bold ? "#164c40" : "#242b29").text(s, {
      width,
      lineGap: 2,
    });
    doc.moveDown(.35);
  }
  function space(h: number) {
    if (doc.y + h > doc.page.height - 70) {
      doc.addPage();
      return true;
    }
    return false;
  }
  line("심다  /  현장 방문 보고서", true, 20);
  line(report.client + " · " + report.site, true, 15);
  line(report.actualOn + " · 담당 " + report.staff + " · " + rev + "판");
  line("완료 기록 " + new Date(report.completedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" }));
  line("고객용 조치", true);
  line(report.customerNote);
  space(55);
  line("대상별 점검", true, 14);
  for (const item of report.items) {
    if (space(65)) line("대상별 점검 (계속)", true, 14);
    line(item.name + (item.location ? " · " + item.location : "") + " · " + item.quantity, true);
    for (const key of Object.keys(checks) as (keyof typeof checks)[]) {
      const a = item.answers[key],
        value = checks[key] + " · " + results[a.result] + (a.reason ? " · " + a.reason : "");
      if (space(doc.font("body").fontSize(10).heightOfString(value, { width }) + 12)) {
        line("대상별 점검 (계속) · " + item.name, true);
      }
      line(value);
    }
  }
  for (let i = 0; i < pictures.length; i++) {
    const p = pictures[i];
    space(245);
    const m = report.photos[i];
    line(m.target + " · " + (m.stage === "before" ? "작업 전" : "작업 후"), true);
    const y = doc.y;
    doc.image(p, 42, y, { fit: [width, 180], align: "center" });
    doc.y = y + 186;
    if (m.caption) line(m.caption);
  }
  for (const reason of report.excludedReasons ?? []) line("사진 제외 사유 · " + reason);
  space(60);
  line("다음 관리 안내", true);
  line(report.nextAdvice || "별도 안내 없음");
  line("다음 방문 · " + (report.next ?? "미정"));
  numberPages(doc, "현장 방문 보고서 " + rev + "판", 42, width);
  doc.end();
  return pdf;
}
