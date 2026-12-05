import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PDFDocument } from "pdf-lib";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import {
  erpActivity,serviceRequests,
  erpApprovals,
  erpClients,
  erpSiteAssets,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisits,
  fieldPhotos,
  visitChecks,
  visitDeliveries,
  visitReports,
} from "../../shared/erp-schema";
import { type CheckInput, checks, initialItem, type PublicReport } from "../../shared/erp-visit-report";
import { cleanFieldJpeg } from "./field-jpeg";
import { maintainFieldReports } from "./visit-report-retention";
import { FieldPhotos } from "./field-photos";
import { VisitReports } from "./visit-reports";
import { ReportSending } from "./visit-report-send";
import { renderReportPdf } from "./visit-report-pdf";
import { maxPdfBytes, sha256 } from "./quote-pdf";
const mark = (id: number, data: Buffer) => {
  const head = Buffer.from([255, id, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
};
function jpeg(w = 16, h = 8) {
  const frame = Buffer.from([8, 0, 0, 0, 0, 1, 1, 17, 0]);
  frame.writeUInt16BE(h, 1);
  frame.writeUInt16BE(w, 3);
  const table = Buffer.from([0, 1, ...Array(15).fill(0), 0]), ac = Buffer.from(table);
  ac[0] = 16;
  const bits = 2 * Math.ceil(w / 8) * Math.ceil(h / 8), scan = Buffer.alloc(Math.ceil(bits / 8));
  if (bits % 8) scan[scan.length - 1] = 2 ** (8 - bits % 8) - 1;
  return Buffer.concat([
    Buffer.from([255, 216]),
    mark(219, Buffer.from([0, ...Array(64).fill(1)])),
    mark(192, frame),
    mark(196, Buffer.concat([table, ac])),
    mark(218, Buffer.from([1, 1, 0, 0, 63, 0])),
    scan,
    Buffer.from([255, 217]),
  ]);
}
test("JPEG 구간과 픽셀 스캔을 검사하고 GPS·XMP·IPTC·주석을 모두 버린다", () => {
  const plain = jpeg(),
    dirty = Buffer.concat([
      plain.subarray(0, 2),
      ...[[225, "Exif GPS/lat"], [225, "XMP device"], [237, "IPTC 촬영일"], [254, "COM"], [226, "ICC"]].map((
        [id, s],
      ) => mark(Number(id), Buffer.from(String(s)))),
      plain.subarray(2),
    ]);
  assert.deepEqual(cleanFieldJpeg(dirty, 1600), plain);
  for (
    const bytes of [
      Buffer.from("PNG"),
      plain.subarray(0, -3),
      Buffer.concat([plain, Buffer.from("hidden")]),
      jpeg(1601),
      Buffer.alloc(524289),
      Buffer.from([255, 216, 255, 225, 255, 255, 1, 255, 217]),
    ]
  ) assert.throws(() => cleanFieldJpeg(bytes, 1600));
  const corrupt = Buffer.from(plain);
  corrupt[corrupt.length - 3] = 0xff;
  assert.throws(() => cleanFieldJpeg(corrupt, 1600));
});
function setup() {
  const f = fixtureDatabase(),
    v = randomUUID(),
    owner = randomUUID(),
    member = randomUUID(),
    other = randomUUID(),
    site = randomUUID(),
    client = randomUUID();
  const day = "2026-12-05", clock = () => new Date(day + "T02:04:00Z");
  f.rows(erpStaff).push(
    ...[member, other, owner].map((id) => ({
      id,
      role: id === owner ? "owner" : "member",
      active: true,
      name: id === owner ? "대표" : "박근수",
    })),
  );
  f.rows(erpSites).push({ id: site, clientId: client, name: "로비" });
  f.rows(erpClients).push({ id: client, name: "거래처" });
  f.rows(erpVisits).push({
    id: v,
    assignedTo: member,
    clientId: client,
    siteId: site,
    state: "scheduled",
    dueOn: day,
    version: 1,
    createdAt: clock().toISOString(),
  });
  const blobs = new Map<string, Buffer>();
  let token: string | undefined = "private-erp", puts = 0, lose = false, offline = false;
  const storage = {
    put: async (k: string, b: Buffer, t: string) => {
      assert.equal(t, "private-erp");
      puts++;
      assert.ok(!blobs.has(k), "저장된 객체 덮어쓰기 금지");
      blobs.set(k, b);
      if (lose) {
        lose = false;
        offline = true;
        throw Error("전파 끊김");
      }
    },
    get: async (k: string, t: string) => {
      assert.equal(t, "private-erp");
      if (offline) { offline = false; throw Error("전파 끊김"); }
      return blobs.has(k) ? new Response(new Uint8Array(blobs.get(k)!)).body! : null;
    },
    del: async (keys: string[], t: string) => {
      assert.equal(t, "private-erp");
      keys.forEach((k) => blobs.delete(k));
    },
  };
  const photos = new FieldPhotos(f.db, storage, () => token),
    srv = new VisitReports(f.db, photos, undefined, clock);
  const meta = () => ({
    key: randomUUID(),
    itemId: null,
    stage: "after" as const,
    caption: "로비 전경",
    include: false,
  });
  const input = (): CheckInput => {
    const d = f.rows(visitChecks)[0];
    return {
      key: randomUUID(),
      version: d.version,
      items: d.items.map((i: any) => ({
        id: i.id,
        answers: Object.fromEntries(Object.keys(checks).map((k) => [k, { result: "normal", reason: "" }])),
      })),
      customerNote: "잎 상태를 확인했습니다",
      nextAdvice: "주 1회 물주기",
      internalNote: "내부 전용 암호",
      noPhotoReason: "기관 촬영 제한",
      generalReason: "초회",
      included: [],
      excluded: [],
    };
  };
  const finish = () => ({
    key: randomUUID(),
    version: f.rows(visitChecks)[0].version,
    actualOn: day,
    reason: "",
    connectionId: null,
  });
  return {
    ...f,
    v,
    owner,
    member,
    other,
    site,
    client,
    day,
    photos,
    srv,
    meta,
    input,
    finish,
    blobs,
    puts: () => puts,
    off: () => token = undefined,
    lose: () => lose = true,
  };
}
test("비공개 업로드 중단·재시도, 동시 9번째 제한, 타 현장·재배정 후 사진 읽기, 두 파일 파기", async () => {
  const s = setup(), p = { kind: "visit" as const, id: s.v }, m = s.meta(), j = jpeg();
  await s.srv.start(s.v, s.member);
  s.lose();
  await assert.rejects(s.photos.upload(p, s.member, m, j, j));
  assert.equal(s.rows(fieldPhotos)[0].state, "reserved");
  const { id } = await s.photos.upload(p, s.member, m, j, j);
  const calls = s.puts();
  await s.photos.upload(p, s.member, m, j, j);
  assert.equal(s.puts(), calls);
  assert.equal(s.blobs.size, 2);
  assert.deepEqual(
    Buffer.from(await new Response(await s.photos.stream(p, s.member, id, true, true)).arrayBuffer()),
    j,
  );
  assert.ok(
    s.rows(erpActivity).some((a) => a.staffId === s.member && a.action === "read" && a.note.includes(id)),
  );
  await assert.rejects(s.photos.upload(p, s.member, { ...m, caption: "다른 입력" }, j, j), { status: 409 });
  const batch = await Promise.allSettled(
    Array.from({ length: 8 }, () => s.photos.upload(p, s.member, s.meta(), j, j)),
  );
  assert.equal(batch.filter((r) => r.status === "fulfilled").length, 7);
  assert.equal(s.rows(fieldPhotos).length, 8);
  const second = randomUUID();
  s.rows(erpVisits).push({ ...s.rows(erpVisits)[0], id: second, siteId: randomUUID(), assignedTo: s.other });
  await assert.rejects(s.photos.stream({ kind: "visit", id: second }, s.other, id, true), { status: 404 });
  s.rows(erpVisits)[0].assignedTo = s.other;
  await assert.rejects(s.photos.stream(p, s.member, id, false), { status: 404 });
  const r = s.rows(fieldPhotos)[0];
  r.state = "purging";
  await s.photos.purge(r as any);
  assert.equal(s.rows(fieldPhotos)[0].state, "purged");
  assert.equal(s.blobs.size, 14);
});
test("사진 토큰 미설정·빈 현장·버전 충돌·텍스트 재시도와 완료를 보존하고 PDF 해시를 고정한다", async () => {
  const s = setup();
  s.off();
  await s.srv.start(s.v, s.member);
  assert.equal(s.rows(visitChecks)[0].items[0].name, "현장 전체");
  await assert.rejects(s.photos.upload({ kind: "visit", id: s.v }, s.member, s.meta(), jpeg(), jpeg()), {
    status: 503,
  });
  assert.equal(s.puts(), 0);
  await assert.rejects(s.srv.freeze(s.v, s.member, s.finish()), { status: 409 });
  const input = s.input();
  input.items[0].answers.leaf = { result: "watch", reason: "관찰" };
  const saved = await s.srv.save(s.v, s.member, input);
  assert.equal((await s.srv.save(s.v, s.member, input)).version, saved.version);
  await assert.rejects(s.srv.save(s.v, s.member, { ...input, key: randomUUID() }), { status: 409 });
  const cmd = s.finish(), id = await s.srv.freeze(s.v, s.member, cmd);
  assert.equal(await s.srv.freeze(s.v, s.member, cmd), id);
  assert.equal(s.rows(erpTasks).filter((r) => r.eventKey.includes("visit-check")).length, 1);
  assert.equal(s.rows(erpVisits)[0].state, "done");
  assert.equal(sha256(Buffer.from(s.rows(visitReports)[0].pdf)), s.rows(visitReports)[0].hash);
  const r = await s.srv.pdf(id, s.member, true), read = await s.srv.pdf(id, s.owner);
  assert.equal(sha256(read.pdf), r.hash);
  assert.deepEqual(read.pdf, r.pdf);
  assert.ok(
    s.rows(erpActivity).some((a) => a.staffId === s.member && a.action === "read" && a.note.includes(id)),
  );
  assert.ok(!JSON.stringify(s.rows(visitReports)[0].content).includes("내부 전용"));
  await assert.rejects(s.srv.pdf(id, s.other), { status: 404 });
});
test("고정 대상·실패 사진의 제외 근거·새 판과 ERP 자기승인·SMTP 응답 불명·명시적 재발송", async () => {
  const s = setup(), asset = randomUUID();
  s.rows(erpSiteAssets).push({
    id: asset,
    siteId: s.site,
    name: "고무나무",
    location: "로비",
    quantity: 3,
    state: "normal",
  });
  await s.srv.start(s.v, s.owner);
  s.rows(erpSiteAssets)[0].name = "바뀐 대상";
  assert.equal(s.rows(visitChecks)[0].items[0].name, "고무나무");
  const m = s.meta();
  s.lose();
  await assert.rejects(s.photos.upload({ kind: "visit", id: s.v }, s.owner, m, jpeg(), jpeg()));
  await s.srv.save(s.v, s.owner, s.input());
  await assert.rejects(s.srv.freeze(s.v, s.owner, s.finish()), { status: 409 });
  const input = s.input();
  input.excluded = [{ key: m.key, reason: "전송 실패 확인" }];
  await s.srv.save(s.v, s.owner, input);
  const id = await s.srv.freeze(s.v, s.owner, s.finish()), pdf = await s.srv.pdf(id, s.owner, true);
  let calls = 0;
  const mail = new ReportSending(s.db, async (_rec, b) => {
    assert.equal(sha256(b), pdf.hash);
    calls++;
    return "review";
  }, () => ({ enabled: true, company: null, from: "erp@simda.kr" }));
  const req = {
    key: randomUUID(),
    recipient: "site@example.invalid",
    replyTo: "erp@simda.kr",
    subject: "방문",
    source: "현장 확인",
    mode: "smtp" as const,
    verified: true as const,
    includeSurvey: false as const,
  };
  const first = await mail.request(id, s.owner, req);
  const second = await mail.request(id, s.owner, {
    ...req,
    key: randomUUID(),
    recipient: "new@example.invalid",
  });
  assert.equal(s.rows(erpApprovals).find((a) => a.id === first.id)!.state, "closed");
  assert.ok(!JSON.stringify(s.rows(erpApprovals).map((a) => a.snapshot)).includes("@"));
  const d = await mail.detail(second.id, s.owner);
  const action = { proof: d.proof, reconfirmed: true, reason: "대표 검토" };
  await assert.rejects(mail.decide(second.id, s.owner, true, { ...action, reason: "" }), { status: 409 });
  await Promise.all([
    mail.decide(second.id, s.owner, true, action),
    mail.decide(second.id, s.owner, true, action),
  ]);
  assert.equal(calls, 1);
  assert.equal(s.rows(visitDeliveries)[0].state, "review");
  const manual = await mail.request(id, s.owner, { ...req, key: randomUUID(), mode: "manual" });
  await mail.decide(manual.id, s.owner, true, {
    ...action,
    proof: (await mail.detail(manual.id, s.owner)).proof,
  });
  await mail.manual(manual.id, s.member);
  assert.equal(s.rows(visitDeliveries)[1].state, "manual_done");
  assert.equal(calls, 1);
  const oldManual = await mail.request(id, s.member, { ...req, mode: "manual", key: randomUUID() });
  await mail.decide(oldManual.id, s.owner, true, {
    ...action,
    proof: (await mail.detail(oldManual.id, s.owner)).proof,
  });
  const stale = await mail.request(id, s.member, { ...req, key: randomUUID() });
  await assert.rejects(mail.manual(oldManual.id, s.member), { status: 409 });
  await s.srv.start(s.v, s.owner, 1);
  assert.equal(s.rows(erpApprovals).find((a) => a.id === stale.id)!.state, "closed");
  const revision = await s.srv.freeze(s.v, s.owner, { ...s.finish(), reason: "정정 근거" });
  assert.notEqual(revision, id);
  assert.equal((await s.srv.pdf(id, s.member)).hash, pdf.hash);
  await assert.rejects(mail.request(id, s.member, { ...req, key: randomUUID() }), { status: 409 });
});
test("8장 포함 한글 다쪽 PDF의 실제 페이지·반복 표제·크기와 초과 오류", async () => {
  const pics = Array.from({ length: 8 }, (_, i) => i % 2 ? jpeg(40, 16) : jpeg(16, 40));
  const r: PublicReport = {
    client: "거래처",
    site: "실내 정원",
    staff: "박근수",
    actualOn: "2026-12-05",
    completedAt: "2026-12-05T03:12:00Z",
    next: null,
    items: Array.from(
      { length: 25 },
      (_, i) => initialItem({ id: randomUUID(), name: "화분 " + i, location: "로비", quantity: 1 }),
    ),
    customerNote: "잎 점검 완료",
    nextAdvice: "물주기",
    photos: pics.map((p) => ({
      id: randomUUID(),
      hash: sha256(p),
      caption: "관리 사진",
      stage: "after",
      target: "현장 전체",
    })),
  };
  const b = await renderReportPdf(r, 2, pics);
  assert.ok(b.length <= maxPdfBytes);
  assert.ok((await PDFDocument.load(b)).getPageCount() > 3);
  const dir = mkdtempSync(join(tmpdir(), "erp-report-"));
  try {
    const path = join(dir, "report.pdf");
    writeFileSync(path, b);
    const txt = spawnSync("pdftotext", [path, "-"], { encoding: "utf8" });
    if (!txt.error) {
      assert.match(txt.stdout, /대상별 점검 \(계속\)/);
      assert.match(txt.stdout, /물주기/);
      const pixels = spawnSync("pdftoppm", [
        "-f",
        "1",
        "-l",
        "1",
        "-scale-to",
        "180",
        "-gray",
        path,
        join(dir, "page"),
      ]);
      assert.equal(pixels.status, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const large = pics.map((p) => Buffer.concat([p, Buffer.alloc(524288 - p.length)]));
  await assert.rejects(
    renderReportPdf({ ...r, photos: r.photos.map((p, i) => ({ ...p, hash: sha256(large[i]) })) }, 2, large),
    { status: 413 },
  );
});
test("03 SQL은 기존 결재 CHECK를 검증한 뒤 교체하고 공개 역할과 열 권한을 검사한다", () => {
  const s = readFileSync("docs/erp/PHASE2B-03.sql", "utf8");
  assert.ok(
    s.indexOf("VALIDATE CONSTRAINT erp_approval_request_2b") <
      s.indexOf("DROP CONSTRAINT erp_approval_request_v3"),
  );
  for (
    const token of [
      "EXCEPT ALL",
      "ENABLE ROW LEVEL SECURITY",
      "has_any_column_privilege",
      "erp_field_record_immutable",
      "erp_report_recipient_fk",
      "BEGIN;",
      "COMMIT;",
    ]
  ) assert.ok(s.includes(token));
});

test("보관 정리는 임대가 있을 때 송달과 만료 자료를 처리하고 실패한 사진 삭제를 같은 키로 재개한다", async () => {
  const report = randomUUID(), visit = randomUUID(), commands: string[] = [];
  let lease = true, fail = true;
  const f = fixtureDatabase((query) => {
    commands.push(query);
    if (query.startsWith("INSERT INTO public.erp_job_leases")) return lease ? [{ holder: "작업" }] : [];
    if (query.startsWith("SELECT r.id,r.visit_id")) {
      return [{ id: report, visit_id: visit, until: "2025-12-01" }];
    }
    return [];
  });
  const id = randomUUID(), keys = ["erp-field/" + id + "/archive.jpg", "erp-field/" + id + "/report.jpg"];
  f.rows(fieldPhotos).push({
    id,
    objectKey: keys[0],
    reportKey: keys[1],
    state: "purging",
    caption: "삭제할 설명",
  });
  let attempts = 0;
  const storage = {
    put: async () => assert.fail("새 사진 업로드"),
    get: async () => assert.fail("사진 조회"),
    del: async (actual: string[], token: string) => {
      assert.deepEqual(actual, keys);
      assert.equal(token, "private-erp");
      attempts++;
      if (fail) throw Error("일시 중단");
    },
  };
  const photos = new FieldPhotos(f.db, storage, () => "private-erp");
  await assert.rejects(maintainFieldReports(f.db, photos));
  assert.equal(f.rows(fieldPhotos)[0].state, "purging");
  fail = false;
  lease = false;
  await maintainFieldReports(f.db, photos);
  assert.equal(attempts, 1);
  lease = true;
  await maintainFieldReports(f.db, photos);
  assert.equal(attempts, 2);
  assert.equal(f.rows(fieldPhotos)[0].state, "purged");
  assert.equal(f.rows(fieldPhotos)[0].caption, "");
  await maintainFieldReports(f.db, photos);
  assert.equal(attempts, 2);
  for (
    const fragment of [
      "'25 hours'",
      "'1 year'",
      "'3 years'",
      "r.hold_until",
      "state='review',error_class='receipt'",
      "SET recipient=NULL",
      "SET pdf=NULL",
      "'retention_stored'",
    ]
  ) {
    assert.ok(
      commands.some((q) => q.includes(fragment)) ||
        readFileSync("docs/erp/PHASE2B-03.sql", "utf8").includes(fragment),
      fragment,
    );
  }
  assert.ok(commands.includes("SELECT public.erp_purge_field_reports()"));
});

test("4MiB 초과는 초안을 유지하고 배정 직원의 사진 재선택 뒤에만 PDF·해시와 완료가 커밋된다", async () => {
  const s = setup(), p = { kind: "visit" as const, id: s.v };
  await s.srv.start(s.v, s.member);
  const j = jpeg(), table = Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 7)]);
  const tables = mark(0xdb, Buffer.concat(Array(1007).fill(table)));
  const large = Buffer.concat([j.subarray(0, 2), ...Array(8).fill(tables), j.subarray(2)]);
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push((await s.photos.upload(p, s.member, s.meta(), large, large)).id);
  await s.srv.save(s.v, s.member, { ...s.input(), included: ids });
  const cmd = s.finish();
  await assert.rejects(s.srv.freeze(s.v, s.member, cmd), { status: 413 });
  assert.equal(s.rows(erpVisits)[0].state, "scheduled");
  assert.equal(s.rows(visitReports).length, 0);
  assert.equal(s.rows(visitChecks)[0].frozen, false);
  await s.srv.save(s.v, s.member, { ...s.input(), included: ids.slice(0, 2) });
  const id = await s.srv.freeze(s.v, s.member, s.finish());
  const pdf = await s.srv.pdf(id, s.member);
  assert.equal(sha256(pdf.pdf), pdf.hash);
  assert.equal(s.rows(erpVisits)[0].state, "done");
});
test("24시간 지난 예약은 자리를 돌려주고 ready 저장 실패 시 비공개 두 객체를 삭제한다", async () => {
  const s = setup(), p = { kind: "visit" as const, id: s.v }, j = jpeg();
  await s.srv.start(s.v, s.member);
  for (let i = 0; i < 8; i++) {
    s.rows(fieldPhotos).push({
      id: randomUUID(),
      key: randomUUID(),
      visitId: s.v,
      state: "reserved",
      createdAt: new Date(Date.now() - 86400001).toISOString(),
    });
  }
  assert.equal((await s.photos.inspect(p, s.member)).photos.length, 0);
  s.failCommitWhen((t) => t.erp_field_photos.some((r) => r.state === "ready"));
  await assert.rejects(s.photos.upload(p, s.member, s.meta(), j, j), /커밋/);
  assert.equal(s.blobs.size, 0);
  assert.equal(s.rows(fieldPhotos).at(-1)?.state, "purging");
  await s.photos.upload(p, s.member, s.meta(), j, j);
  assert.equal((await s.photos.inspect(p, s.member)).photos.length, 1);
});
test("운영 SQL의 사진 상태 전이와 순차 제약 이름을 대조한다", () => {
  const parts = ["01", "02", "03", "04"].map((n) => readFileSync("docs/erp/PHASE2B-" + n + ".sql", "utf8"));
  const s = parts[2],
    transition = s.slice(
      s.indexOf("CREATE TRIGGER photo_transition"),
      s.indexOf("CREATE TRIGGER photo_purge_only"),
    ),
    clauses = [...transition.matchAll(/OLD.state='(\w+)' AND NEW.state(?: IN \(([^)]+)\)|='(\w+)')/g)];
  const transitions = clauses.flatMap((m) =>
    (m[2] ? m[2].replaceAll("'", "").split(",") : [m[3]]).map((to) => m[1] + "/" + to)
  );
  assert.deepEqual(transitions, [
    "reserved/ready",
    "reserved/failed",
    "reserved/purging",
    "ready/purging",
    "purging/purged",
  ]);
  assert.ok(s.includes("OLD.state<>NEW.state AND NOT"));
  assert.ok(s.includes("NEW.state<>'reserved'"));
  const ddl = parts.join("\n"),
    names = [...ddl.matchAll(/(?:ADD CONSTRAINT|CREATE (?:UNIQUE )?INDEX) (\w+)/gi)].map((m) => m[1]);
  assert.equal(names.filter((n) => n === "erp_visit_contract_client_pair").length, 1);
  assert.equal(new Set(names).size, names.length);
  assert.ok(!s.includes("simda.field_purge"));
  assert.ok(s.includes("SECURITY DEFINER SET search_path=pg_catalog"));
});

test("완료 응답은 다음 방문과 보고서 ID를 돌려주고 드라이브 업로드는 기존 보관 작업에 맡긴다", async (t) => {
  const { default: express } = await import("express"), { once } = await import("node:events");
  const { reportRoutes } = await import("./visit-report-routes");
  const s = setup(), id = randomUUID();
  let uploads = 0;
  const app = express();
  app.use(
    express.json(),
    (_req, res, next) => {
      res.locals.erpStaff = { id: s.member };
      next();
    },
    reportRoutes(
      {
        reports: { freeze: async () => id },
        visitGeneration: { afterComplete: async () => ({ id: null, day: null, message: "다음 방문 미정" }) },
        drive: {
          maintainReports: async () => {
            uploads++;
          },
        },
      } as any,
    ),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const r = await fetch("http://127.0.0.1:" + addr.port + "/visits/" + s.v + "/check/finish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      version: 1,
      key: randomUUID(),
      actualOn: s.day,
      reason: "",
      connectionId: randomUUID(),
    }),
  });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).id, id);
  assert.equal(uploads, 0);
});

