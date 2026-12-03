import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const wrappedClientName = "기업부설정원연구소와실내식물유지관리사업을함께하는기관".repeat(4);

export function verifyQuoteGlyphs(path, dir) {
  const extract = mode => execFileSync("pdftotext", ["-f", "1", "-l", "1", mode, path, "-"], { encoding: "utf8" });
  const clientLines = extract("-layout").split(/받는\s*곳/)[1].split(/고객\s*수신/)[0]
    .trim().split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  assert.ok(clientLines.length >= 2, "상호가 실제로 줄바꿈됨");
  assert.equal(clientLines.join(""), wrappedClientName);
  const boxes = [...extract("-bbox-layout").matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]+)<\/word>/g)]
    .map(([, left, top, right, bottom, word]) => ({ left: +left, top: +top, right: +right, bottom: +bottom, word }));
  execFileSync("pdftoppm", ["-f", "1", "-l", "1", "-singlefile", "-gray", "-r", "144", path, join(dir, "page")]);
  const pgm = readFileSync(join(dir, "page.pgm"));
  const header = /^P5\s+(\d+)\s+(\d+)\s+255\n/.exec(pgm.subarray(0, 80).toString("ascii"));
  assert.ok(header);
  const stride = Number(header[1]), pixels = pgm.subarray(header[0].length);
  assert.equal(pixels.length, stride * Number(header[2]));
  function glyphMask(word, index) {
    const box = boxes.find(b => b.word === word);
    assert.ok(box, "글자 좌표 " + word);
    const width = (box.right - box.left) / word.length, left = box.left + index * width;
    const grid = Array(64).fill(0);
    let ink = 0;
    for (let y = Math.ceil(box.top * 2); y < Math.floor(box.bottom * 2); y++) {
      for (let x = Math.ceil(left * 2); x < Math.floor((left + width) * 2); x++) {
        if (pixels[y * stride + x] < 150) {
          const i = Math.floor(8 * (x / 2 - left) / width);
          const j = Math.floor(8 * (y / 2 - box.top) / (box.bottom - box.top));
          grid[j * 8 + i]++;
          ink++;
        }
      }
    }
    assert.ok(ink > 12, word[index] + " 위치에 실제 획이 있어야 합니다");
    return grid.map(n => n >= 2 ? "1" : "0").join("");
  }
  const shapes = ["똠방각하", "뷁", "햏"].map(word => glyphMask(word, 0));
  for (const [i, mask] of shapes.entries()) {
    for (const other of shapes.slice(i + 1)) {
      assert.ok([...mask].filter((v, k) => v !== other[k]).length >= 5, "세 글자의 획 모양이 달라야 합니다");
    }
  }
  for (const line of clientLines) {
    glyphMask(line, 0);
    glyphMask(line, line.length - 1);
  }
}
