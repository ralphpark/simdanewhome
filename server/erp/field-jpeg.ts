import { ErpStoreError } from "./error";
const invalid = () => new ErpStoreError(400, "손상된 JPEG입니다. 사진을 다시 선택하거나 촬영해 주세요.");
export const photoLimit = 512 * 1024;
// 폰 canvas가 출력하는 8비트 순차 JPEG 한 스캔만 받는다. APP/COM은 종류와 관계없이 버린다.
export function cleanFieldJpeg(bytes: Buffer, maxSide: number) {
  if (bytes.length > photoLimit || bytes.length < 10 || bytes.readUInt16BE(0) !== 0xffd8) throw invalid();
  const kept = [bytes.subarray(0, 2)],
    quant = new Set<number>(),
    codes = new Map<number, Map<number, number>>();
  const components = new Map<number, { x: number; y: number; q: number }>();
  let at = 2, width = 0, height = 0, interval = 0;
  while (at + 4 <= bytes.length) {
    const start = at;
    if (bytes[at++] !== 255) throw invalid();
    const marker = bytes[at++], length = bytes.readUInt16BE(at), end = at + length;
    if (length < 2 || end > bytes.length) throw invalid();
    let p = at + 2;
    at = end;
    if (marker >= 0xe0 && marker <= 0xef || marker === 0xfe) continue;
    kept.push(bytes.subarray(start, end));
    if (marker === 0xdb) {
      while (p < end) {
        const id = bytes[p++];
        if (id > 3 || p + 64 > end || bytes.subarray(p, p + 64).includes(0)) throw invalid();
        quant.add(id);
        p += 64;
      }
    } else if (marker === 0xc4) {
      while (p < end) {
        const id = bytes[p++];
        if (![0, 1, 2, 3, 16, 17, 18, 19].includes(id) || p + 16 > end) throw invalid();
        const counts = bytes.subarray(p, p + 16);
        p += 16;
        const table = new Map<number, number>();
        let code = 0;
        for (let n = 1; n <= 16; n++) {
          code *= 2;
          for (let i = 0; i < counts[n - 1]; i++, code++) {
            if (code >= 2 ** n - 1 || p >= end) throw invalid();
            table.set((1 << n) + code, bytes[p++]);
          }
        }
        if (!table.size) throw invalid();
        codes.set(id, table);
      }
    } else if (marker === 0xc0) {
      if (width || length < 11 || bytes[p++] !== 8) throw invalid();
      height = bytes.readUInt16BE(p);
      width = bytes.readUInt16BE(p + 2);
      p += 4;
      const n = bytes[p++];
      if (
        !width || !height || Math.max(width, height) > maxSide || ![1, 3].includes(n) || length !== 8 + 3 * n
      ) throw invalid();
      while (p < end) {
        const id = bytes[p++], sampling = bytes[p++], q = bytes[p++], x = sampling >> 4, y = sampling & 15;
        if (components.has(id) || !x || !y || x > 4 || y > 4 || q > 3) throw invalid();
        components.set(id, { x, y, q });
      }
    } else if (marker === 0xdd) {
      if (length !== 4) throw invalid();
      interval = bytes.readUInt16BE(p);
    } else if (marker === 0xda) {
      const n = bytes[p++], seen = new Set<number>();
      if (!width || n !== components.size || length !== 6 + 2 * n) throw invalid();
      const blocks = [];
      for (let i = 0; i < n; i++) {
        const id = bytes[p++],
          t = bytes[p++],
          c = components.get(id),
          dc = codes.get(t >> 4),
          ac = codes.get(16 + (t & 15));
        if (!c || !dc || !ac || seen.has(id) || !quant.has(c.q)) throw invalid();
        seen.add(id);
        blocks.push({ ...c, dc, ac });
      }
      if (bytes[p] !== 0 || bytes[p + 1] !== 63 || bytes[p + 2] !== 0) throw invalid();
      let pos = end, bit = 0, current = 0;
      const read = () => {
        if (!bit) {
          if (pos >= bytes.length) throw invalid();
          current = bytes[pos++];
          if (current === 255 && bytes[pos++] !== 0) throw invalid();
          bit = 8;
        }
        return current >> --bit & 1;
      };
      const decode = (table: Map<number, number>) => {
        let code = 1;
        for (let len = 1; len <= 16; len++) {
          code = code * 2 + read();
          const value = table.get(code);
          if (value !== undefined) return value;
        }
        throw invalid();
      };
      const mcus = n === 1
        ? Math.ceil(width / 8) * Math.ceil(height / 8)
        : Math.ceil(width / (8 * Math.max(...blocks.map((c) => c.x)))) *
          Math.ceil(height / (8 * Math.max(...blocks.map((c) => c.y))));
      for (let m = 0; m < mcus; m++) {
        if (interval && m && m % interval === 0) {
          bit = 0;
          if (bytes[pos++] !== 255 || bytes[pos++] !== 0xd0 + (m / interval - 1) % 8) throw invalid();
        }
        for (const c of blocks) {
          for (let j = 0; j < (n === 1 ? 1 : c.x * c.y); j++) {
            const dc = decode(c.dc);
            if (dc > 11) throw invalid();
            for (let i = 0; i < dc; i++) read();
            for (let k = 1; k < 64;) {
              const v = decode(c.ac);
              if (v === 0) break;
              const size = v & 15;
              if (v === 240) {
                k += 16;
                if (k > 64) throw invalid();
                continue;
              }
              k += v >> 4;
              if (!size || size > 10 || k >= 64) throw invalid();
              for (let i = 0; i < size; i++) read();
              k++;
            }
          }
        }
      }
      if (pos + 2 !== bytes.length || bytes.readUInt16BE(pos) !== 0xffd9) throw invalid();
      kept.push(bytes.subarray(end));
      return Buffer.concat(kept);
    } else throw invalid();
  }
  throw invalid();
}
