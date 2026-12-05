import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { PDFDocument } from "pdf-lib";
import { signFixture } from "./test-helpers/sign-fixture";
import {
  erpActivity,
  erpApprovals,
  erpOpportunities,
  erpQuoteFiles,
  erpStaff,
  erpTasks,
  signContracts,
  signDeliveries,
  signEvents,
  signEvidence,
  signRequests,
} from "../../shared/erp-schema";
import { sha256 } from "./quote-pdf";
import { signatureInk } from "./sign-pdf";
import { mailContent, smtpFailure } from "./sign-mail";
import { quoteReadRow, type SignatureBox } from "../../shared/erp-quotes";

const conn = { ip: "127.0.0.1", device: "시험 브라우저" };
async function assertBoxInk(dir: string, box: SignatureBox, before: Buffer, after: Buffer) {
  async function count(pdf: Buffer) {
    const original = await PDFDocument.load(pdf);
    const page = original.getPage(box.page), top = page.getHeight() - box.y - box.height;

    const path = join(dir, "in.pdf");
    writeFileSync(path, pdf);
    execFileSync("pdftoppm", [
      "-f",
      String(box.page + 1),
      "-l",
      String(box.page + 1),
      "-singlefile",
      "-r",
      "144",
      "-gray",
      "-x",
      String(Math.ceil((box.x + 2) * 2)),
      "-y",
      String(Math.ceil((top + 2) * 2)),
      "-W",
      String(Math.floor((box.width - 4) * 2)),
      "-H",
      String(Math.floor((box.height - 4) * 2)),
      path,
      join(dir, "crop"),
    ]);
    return readFileSync(join(dir, "crop.pgm")).filter((v) => v < 150).length;
  }
  assert.ok(await count(after) > (await count(before)) + 20, "완료본 서명 칸에 서명의 획이 있어야 합니다.");
}
test("지정 대표·DM 위치·버전 검증과 자기 재확인, 결정 재시도에 초대 한 건", async () => {
  const s = await signFixture();
  const approval = await s.request("manual", s.owner), args = { expectedVersion: 1 };
  await assert.rejects(s.service.decision(approval, s.member, "approve", args), { status: 403 });
  await assert.rejects(s.service.decision(approval, randomUUID(), "approve", args), { status: 403 });
  await assert.rejects(s.service.decision(approval, s.owner, "approve", { ...args, reconfirmed: true }), {
    status: 400,
  });
  await assert.rejects(s.service.decision(approval, s.owner, "approve", { ...args, reason: "재확인" }), {
    status: 400,
  });
  const click = { slackUserId: "U12345678", team: "T1", channel: "D2", ts: "3", expectedVersion: 1 };
  const row = s.rows(erpApprovals)[0];
  Object.assign(row, {
    slackRecipientId: click.slackUserId,
    slackTeamId: click.team,
    slackDmChannel: "D3",
    slackDmTs: click.ts,
  });
  await assert.rejects(s.service.decision(approval, s.owner, "inspect", args, click), { status: 403 });
  row.slackDmChannel = click.channel;
  assert.match(
    (await s.service.decision(approval, s.owner, "inspect", args, click)).quote,
    /customer@example.invalid/,
  );
  for (let n = 0; n < 2; n++) {
    await s.service.decision(approval, s.owner, "approve", {
      ...args,
      reason: "조건과 수신처 확인",
      reconfirmed: true,
    }, click);
  }
  assert.equal(s.rows(signRequests).length, 1);
  assert.equal(s.rows(erpApprovals)[0].decisionVia, "slack");
  const inv = s.rows(signRequests)[0].id;
  await assert.rejects(s.service.issue(inv, s.member, "manual"), { status: 403 });
  const { link } = await s.service.issue(inv, s.owner, "manual");
  assert.match(link!, /^https:\/\/simda\.kr\/sign#[\w-]{43}$/);
  assert.equal(s.rows(signRequests)[0].tokenHash, sha256(link!.split("#")[1]));
  await assert.rejects(s.service.issue(inv, s.owner, "manual"), { status: 410 });
  assert.equal(s.rows(erpOpportunities)[0].stage, "consult");
  await s.service.manualDone(inv, s.owner);
  assert.equal(s.rows(erpOpportunities)[0].stage, "sent");
  assert.equal(s.messages.length, 0);
});
test("재발송·구판·회수·유효기간은 열린 세션에도 적용하고 만료·거절 후속 일은 한 번만 기록한다", async () => {
  const s = await signFixture(), first = await s.manual(), v = await s.service.view(first.token, conn);
  const next = await s.manual();
  await assert.rejects(s.service.view(first.token, conn), { status: 410 });
  await assert.rejects(s.service.file(v.id, v.viewId, false), { status: 410 });
  const second = await s.service.view(next.token, conn);
  await s.quotes.fork(s.id, s.member, s.first);
  assert.equal((await s.quotes.toolRows(undefined, 0, 20)).items[0].signingStatus, "서명 요청 전");
  await assert.rejects(s.service.submit(next.invite, second.viewId, s.signer, conn), { status: 410 });
  const fresh = await signFixture(), inv = await fresh.manual();
  fresh.time(7 * 86400000);
  await assert.rejects(fresh.service.view(inv.token, conn), { status: 410 });
  await fresh.service.maintain();
  await fresh.service.maintain();
  assert.equal(fresh.rows(signRequests)[0].state, "expired");
  assert.equal(fresh.rows(erpTasks).length, 1);
});
test("원본·완료본을 재계산하고 동시 서명·거절·재발송 중 한 계약만 성립한다", async () => {
  const s = await signFixture(), inv = await s.manual(), v = await s.service.view(inv.token, conn);
  const old = s.rows(erpQuoteFiles)[0].pdf;
  s.rows(erpQuoteFiles)[0].pdf = Buffer.from("변경");
  await assert.rejects(s.service.file(v.id, v.viewId, false), { status: 409 });
  await assert.rejects(s.service.submit(v.id, v.viewId, s.signer, conn), { status: 409 });
  assert.equal(s.rows(signEvidence).length, 0);
  s.rows(erpQuoteFiles)[0].pdf = old;
  const pending = await s.request();
  const results = await Promise.allSettled([
    s.service.submit(v.id, v.viewId, s.signer, conn),
    s.service.decline(v.id, "조건 조정 요청"),
    s.service.decision(pending, s.owner, "approve", { expectedVersion: 1 }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "rejected"]);
  assert.equal(s.rows(signContracts).length, 1);
  assert.equal(s.rows(erpOpportunities)[0].stage, "signed");
  const pdf = await s.service.file(v.id, v.viewId, true);
  assert.equal(sha256(pdf), s.rows(signEvidence)[0].completedHash);
  assert.ok(s.rows(erpActivity).some((x) => x.note?.includes(sha256(pdf))));
  await assert.rejects(s.service.file(v.id, randomUUID(), true), { status: 410 });
  assert.equal(s.rows(signEvidence)[0].typed, s.signer.name);
  const text = execFileSync("pdftotext", ["-layout", "-", "-"], { input: pdf, encoding: "utf8" });
  for (
    const match of [
      /이정원/,
      /시설팀장/,
      /시험 브라우저/,
      /127\.0\.0\.1/,
      /원본 SHA-256/,
      /수동 전달 링크/,
      /개인정보-1/,
    ]
  ) assert.match(text, match);
  assert.doesNotMatch(text, new RegExp(sha256(pdf)));
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 2);
  s.rows(erpQuoteFiles).find((x) => x.kind === "signed")!.pdf = Buffer.from("변경");
  await assert.rejects(s.service.staffFile(v.id, s.owner), { status: 409 });
});
test("SMTP 요청은 링크만, 완료는 양쪽 개별 첨부·해시, 접수 불명은 재발송하지 않는다", async () => {
  const s = await signFixture(true, async (m) => m.purpose === "signed_company" ? "review" : "accepted"),
    a = await s.request("smtp");
  await s.service.decision(a, s.owner, "approve", { expectedVersion: 1 });
  const invitation = s.messages[0];
  assert.equal(s.rows(erpOpportunities)[0].stage, "sent");
  assert.ok(!mailContent(invitation, "sign@simda.kr").attachments);
  const v = await s.service.view(invitation.link!.split("#")[1], conn);
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  assert.equal(s.messages.length, 1);
  await s.service.dispatchCompleted(v.id);
  await s.service.sendCompleted(v.id, "signed_company", s.owner);
  assert.equal(s.messages.length, 3);
  assert.equal(new Set(s.messages.map((m) => m.messageId)).size, 3);
  for (const m of s.messages.slice(1)) {
    const email = mailContent(m, "sign@simda.kr");
    assert.equal(email.attachments?.length, 1);
    assert.ok(email.text.includes(sha256(m.pdf!)));
    assert.equal(email.replyTo.address, m.snapshot.replyTo);
  }
  assert.deepEqual(s.rows(signDeliveries).map((r) => r.state), ["accepted", "accepted", "review"]);
});
test("거절이 먼저면 서명할 수 없고, 잘못된 입력·빈 그림은 증거로 저장하지 않는다", async () => {
  const s = await signFixture(), inv = await s.manual(), v = await s.service.view(inv.token, conn);
  for (
    const change of [{ consent: false }, { privacyVersion: "옛 문안" }, {
      signature: { method: "typed", text: "다른 이름" },
    }, { signature: { method: "draw", png: "AA==", strokes: 1 } }]
  ) {
    await assert.rejects(s.service.submit(inv.invite, v.viewId, { ...s.signer, ...change }, conn));
  }
  await s.service.decline(v.id, "기타");
  await assert.rejects(s.service.submit(v.id, v.viewId, s.signer, conn), { status: 410 });
  assert.equal(s.rows(signEvidence).length, 0);
  assert.equal(s.rows(erpTasks).length, 1);
});
test("캔버스 PNG를 디코딩하고 손 서명을 원본 서명란과 증명 쪽에 그린다", async (t) => {
  function chunk(name: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(name), data]), l = Buffer.alloc(4), c = Buffer.alloc(4);
    l.writeUInt32BE(data.length);
    c.writeUInt32BE(crc32(body));
    return Buffer.concat([l, body, c]);
  }
  const width = 50, h = 30, header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 6;
  const raw = Buffer.alloc((1 + width * 4) * h);
  const encode = () =>
    Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
  assert.throws(() => signatureInk(encode()), { status: 400 });
  for (let x = 1; x < 48; x++) {
    for (let dy = 0; dy < 3; dy++) raw[(5 + (x % 15) + dy) * (width * 4 + 1) + 1 + x * 4 + 3] = 255;
  }
  const png = encode(), s = await signFixture(), inv = await s.manual(), v = await s.service.view(inv.token, conn);
  await s.service.submit(v.id, v.viewId, { ...s.signer, signature: { method: "draw", png, strokes: 1 } }, conn);
  assert.ok(s.rows(signEvidence)[0].signaturePng);
  const pdf = await s.service.staffFile(v.id, s.owner);
  const dir = mkdtempSync(join(tmpdir(), "sign-ink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = s.rows(erpQuoteFiles)[0];
  await assertBoxInk(dir, original.signatureBox, original.pdf, pdf);
  const path = join(dir, "signed.pdf");
  writeFileSync(path, pdf);
  const images = execFileSync("pdfimages", ["-list", path], { encoding: "utf8" });
  assert.match(images, /^\s*1\s+\d+\s+image/m);
  assert.match(images, /^\s*2\s+\d+\s+image/m);
  assert.equal(s.rows(signEvents).filter((r) => r.event === "viewed").length, 1);
});
test("명시된 미접수만 개별 재시도하고 ENOAUTH·접수 후 연결 유실을 구분한다", async () => {
  assert.equal(smtpFailure({ code: "ENOAUTH" }), "failed");
  assert.equal(smtpFailure({ responseCode: 450, code:"EENVELOPE" }), "review");
  assert.equal(smtpFailure({ responseCode: 550 }), "failed");
  assert.equal(smtpFailure({ code: "ECONNECTION" }), "review");
  assert.equal(smtpFailure({ code: "ETIMEDOUT" }), "review");
  let fail = true;
  const s = await signFixture(true, async (m) => m.purpose === "signed_company" && fail ? "failed" : "accepted");
  const inv = await s.manual(), v = await s.service.view(inv.token, conn);
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  await s.service.dispatchCompleted(v.id);
  assert.equal(s.rows(signDeliveries).find((d) => d.purpose === "signed_company")!.state, "failed");
  fail = false;
  await assert.rejects(s.service.sendCompleted(v.id, "signed_company", s.member), { status: 403 });
  await Promise.all([
    s.service.sendCompleted(v.id, "signed_company", s.owner),
    s.service.sendCompleted(v.id, "signed_company", s.owner),
  ]);
  assert.equal(s.messages.filter((m) => m.purpose === "signed_customer").length, 1);
  assert.equal(s.messages.filter((m) => m.purpose === "signed_company").length, 2);
  assert.equal(s.rows(signDeliveries).find((d) => d.purpose === "signed_company")!.state, "accepted");
});
test("거절은 더 늦게 요청한 재발송 결재를 보존하고, 견적 읽기 도구에는 상태만 전달한다", async () => {
  const s = await signFixture(), inv = await s.manual(), stale = await s.request();
  const v = await s.service.view(inv.token, conn);
  await s.service.decline(v.id, "기관 지정 절차 필요");
  assert.equal(s.rows(erpApprovals).find((row) => row.id === stale)!.state, "pending");
  await s.service.withdraw(stale, s.member);
  const page = await s.quotes.toolRows(undefined, 0, 20);
  assert.equal(page.items[0].signingStatus, "거절");
  assert.doesNotMatch(JSON.stringify(page), /customer@|127\.0\.0\.1|기관 지정 절차|\/sign#|시험 브라우저/);
});
test("타자 서명은 완료본 원본 서명란에 실제로 그려진다", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "signed-pixels-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = await signFixture(), inv = await s.manual(), v = await s.service.view(inv.token, conn);
  const { signatureBox: box, pdf: before } = s.rows(erpQuoteFiles)[0];
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  await assertBoxInk(dir, box, before, await s.service.file(v.id, v.viewId, true));
});
test("승인 요청의 회신 담당 주소를 고정하고 같은 요청 키로 다른 주소를 제출하면 거절한다", async () => {
  const s = await signFixture(true), requestKey = randomUUID();
  const cmd = { ...s.first, mode: "smtp" as const, requestKey, replyTo: "staff@example.invalid" };
  const approval = await s.service.request(s.id, s.member, cmd);
  assert.equal(
    quoteReadRow.parse((await s.quotes.toolRows(undefined, 0, 20)).items[0]).signingStatus,
    "발송 승인 대기",
  );
  await assert.rejects(s.service.request(s.id, s.member, { ...cmd, replyTo: "other@example.invalid" }), {
    status: 409,
  });
  await s.service.decision(approval.id, s.owner, "approve", { expectedVersion: 1 });
  assert.equal(mailContent(s.messages[0], "sign@simda.kr").replyTo.address, cmd.replyTo);
});
test("고객 완료본은 서명 후 10분, 직원 열람은 계약 담당자·대표에게 한정한다", async () => {
  const s = await signFixture(), inv = await s.manual(), v = await s.service.view(inv.token, conn);
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  const other = randomUUID();
  s.rows(erpStaff).push({ id: other, role: "member", active: true, name: "다른 직원" });
  await assert.rejects(s.service.staffFile(v.id, other), { status: 403 });
  s.time(600000);
  await assert.rejects(s.service.file(v.id, v.viewId, true), { status: 410 });
  await assert.rejects(s.service.submit(v.id, v.viewId, s.signer, conn), { status: 410 });
  assert.equal(sha256(await s.service.staffFile(v.id, s.member)), s.rows(signEvidence)[0].completedHash);
});
test("운영 SQL의 1B·1C 결재 허용 목록, 다섯 표의 RLS·권한과 증거 불변 조건", () => {
  const sql = readFileSync(new URL("../../docs/erp/PHASE2A-03.sql", import.meta.url), "utf8");
  for (const kind of ["tax_invoice_issue", "payple_withdrawal", "quote_send"]) {
    assert.ok(sql.includes("kind='" + kind + "'"));
  }
  assert.ok(
    sql.indexOf("VALIDATE CONSTRAINT erp_approval_request_v3") <
      sql.indexOf("DROP CONSTRAINT erp_approval_request_v2"),
  );
  for (
    const table of [
      "erp_sign_requests",
      "erp_sign_events",
      "erp_signature_evidence",
      "erp_contracts",
      "erp_quote_deliveries",
    ]
  ) {
    assert.ok(sql.includes("ALTER TABLE public." + table + " ENABLE ROW LEVEL SECURITY"));
    assert.ok(sql.includes("REVOKE ALL ON TABLE public." + table + " FROM PUBLIC,anon,authenticated"));
  }
  assert.match(sql, /UNIQUE\(request_id,purpose\)/);
  assert.match(sql, /expires_at <= created_at \+ interval '168 hours'/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON public.erp_signature_evidence/);
  assert.match(sql, /has_any_column_privilege/);
  assert.match(sql, /pg_get_userbyid\(relowner\)='simda_app'/);
});
test("7일 지난 열린 초대를 먼저 닫고 옛 만료 점검이 같은 판의 새 발송 결재를 보존한다", async () => {
  for (const requestedAfterExpiry of [false, true]) {
    const s = await signFixture(), first = await s.manual();
    s.time((requestedAfterExpiry ? 8 : 3) * 86400000);
    const newer = await s.request();
    if (!requestedAfterExpiry) s.time(5 * 86400000);
    else assert.equal(s.rows(signRequests)[0].state, "expired");
    await s.service.maintain();
    assert.equal(s.rows(signRequests).find((r) => r.id === first.invite)!.state, "expired");
    assert.equal(s.rows(erpApprovals).find((r) => r.id === newer)!.state, "pending");
    await s.service.decision(newer, s.owner, "approve", { expectedVersion: 1 });
    assert.equal(s.rows(signRequests).filter((r) => r.state === "preparing").length, 1);
  }
});
test("기회 실패·재상담·보관과 거래처 보관은 열린 초대와 대기 결재를 함께 닫는다", async () => {
  const { DrizzleErpStore } = await import("./store");
  for (const action of ["lost", "consult", "archive", "client"] as const) {
    const s = await signFixture(), inv = await s.manual(), store = new DrizzleErpStore(s.db);
    await s.service.manualDone(inv.invite, s.owner);
    const opened = await s.service.view(inv.token, conn),
      pending = await s.request(),
      row = s.rows(erpOpportunities)[0];
    if (action === "client") await store.archiveRecord("client", row.clientId, true, s.owner);
    else if (action === "archive") await store.crm.archive(s.op, s.member, row.version, true);
    else {
      await assert.rejects(store.crm.move(s.op, s.member, { stage: action, expectedVersion: row.version }), {
        status: 400,
      });
      await store.crm.move(s.op, s.member, {
        stage: action,
        expectedVersion: row.version,
        reason: "상담 결과 확인",
      });
    }
    assert.equal(s.rows(signRequests)[0].state, "revoked");
    assert.equal(s.rows(erpApprovals).find((r) => r.id === pending)!.state, "closed");
    await assert.rejects(s.service.view(inv.token, conn), { status: 410 });
    await assert.rejects(s.service.submit(opened.id, opened.viewId, s.signer, conn), { status: 410 });
  }
  const s = await signFixture(), inv = await s.manual();
  s.rows(erpOpportunities)[0].stage = "lost";
  await assert.rejects(s.service.view(inv.token, conn), { status: 410 });
});
test("전자서명 약정 없는 고정 판은 새 판을 요구한다", async () => {
  const s = await signFixture(), { erpQuoteRevisions } = await import("../../shared/erp-schema");
  s.rows(erpQuoteRevisions)[0].terms.templateVersion = "견적-1";
  await assert.rejects(s.request(), (e) => e instanceof Error && e.message.includes("새 견적 판"));
  assert.equal(s.rows(erpApprovals).length, 0);
  await s.quotes.fork(s.id, s.member, s.first);
  assert.equal(s.rows(erpQuoteRevisions)[1].terms.templateVersion, "견적-2");
});
test("승인한 SMTP 초대 발급 커밋 실패 후 같은 결정 재시도가 초대를 한 번만 송달한다", async () => {
  const s = await signFixture(true), a = await s.request("smtp");
  s.failCommitWhen((rows) => rows.erp_sign_requests.some((r) => r.state === "open"));
  await assert.rejects(s.service.decision(a, s.owner, "approve", { expectedVersion: 1 }), /커밋 실패/);
  assert.equal(s.rows(signRequests)[0].state, "preparing");
  assert.equal(s.messages.length, 0);
  await Promise.all([1, 2].map(() => s.service.decision(a, s.owner, "approve", { expectedVersion: 1 })));
  assert.equal(s.messages.length, 1);
  assert.equal(s.rows(signRequests).length, 1);
});
test("완료 증명서는 승인 시점 직원명, 이전 종료 초대, 모든 열람과 거절의 접속 기록을 보존한다", async () => {
  const s = await signFixture(), old = await s.manual();
  await s.service.decline(old.invite, "기관 지정 절차 필요", conn);
  assert.deepEqual(s.rows(signEvents).filter((r) => r.event === "declined").map((r) => [r.ip, r.device]), [[
    conn.ip,
    conn.device,
  ]]);
  const approval = await s.request();
  s.rows(erpStaff).find((r) => r.id === s.member)!.name = "김요청";
  s.rows(erpStaff).find((r) => r.id === s.owner)!.name = "박승인";
  await s.service.decision(approval, s.owner, "approve", { expectedVersion: 1 });
  const invite = s.rows(signRequests).find((r) => r.approvalId === approval)!.id;
  const token = (await s.service.issue(invite, s.owner, "manual")).link!.split("#")[1];
  s.rows(erpStaff).forEach((r) => r.name = "바뀐이름");
  await s.service.view(token, { ip: "192.0.2.1", device: "첫 기기" });
  s.time(60000);
  const v = await s.service.view(token, { ip: "192.0.2.2", device: "마지막 기기" });
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  const activity = () =>
    s.rows(erpActivity).filter((row) => row.action === "read" && row.note?.includes("완료본 열람"));
  const before = activity().length;
  await assert.rejects(s.service.staffFile(v.id, randomUUID()));
  assert.equal(activity().length, before);
  const pdf = await s.service.staffFile(v.id, s.member),
    proof = execFileSync("pdftotext", ["-layout", "-", "-"], { input: pdf, encoding: "utf8" }).replace(
      /\s+/g,
      " ",
    );
  for (
    const label of [
      "김요청",
      "박승인",
      "열람 2회",
      "첫 열람",
      "마지막 열람",
      "첫 기기",
      "마지막 기기",
      "192.0.2.1",
      "192.0.2.2",
      "이전 종료 초대",
      "거절",
    ]
  ) assert.ok(proof.includes(label), label);
  for (const privateId of [s.member, s.owner, "바뀐이름"]) assert.ok(!proof.includes(privateId));
  assert.equal(activity()[before].staffId, s.member);
});
test("접수 불명 완료 메일은 대표의 해당 시도 미수신 확인으로만 같은 Message-ID를 재사용한다", async (t) => {
  let acknowledged = false;
  const s = await signFixture(
    true,
    async (m) => m.purpose === "signed_customer" && !acknowledged ? "review" : "accepted",
  );
  const inv = await s.manual(), v = await s.service.view(inv.token, conn);
  await s.service.submit(v.id, v.viewId, s.signer, conn);
  assert.ok(s.rows(signDeliveries).filter((r) => r.purpose !== "invitation").every((r) => r.state === "pending"));
  assert.equal(s.messages.length, 0);
  const warn = t.mock.method(console, "warn", () => {});
  s.rows(signDeliveries).unshift({
    id: "00000000-0000-4000-8000-000000000001",
    requestId: randomUUID(),
    purpose: "signed_customer",
    mode: "smtp",
    state: "pending",
  });
  await s.service.maintain();
  assert.equal(s.messages.length, 2);
  assert.deepEqual(warn.mock.calls[0].arguments, ["[서명 송달 점검]", { name: "ErpStoreError" }]);
  acknowledged = true;
  await assert.rejects(s.service.sendCompleted(v.id, "signed_customer", s.member, 1), { status: 403 });
  await assert.rejects(s.service.sendCompleted(v.id, "signed_customer", s.owner, 2), { status: 409 });
  await s.service.sendCompleted(v.id, "signed_customer", s.owner, 1);
  await assert.rejects(s.service.sendCompleted(v.id, "signed_customer", s.owner, 1), { status: 409 });
  const sent = s.messages.filter((m) => m.purpose === "signed_customer");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].messageId, sent[1].messageId);
  assert.ok(s.rows(erpActivity).some((r) => r.staffId === s.owner && r.note?.includes("미수신 확인")));
});