test("실패·제외 예약은 즉시 한도를 돌려주고 만료된 같은 키는 새 객체로 재시도한다", async () => {
  const s = setup(), p = { kind:"visit" as const,id:s.v }, j=jpeg(), m=s.meta();
  await s.srv.start(s.v,s.member);
  s.lose();
  await assert.rejects(s.photos.upload(p,s.member,m,j,j));
  assert.ok(s.rows(fieldPhotos)[0].releasedAt);
  const others = await Promise.all(Array.from({length:8},()=>s.photos.upload(p,s.member,s.meta(),j,j)));
  await assert.rejects(s.photos.upload(p,s.member,m,j,j),/한도/);
  // 다른 행을 보관 종료해 재시도할 자리를 확보한다.
  s.rows(fieldPhotos).find(r=>r.id===others[0].id)!.archivedAt = new Date().toISOString();
  const first = s.rows(fieldPhotos).find(r=>r.key===m.key)!;
  first.createdAt = new Date(Date.now()-26*3600000).toISOString();
  const second = await s.photos.upload(p,s.member,m,j,j);
  assert.notEqual(second.id,first.id);
  assert.equal(s.rows(fieldPhotos).find(r=>r.id===first.id)!.state,"purging");
  const fresh=setup(), fm=fresh.meta(), fp={kind:"visit" as const,id:fresh.v};
  await fresh.srv.start(fresh.v,fresh.member);
  fresh.lose();
  await assert.rejects(fresh.photos.upload(fp,fresh.member,fm,j,j));
  const saved = fresh.input();
  saved.excluded=[{key:fm.key,reason:"현장 요청으로 제외"}];
  await fresh.srv.save(fresh.v,fresh.member,saved);
  assert.equal((await fresh.photos.inspect(fp,fresh.member)).photos.length,0);
  await assert.rejects(fresh.photos.upload(fp,fresh.member,fm,j,j),/제외한 사진/);
});

