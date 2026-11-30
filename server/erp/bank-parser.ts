import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import ExcelJS from "exceljs";
import {
  bankColumns,
  MAX_BANK_BYTES,
  type BankColumn,
  type BankInput,
  type BankRow,
  type ColumnMap,
} from "../../shared/erp-bank";
import { containsAccountNumber, containsPasswordAssignment } from "../../shared/erp-validation";
import { ErpStoreError } from "./error";

export const parserVersion = "kb-header-v2";
const maxRows = 2000,
  maxColumns = 80;
function invalid(message: string): never {
  throw new ErpStoreError(400, message);
}
function tooLarge(): never {
  throw new ErpStoreError(413, "파일을 나누어 주세요. 한 번에 2 MiB, 거래 2,000행까지 읽습니다.");
}
export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function maskBankText(value: string) {
  const text = value
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u200b-\u200f\ufeff]/g, "")
    .replace(/\d(?:[\s./*_·ㆍᆞ・•∙⋅()-]*\d){9,}/g, "[계좌 가림]")
    .trim();
  if (containsAccountNumber(text)) return "[계좌 가림]";
  if (containsPasswordAssignment(text)) return "[내용 가림]";
  return text.slice(0, 200);
}

function delimited(text: string): string[][] {
  const sample = text
    .split(/\r?\n/)
    .slice(0, 50)
    .join("\n")
    .replace(/"(?:[^"]|"")*"/g, "");
  const delimiter = sample.includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false,
    closed = false;
  const field = () => {
    if (row.length >= maxColumns) tooLarge();
    row.push(cell);
    cell = "";
    closed = false;
  };
  const record = () => {
    field();
    rows.push(row);
    row = [];
    if (rows.length > maxRows + 55) tooLarge();
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += c;
    } else if (c === delimiter) field();
    else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record();
    } else if (c === '"' && !cell && !closed) quoted = true;
    else if (closed || c === '"') invalid("CSV 따옴표 또는 구분자를 확인해 주세요.");
    else cell += c;
  }
  if (quoted) invalid("CSV 따옴표가 닫히지 않았습니다.");
  if (cell || row.length || closed) record();
  return rows;
}

// Bound the actual decompressed bytes before ExcelJS opens XML and shared strings.
function checkArchive(bytes: Buffer) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > bytes.length || bytes.readUInt32LE(0) !== 0x04034b50)
    invalid("올바른 XLSX 파일을 선택해 주세요.");
  const count = bytes.readUInt16LE(end + 10);
  if (count > 256) tooLarge();
  let pos = bytes.readUInt32LE(end + 16),
    total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || bytes.readUInt32LE(pos) !== 0x02014b50) invalid("XLSX 파일 구조를 확인해 주세요.");
    const size = bytes.readUInt32LE(pos + 20),
      raw = bytes.readUInt32LE(pos + 24),
      offset = bytes.readUInt32LE(pos + 42);
    if ((total += raw) > 20 * 1024 * 1024) tooLarge();
    if (offset + 30 > pos || bytes.readUInt32LE(offset) !== 0x04034b50) invalid("XLSX 파일을 열 수 없습니다.");
    const data = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    if (data + size > pos || bytes.readUInt16LE(pos + 8) & 1) invalid("압축 또는 암호화 형식을 확인해 주세요.");
    const method = bytes.readUInt16LE(pos + 10);
    if (method !== 0 && method !== 8) invalid("지원하지 않는 XLSX 압축 형식입니다.");
    const compressed = bytes.subarray(data, data + size);
    const contents = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: Math.max(1, raw) });
    if (contents.length !== raw) invalid("XLSX 압축 정보를 확인해 주세요.");
    const name = bytes.toString("utf8", pos + 46, pos + 46 + bytes.readUInt16LE(pos + 28));
    if (/vbaProject|externalLinks/i.test(name)) invalid("매크로·외부 연결이 없는 XLSX로 저장해 주세요.");
    if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(name)) {
      const sheet = contents.toString("utf8");
      // Limit sparse sheet addresses before the ExcelJS worksheet model allocates rows.
      const refs = /<(?:c|row)\s[^<>]*?\br=["']([A-Z]*)(\d+)["']/g;
      let ref: RegExpExecArray | null;
      while ((ref = refs.exec(sheet)) !== null) {
        let col = 0;
        for (const letter of ref[1]) col = col * 26 + letter.charCodeAt(0) - 64;
        if (Number(ref[2]) > maxRows + 55 || col > maxColumns) tooLarge();
      }
    }
    pos += 46 + bytes.readUInt16LE(pos + 28) + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
  }
}
type Cell = string | number | Date;
async function workbook(bytes: Buffer) {
  try {
    checkArchive(bytes);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(bytes, { ignoreNodes: ["mergeCells", "dataValidations", "conditionalFormatting", "drawing"] });
    const sheet = book.worksheets[0];
    if (!sheet || book.worksheets.length !== 1) invalid("거래내역 시트 한 개만 포함해 주세요.");
    if (sheet.rowCount > maxRows + 55 || sheet.columnCount > maxColumns) tooLarge();
    const grid: Cell[][] = [];
    sheet.eachRow({ includeEmpty: true }, (row) => {
      const cells: Cell[] = [];
      row.eachCell({ includeEmpty: true }, (cell, index) => {
        const v = cell.value;
        if (v == null) cells[index - 1] = "";
        else if (v instanceof Date) {
          const format = cell.numFmt.replace(/"[^"]*"|\\./g, "").toLowerCase();
          const iso = v.toISOString(),
            hasDate = /[yd]/.test(format),
            hasTime = /[hs]/.test(format);
          const time = iso.slice(11, format.includes("s") ? 19 : 16);
          cells[index - 1] = hasTime ? (hasDate ? iso.slice(0, 10) + " " + time : time) : iso.slice(0, 10);
        } else if (typeof v === "string" || typeof v === "number") cells[index - 1] = v;
        else if (typeof v === "object" && "richText" in v) cells[index - 1] = v.richText.map((x) => x.text).join("");
        else invalid("수식·링크가 없는 값 전용 거래표로 저장해 주세요.");
      });
      grid.push(cells);
    });
    return { grid, date1904: !!book.properties.date1904 };
  } catch (err) {
    if (err instanceof ErpStoreError) throw err;
    invalid("XLSX 파일을 읽지 못했습니다. 값 전용 파일로 다시 저장해 주세요.");
  }
}
const titles: Record<BankColumn, string[]> = {
  date: ["거래일시", "거래일자", "거래일", "거래날짜", "일자", "날짜"],
  time: ["거래시간", "거래시각", "시간", "시각"],
  incoming: ["입금액", "입금", "입금금액", "맡기신금액"],
  outgoing: ["출금액", "출금", "출금금액", "찾으신금액"],
  signed: ["거래금액", "금액"],
  direction: ["구분", "입출금구분", "거래구분"],
  balance: ["잔액", "거래후잔액", "거래후계좌잔액", "잔고", "거래후잔고"],
  party: ["입금자명", "상대방", "보낸분", "받는분", "보낸분받는분", "의뢰인", "거래상대방"],
  memo: ["적요", "메모", "거래내용", "통장표시내용"],
};
const keys = Object.keys(bankColumns) as BankColumn[];
const normalize = (v: Cell) =>
  String(v)
    .normalize("NFKC")
    .replace(/\(원\)|[\s/·_-]/g, "");
function detect(row: Cell[]) {
  const map: ColumnMap = {};
  for (const key of keys) {
    const matches = row.flatMap((value, i) => (titles[key].includes(normalize(value)) ? [i] : []));
    if (matches.length === 1) map[key] = matches[0];
  }
  return map;
}
function integer(v: Cell | undefined) {
  if (v == null || String(v).trim() === "" || String(v).trim() === "-") return null;
  const s = String(v).normalize("NFKC").trim().replace(/원$/, "").trim();
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s)) invalid("금액은 쉼표 구분이 올바른 원 단위 정수여야 합니다.");
  const n = Number(s.replace(/,/g, ""));
  if (!Number.isSafeInteger(n)) invalid("금액 범위를 확인해 주세요.");
  return n;
}
function clock(v: string) {
  if (/^\d{4}(?:\d{2})?$/.test(v)) v = [v.slice(0, 2), v.slice(2, 4), v.slice(4)].filter(Boolean).join(":");
  const m = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(v);
  if (!m) invalid("거래 시각 형식을 확인해 주세요.");
  return {
    tradedTime: m[1].padStart(2, "0") + ":" + m[2] + ":" + (m[3] ?? "00"),
    timePrecision: m[3] ? ("second" as const) : ("minute" as const),
  };
}
function stamp(
  date: Cell,
  time: Cell | undefined,
  date1904: boolean
): Pick<BankRow, "tradedOn" | "tradedTime" | "timePrecision"> {
  if (typeof date === "number" && /^\d{8}$/.test(String(date))) date = String(date);
  if (typeof date === "number") {
    if (date < 1 || date > 100000) invalid("거래일의 엑셀 날짜 값을 확인해 주세요.");
    date = new Date(Math.round((date - (date1904 ? 24107 : 25569)) * 86400000));
  }
  const raw =
    date instanceof Date
      ? date.toISOString().slice(0, date.getUTCHours() || date.getUTCMinutes() || date.getUTCSeconds() ? 19 : 10)
      : String(date).trim();
  const m = /^(\d{4})[./-]?(\d{1,2})[./-]?(\d{1,2})\.?(?:[ T]+(.+))?$/.exec(raw);
  if (!m) invalid("거래일을 연-월-일 형식으로 확인해 주세요.");
  const day = m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0");
  const check = new Date(day + "T00:00:00Z");
  if (isNaN(+check) || check.toISOString().slice(0, 10) !== day) invalid("존재하지 않는 거래일입니다.");
  if (typeof time === "number" && time >= 0 && time < 1) time = new Date(Math.round(time * 86400) * 1000);
  const t = time instanceof Date ? time.toISOString().slice(11, 19) : String(time ?? "").trim();
  if (t && m[4] && clock(t).tradedTime !== clock(m[4]).tradedTime) invalid("거래일시와 시각 칸이 서로 다릅니다.");
  return { tradedOn: day, ...(t || m[4] ? clock(t || m[4]) : { tradedTime: null, timePrecision: "day" }) };
}
export function chainStatus(rows: BankRow[]): "ok" | "mismatch" | "unknown" {
  const known = rows.map((r) => r.balanceAfter !== null);
  if (!known.some((present, i) => present && i > 0 && known[i - 1])) return "unknown";
  const valid = (ordered: BankRow[]) =>
    ordered.every((r, i) => {
      if (!i) return true;
      const prev = ordered[i - 1];
      if (
        prev.tradedOn > r.tradedOn ||
        (prev.tradedOn === r.tradedOn && prev.tradedTime && r.tradedTime && prev.tradedTime > r.tradedTime)
      )
        return false;
      if (prev.balanceAfter === null || r.balanceAfter === null) return true;
      return BigInt(prev.balanceAfter) + BigInt(r.direction === "in" ? r.amount : -r.amount) === BigInt(r.balanceAfter);
    });
  if (!valid(rows) && !valid([...rows].reverse())) return "mismatch";
  return known.every(Boolean) ? "ok" : "unknown";
}
function decodeCsv(bytes: Buffer) {
  if (bytes.includes(0)) invalid("텍스트 CSV 또는 TSV 파일을 선택해 주세요.");
  for (const encoding of ["utf-8", "euc-kr"]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch {
      /* try the other supported encoding */
    }
  }
  return invalid("UTF-8 또는 한글 CSV로 다시 저장해 주세요.");
}
export async function parseBankFile(input: BankInput) {
  const encoded = input.kind === "xlsx" || (input.kind === "csv" && input.encoded);
  if (encoded && !/^(?:[A-Za-z0-9+/]+={0,2})$/.test(input.content)) invalid("파일 인코딩을 확인해 주세요.");
  const bytes = Buffer.from(input.content, encoded ? "base64" : "utf8");
  if (bytes.length > MAX_BANK_BYTES) tooLarge();
  const { grid, date1904 } =
    input.kind === "xlsx"
      ? await workbook(bytes)
      : { grid: delimited((encoded ? decodeCsv(bytes) : input.content).replace(/^\uFEFF/, "")), date1904: false };
  if (!grid.length) invalid("거래 표가 비어 있습니다.");
  const candidates = grid.slice(0, 50).map((r, index) => ({ index, score: Object.keys(detect(r)).length }));
  const idx =
    input.headerRow !== undefined ? input.headerRow - 1 : candidates.sort((a, b) => b.score - a.score)[0].index;
  if (!grid[idx]?.length) invalid("머리글 행 번호를 확인해 주세요.");
  const header = grid[idx],
    detected = detect(header),
    mapping = input.mapping ?? detected,
    indexes = Object.values(mapping);
  const headers = Array.from({ length: header.length }, (_, i) => {
    const val = String(header[i] ?? "").trim();
    return /^[가-힣A-Za-z\s/·()_-]{1,32}$/.test(val) ? val : "열 " + (i + 1);
  });
  const issues: string[] = [],
    rows: BankRow[] = [];
  const discarded = [...(input.discarded ?? [])].sort((a, b) => a - b);
  const sensitiveDiscarded: number[] = [];
  if (new Set(discarded).size !== discarded.length || discarded.some((i) => i >= header.length || indexes.includes(i)))
    issues.push("버린 열과 지정한 열이 겹치거나 잘못되었습니다.");
  header.forEach((cell, i) => {
    const name = normalize(cell);
    if (!name) return;
    const dropped = discarded.includes(i);
    if (!indexes.includes(i) && !dropped) issues.push(i + 1 + "열의 항목을 지정하거나 버리기를 선택해 주세요.");
    const sensitive = /잔액|잔고/.test(name)
      ? "balance"
      : /출금|찾으신|인출|지급액/.test(name) && !/입.*출|출.*입/.test(name)
      ? "outgoing"
      : undefined;
    if (sensitive && dropped) sensitiveDiscarded.push(i);
    if (sensitive && !dropped && mapping[sensitive] !== i)
      issues.push(i + 1 + "열은 출금액·잔액에 지정하거나 버리기를 선택해 주세요.");
  });
  if (indexes.some((i) => /계좌(?:번호|$)|계좌번|예금주주소/.test(normalize(header[i] ?? "")))) {
    issues.push("계좌번호와 주소 열은 가져올 항목에서 제외해 주세요.");
  }
  if (indexes.some((n) => n >= headers.length) || new Set(indexes).size !== indexes.length)
    issues.push("각 항목에 서로 다른 열을 지정해 주세요.");
  if (
    mapping.date === undefined ||
    (mapping.incoming === undefined && mapping.outgoing === undefined && mapping.signed === undefined)
  )
    issues.push("거래일과 입금·출금액 또는 거래금액 열을 지정해 주세요.");
  if (mapping.signed !== undefined && (mapping.incoming !== undefined || mapping.outgoing !== undefined))
    issues.push("입출금 분리 열과 단일 거래금액 열 중 하나를 선택해 주세요.");
  if (!issues.length)
    for (let i = idx + 1; i < grid.length; i++) {
      const row = grid[i],
        get = (k: BankColumn) => (mapping[k] === undefined ? undefined : row[mapping[k]!]);
      if (!row.some((v) => String(v).trim())) continue;
      const labels = row.map((v) => String(v).normalize("NFKC").trim());
      const summary = /^(?:소계|합계|총계|누계|월계|일계|(?:전일|전월)?이월(?:\(?잔액\)?)?)(?:\(?(?:총)?\d+건\)?)?$/;
      if (labels.some((v) => summary.test(v.replace(/\s/g, "")))) continue;
      if (labels.some((v) => /^(?:소계|합계|총계|누계|월계|일계|이월)(?:\s|[:(（-])/.test(v))) {
        issues.push(i + 1 + "행 · 합산 행인지 불분명합니다. 원본의 거래 행을 확인해 주세요.");
        continue;
      }
      try {
        const rawDir = String(get("direction") ?? "").trim();
        if (rawDir && !["입금", "출금"].includes(rawDir)) invalid("입출금 구분을 확인해 주세요.");
        let money: number | null, direction: "in" | "out";
        if (mapping.signed !== undefined) {
          money = integer(get("signed"));
          direction = rawDir === "출금" || (!rawDir && (money ?? 0) < 0) ? "out" : "in";
          if (rawDir === "입금" && (money ?? 0) < 0) invalid("입금과 금액 부호가 다릅니다.");
        } else {
          const credit = integer(get("incoming")),
            debit = integer(get("outgoing"));
          if ((credit ?? 0) < 0 || Boolean(credit) === Boolean(debit))
            invalid("입금액·출금액 중 한쪽의 금액을 확인해 주세요.");
          direction = credit ? "in" : "out";
          money = credit || debit;
          if (rawDir && rawDir !== (direction === "in" ? "입금" : "출금")) invalid("구분과 금액 열이 다릅니다.");
        }
        if (!money) invalid("거래 금액이 비어 있거나 0원입니다.");
        rows.push({
          sourceRow: i + 1,
          ...stamp(get("date") ?? "", get("time"), date1904),
          direction,
          amount: Math.abs(money),
          balanceAfter: integer(get("balance")),
          partyLabel: maskBankText(String(get("party") ?? "")) || null,
          memoMasked: maskBankText(String(get("memo") ?? "")) || null,
        });
      } catch (err) {
        issues.push(i + 1 + "행 · " + (err instanceof ErpStoreError ? err.message : "거래 내용을 확인해 주세요."));
        if (issues.length >= 20) break;
      }
    }
  const numericLabel = (label: string | null) => !label || /^[\d\s.,()+-]+(?:원)?$/.test(label);
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i],
      prev = rows[i - 1];
    if (
      r.sourceRow === prev.sourceRow + 1 &&
      ((numericLabel(r.partyLabel) && numericLabel(r.memoMasked)) || (numericLabel(prev.partyLabel) && numericLabel(prev.memoMasked))) &&
      r.direction === prev.direction &&
      r.amount === prev.amount &&
      (!r.tradedTime || !prev.tradedTime || r.tradedTime === prev.tradedTime) &&
      (r.balanceAfter === null || prev.balanceAfter === null || r.balanceAfter === prev.balanceAfter)
    ) {
      issues.push(r.sourceRow + "행 · 숫자만 같은 행이 연속되어 합산 여부를 확인할 수 없습니다. 원본을 확인해 주세요.");
      break;
    }
  }
  if (rows.length > maxRows) tooLarge();
  if (!issues.length && !rows.length) issues.push("머리글 아래에 거래 행이 없습니다.");
  return {
    hash: digest(bytes),
    headerRow: idx + 1,
    headers,
    mapping,
    discarded,
    sensitiveDiscarded,
    rows,
    issues,
    chain: chainStatus(rows),
  };
}
