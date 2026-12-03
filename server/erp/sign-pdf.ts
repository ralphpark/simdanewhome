import PDFKit from "pdfkit";
import { PDFDocument } from "pdf-lib";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { defaultFont, maxPdfBytes } from "./quote-pdf";
import { ErpStoreError } from "./error";
import type { SignatureBox } from "../../shared/erp-quotes";

const bad = () => new ErpStoreError(400, "서명 칸에 다시 그리거나 이름 입력을 선택해 주세요.");
// 브라우저 캔버스의 RGBA PNG만 받고 압축을 풀기 전에 출력량을 제한한다.
export function signatureInk(encoded: string) {
  const b = Buffer.from(encoded, "base64");
  try {
    if (
      b.length > 131072 || b.toString("base64") !== encoded ||
      b.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452"
    ) throw bad();
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
    if (!w || !h || w > 1024 || h > 512 || b.subarray(24, 29).toString("hex") !== "0806000000") throw bad();
    const data: Buffer[] = [];
    let ended = false;
    for (let at = 8; at < b.length;) {
      const len = b.readUInt32BE(at), end = at + 8 + len, type = b.toString("ascii", at + 4, at + 8);
      if (end + 4 > b.length || crc32(b.subarray(at + 4, end)) !== b.readUInt32BE(end)) throw bad();
      if (type === "IDAT") data.push(b.subarray(at + 8, end));
      else if (type === "IEND") {
        if (len || end + 4 !== b.length) throw bad();
        ended = true;
      } else if (type !== "IHDR" || at !== 8) { if (!/^[a-z]/.test(type)) throw bad(); }
      at = end + 4;
    }
    if (!ended) throw bad();
    const stride = w * 4 + 1, raw = inflateSync(Buffer.concat(data), { maxOutputLength: h * stride });
    if (raw.length !== h * stride) throw bad();
    let ink = 0, minX = w, maxX = 0, minY = h, maxY = 0;
    for (let y = 0; y < h; y++) {
      const base = y * stride, filter = raw[base];
      if (filter > 4) throw bad();
      for (let i = 1; i < stride; i++) {
        const p = base + i,
          l = i > 4 ? raw[p - 4] : 0,
          u = y ? raw[p - stride] : 0,
          ul = y && i > 4 ? raw[p - stride - 4] : 0;
        const pred = l + u - ul, dl = Math.abs(pred - l), du = Math.abs(pred - u), dc = Math.abs(pred - ul);
        raw[p] += filter === 0
          ? 0
          : filter === 1
          ? l
          : filter === 2
          ? u
          : filter === 3
          ? Math.floor((l + u) / 2)
          : dl <= du && dl <= dc
          ? l
          : du <= dc
          ? u
          : ul;
      }
      for (let x = 0; x < w; x++) {
        const p = base + 1 + 4 * x;
        if (raw[p + 3] > 48 && Math.max(raw[p], raw[p + 1], raw[p + 2]) < 210) {
          ink++;
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
        }
      }
      raw[base] = 0;
    }
    if (ink < 8 || ink > w * h * .9 || Math.max(maxX - minX, maxY - minY) < 4) throw bad();
    const idat = Buffer.concat([Buffer.from("IDAT"), deflateSync(raw)]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(idat.length - 4);
    crc.writeUInt32BE(crc32(idat));
    const cleaned = Buffer.concat([b.subarray(0, 33), size, idat, crc, b.subarray(-12)]);
    if (cleaned.length > 131072) throw bad();
    return cleaned;
  } catch {
    throw bad();
  }
}
async function pdfPage(draw: (doc: PDFKit.PDFDocument) => void, size: "A4" | [number, number] = "A4") {
  const doc = new PDFKit({ font: defaultFont(), size, margin: size === "A4" ? 32 : 0 }), chunks: Buffer[] = [];
  const output = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (b: Buffer) => chunks.push(b));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  draw(doc);
  doc.end();
  return output;
}
export async function completedPdf(
  original: Buffer,
  box: SignatureBox,
  name: string,
  ink: Buffer | null,
  proof: string[],
) {
  try {
    const cert = await pdfPage((doc) => {
      doc.fontSize(20).text("심다 전자서명 증명서");
      doc.moveDown(.5);
      doc.fontSize(11).text(name + " · " + (ink ? "그린 서명" : "타자 서명"));
      if (ink) {
        doc.image(ink, 32, doc.y, { fit: [200, 55] });
        doc.y += 58;
      }
      doc.fontSize(9).text(proof.join("\n"), { lineGap: 3 });
    });
    const doc = await PDFDocument.load(original), page = doc.getPage(box.page);
    if (ink) {
      const image = await doc.embedPng(ink), s = image.scaleToFit(box.width - 6, box.height - 6);
      page.drawImage(image, { x: box.x + 3, y: box.y + (box.height - s.height) / 2, ...s });
    } else {
      const stamp = await pdfPage((d) => {
        let fontSize = 18;
        const width = box.width - 6;
        while (fontSize > 6 && d.fontSize(fontSize).heightOfString(name, { width }) > box.height - 8) fontSize--;
        d.fontSize(fontSize).text(name, 3, 4, { width, height: box.height - 8 });
      }, [box.width, box.height]);
      const [embedded] = await doc.embedPdf(stamp);
      page.drawPage(embedded, { x: box.x, y: box.y });
    }
    const source = await PDFDocument.load(cert);
    for (const p of await doc.copyPages(source, source.getPageIndices())) doc.addPage(p);
    const pdf = Buffer.from(await doc.save());
    if (pdf.length > maxPdfBytes) throw new ErpStoreError(413, "완료본이 4 MiB를 넘습니다.");
    return pdf;
  } catch (e) {
    if (e instanceof ErpStoreError) throw e;
    throw new ErpStoreError(503, "완료본을 만들 수 없습니다. 다시 시도해 주세요.");
  }
}