test("같은 사진 재시도는 이미 보낸 바이트를 재사용하고 손상된 보관·보고서 파일은 열람하지 않는다",async()=>{
  const s=setup(),p={kind:"visit" as const,id:s.v},m=s.meta(),j=jpeg();
  await s.srv.start(s.v,s.member);
  s.lose();
  await assert.rejects(s.photos.upload(p,s.member,m,j,j));
  const {id}=await s.photos.upload(p,s.member,m,j,j);
  assert.equal(s.puts(),2);
  const row=s.rows(fieldPhotos)[0];
  s.blobs.set(row.reportKey,Buffer.alloc(j.length));
  await assert.rejects(s.photos.stream(p,s.member,id,true,true),/내용이 다릅니다/);
  s.blobs.set(row.objectKey,Buffer.concat([j,j]));
  await assert.rejects(s.photos.stream(p,s.member,id,false,true),/크기가 다릅니다/);
  assert.ok(!s.rows(erpActivity).some(r=>r.note?.includes("현장 사진 열람")));
});

test("선택한 계정에 사본을 예약할 수 없으면 완료 보고서에 확인 필요 상태를 남긴다",async()=>{
  const s=setup();
  await s.srv.start(s.v,s.member);
  await s.srv.save(s.v,s.member,s.input());
  const id=await s.srv.freeze(s.v,s.member,{...s.finish(),connectionId:randomUUID()});
  const info=await s.srv.info(s.v,s.member);
  assert.ok(info.history[0].hash);
  assert.deepEqual(info.drive,[{reportId:id,state:"review",errorClass:"destination"}]);
});

