import PDFDocument from "pdfkit";
import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { consentText } from "../../shared/erp-sign";
import type { QuoteTerms, SignatureBox } from "../../shared/erp-quotes";
import { ErpStoreError } from "./error";
export const maxPdfBytes = 4 * 1024 * 1024;
export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
let fonts: { regular: Buffer; bold: Buffer } | undefined;
export function quoteFonts() {
  return fonts ??= {
    regular: readFileSync(new URL("./fonts/Pretendard-Regular.ttf", import.meta.url)),
    bold: readFileSync(new URL("./fonts/Pretendard-Bold.ttf", import.meta.url)),
  };
}
// PDFKit 0.21은 생성자에서도 글꼴 버퍼를 받는다. @types/pdfkit는 경로만 선언한다.
export const defaultFont = () => quoteFonts().regular as unknown as string;
const invalidSeal = () => new ErpStoreError(503, "직인은 8비트 PNG의 Base64를 줄바꿈 없이 한 줄로 등록해 주세요.");
let checkedSeal: { encoded: string; bytes: Buffer | null } | undefined;
export function quoteSeal(encoded = process.env.ERP_QUOTE_SEAL_PNG_BASE64) {
  if (!encoded) return null;
  if (encoded.length > 350000) throw invalidSeal();
  if (checkedSeal?.encoded === encoded) {
    if (!checkedSeal.bytes) throw invalidSeal();
    return checkedSeal.bytes;
  }
  checkedSeal = { encoded, bytes: null };
  let probe: PDFKit.PDFDocument | undefined;
  try {
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded || bytes.length > 256 * 1024 ||
      bytes.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
      bytes.subarray(-12).toString("hex") !== "0000000049454e44ae426082") throw invalidSeal();
    const w = bytes.readUInt32BE(16), h = bytes.readUInt32BE(20);
    if (!w || !h || w > 1024 || h > 1024 || bytes[24] !== 8 || ![0, 2, 3, 4, 6].includes(bytes[25]) ||
      bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) throw invalidSeal();
    for (let offset = 8; offset < bytes.length;) {
      const end = offset + 8 + bytes.readUInt32BE(offset);
      if (crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end) ||
        (offset > 8 && bytes.toString("ascii", offset + 4, offset + 8) === "IHDR")) throw invalidSeal();
      offset = end + 4;
    }
    probe = new PDFDocument({ font: defaultFont() });
    // PDFKit은 불투명 PNG의 압축 데이터를 그대로 넣으므로 픽셀도 확인한다.
    const opened = (probe as unknown as { openImage(b: Buffer): {
      image: { imgData: Uint8Array; decodePixelsSync(): Uint8Array; palette: number[] };
    } }).openImage(bytes);
    const channels = [1, 0, 3, 1, 2, 0, 4][bytes[25]];
    const raw = inflateSync(opened.image.imgData, { maxOutputLength: h * (w * channels + 7) });
    if ((bytes[28] === 0 && raw.length !== h * (w * channels + 1)) ||
      (bytes[25] === 3 && !opened.image.palette.length)) throw invalidSeal();
    opened.image.decodePixelsSync();
    probe.image(bytes, 0, 0);
    probe.end();
    checkedSeal.bytes = bytes;
    return bytes;
  } catch {
    throw invalidSeal();
  } finally {
    probe?.destroy();
  }
}
export async function renderQuotePdf(no: string, revision: number, t: QuoteTerms, seal: Buffer | null = null) {
  try {
    return await drawQuotePdf(no, revision, t, seal);
  } catch (error) {
    if (error instanceof ErpStoreError) throw error;
    throw new ErpStoreError(503, "견적 PDF를 만들 수 없습니다. 글꼴과 직인 설정을 확인해 주세요.");
  }
}
async function drawQuotePdf(no: string, revision: number, t: QuoteTerms, seal: Buffer | null) {
  const fonts = quoteFonts();
  const doc = new PDFDocument({
    size: "A4",
    margins: { left: 40, right: 40, top: 42, bottom: 55 },
    bufferPages: true,
    font: defaultFont(),
    info: {
      Title: no + " · " + t.title,
      Author: t.supplier.organizationName,
      CreationDate: new Date(t.writtenOn + "T00:00:00Z"),
    },
  });
  doc.registerFont("body", fonts.regular).registerFont("bold", fonts.bold);
  const chunks: Buffer[] = [],
    result = new Promise<Buffer>((ok, fail) => {
      let size = 0;
      doc.on("data", (b: Buffer) => {
        size += b.length;
        if (size > maxPdfBytes) {
          doc.destroy(new ErpStoreError(413, "PDF가 4 MiB를 넘습니다. 직인과 내용을 확인해 주세요."));
        } else chunks.push(b);
      });
      doc.on("end", () => ok(Buffer.concat(chunks)));
      doc.on("error", fail);
    });
  const left = 40,
    width = doc.page.width - 80,
    bottom = doc.page.height - 68,
    won = (n: number) => n.toLocaleString("ko-KR");
  let y = 42;
  function text(value: string, size = 10, bold = false) {
    doc.font(bold ? "bold" : "body").fontSize(size).fillColor(bold ? "#164c40" : "#242b29").text(
      value,
      left,
      y,
      { width, lineGap: 2 },
    );
    y = doc.y + 5;
  }
  function space(h: number) {
    if (y + h > bottom) {
      doc.addPage();
      y = 42;
      return true;
    }
    return false;
  }
  text("심다   /   견적서", 20, true);
  text(no + "   ·   " + revision + "판   |   작성 " + t.writtenOn + "   |   유효 " + t.validUntil);
  text(t.title, 17, true);
  text("받는 곳   " + t.clientName + (t.siteName ? "   /   " + t.siteName : ""));
  text("고객 수신 이메일   " + (t.recipient ?? "미등록"));
  const s = t.supplier;
  text(
    "공급자   " + s.organizationName + "   |   사업자등록번호 " + s.identificationNumber + "   |   대표 " +
      s.representativeName,
  );
  text(s.address + "   |   " + s.businessType + " · " + s.businessItem);
  text("담당 연락처   " + (s.email || "미등록"));
  y += 6;
  const widths = [147, 79, 89, 90, width - 405],
    headers = ["품목", "수량·단위", "공급 단가", "줄 할인", "공급가액"];
  function draw(cells: string[], header = false) {
    doc.font(header ? "bold" : "body").fontSize(9);
    const h = Math.max(25, ...cells.map((v, i) => doc.heightOfString(v, { width: widths[i] - 10 }) + 10));
    if (space(h) && !header) {
      draw(headers, true);
      doc.font("body").fontSize(9);
    }
    if (header) doc.rect(left, y, width, h).fill("#e6f1ec");
    let x = left;
    cells.forEach((v, i) => {
      doc.fillColor("#17392f").text(v, x + 5, y + 5, {
        width: widths[i] - 10,
        align: i === 0 ? "left" : "right",
      });
      x += widths[i];
    });
    y += h;
    doc.moveTo(left, y).lineTo(left + width, y).lineWidth(.5).strokeColor("#cedbd5").stroke();
  }
  draw(headers, true);
  for (const l of t.lines) {
    draw([l.name, won(l.quantity) + " " + l.unit, won(l.unitSupply), won(l.discount), won(l.supplyAmount)]);
  }
  y += 12;
  space(64);
  text(
    "공급가 " + won(t.supply) + "원   ·   " +
      (t.tax === null ? "면세 (세액 해당 없음)" : "부가세 " + won(t.tax) + "원"),
  );
  text((t.serviceKind === "monthly" ? "월 합계   " : "합계   ") + won(t.total) + "원", 15, true);
  space(65);
  text("업무 및 계약 조건", 12, true);
  text(t.serviceKind === "monthly" ? "정기관리 (월정액)" : "단건");
  const st = t.serviceTerms;
  if (st.startOn || st.endOn) text("기간   " + (st.startOn ?? "미정") + " ~ " + (st.endOn ?? "미정"));
  if (t.serviceKind === "monthly") {
    text(
      "방문 주기   " + (st.visitCycle ?? "미정") + "   |   " +
        (st.autoRenew
          ? "자동 갱신 " + st.renewMonths + "개월 · 해지 통보 " + st.noticeDays + "일 전"
          : "자동 갱신 없음"),
    );
    text(
      "일부 월   " +
        { confirm: "금액 별도 확인", full: "월 전액", prorate: "일할 계산(품목별 공급가 × 공급일수 ÷ 월 일수, 원 단위 반올림)" }[st.partialMonthRule],
    );
  }
  if (st.description) text(st.description);
  if (t.templateVersion === "견적-2") text(consentText, 9);
  space(95);
  text("계약 확인 · 고객 서명", 10, true);
  const height = 54, boxWidth = 240;
  doc.rect(left, y, boxWidth, height).lineWidth(.8).strokeColor("#71857d").stroke();
  if (t.useSeal && seal) doc.image(seal, left + width - 53, y, { fit: [50, 50] });
  const signatureBox: SignatureBox = {
    page: doc.bufferedPageRange().count - 1,
    x: left,
    y: doc.page.height - y - height,
    width: boxWidth,
    height,
    origin: "bottom-left",
  };
  numberPages(doc,no,left,width);
  doc.end();
  const pdf = await result;
  return { pdf, hash: sha256(pdf), signatureBox };
}

export function numberPages(doc:PDFKit.PDFDocument,label:string,left:number,width:number){
  const { count } = doc.bufferedPageRange();
  for (let i = 0; i < count; i++) {
    doc.switchToPage(i);
    doc.font("body").fontSize(8).fillColor("#48514d").text(
      label + "   ·   " + (i + 1) + " / " + count,
      left,
      doc.page.height - 43,
      { width, align: "right", lineBreak: false, height: 12 },
    );
  }
}