test("같은 키 동시 업로드는 한 사진을 반환하고 저장된 바이트를 보존한다",async()=>{
  const s=setup(),p={kind:"visit" as const,id:s.v},m=s.meta(),j=jpeg();
  await s.srv.start(s.v,s.member);
  const [a,b]=await Promise.all([s.photos.upload(p,s.member,m,j,j),s.photos.upload(p,s.member,m,j,j)]);
  assert.equal(a.id,b.id);
  assert.equal(s.rows(fieldPhotos).length,1);
  assert.equal(s.rows(fieldPhotos)[0].state,"ready");
  assert.equal(s.blobs.size,2);
});

test("요청 사진 네 장을 동시에 올리면 세 장만 보관하고 다른 현장 요청에서 읽을 수 없다",async()=>{
  const s=setup(),id=randomUUID(),otherId=randomUUID(),parent={kind:"request" as const,id},j=jpeg();
  s.rows(serviceRequests).push({id,siteId:s.site,assignedTo:s.member,createdBy:s.member,state:"received"},
    {id:otherId,siteId:randomUUID(),assignedTo:s.member,createdBy:s.member,state:"received"});
  const attempts=await Promise.allSettled(Array.from({length:4},()=>s.photos.upload(parent,s.member,s.meta(),j,j)));
  assert.equal(attempts.filter(r=>r.status==="fulfilled").length,3);
  const stored=s.rows(fieldPhotos);assert.equal(stored.length,3);assert.ok(stored.every(p=>p.requestId===id&&p.state==="ready"));
  await assert.rejects(s.photos.stream({kind:"request",id:otherId},s.member,stored[0].id,true));
});
