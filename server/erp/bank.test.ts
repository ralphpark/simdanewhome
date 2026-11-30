import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import ExcelJS from "exceljs";
import { bankInput, type BankInput } from "../../shared/erp-bank";
import { BankImports, type BankActor, type RunBank, type Review, type SavedRow } from "./bank-import";
import { digest, maskBankText, parseBankFile } from "./bank-parser";

const owner: BankActor = { role: "owner", id: "fixture-owner" };
const member: BankActor = { role: "member", id: "fixture-member" };
const header = "거래일시,입금액,출금액,거래후잔액,입금자명,적요";
const deposit = '2099-04-08 10:30:05,"1,173",,3021,가상모형가,"시험, 자료"';
const withdrawal = "2099-04-09 09:00:01,,-191,2830,가상모형나,가상 비용";
const nextDeposit = "2099-04-10 08:23:45,37,,2867,가상모형다,가상 수입";
const csv = (...rows: string[]) => [header, ...rows].join("\r\n");
const input = (content: string, more: Partial<BankInput> = {}): BankInput =>
  bankInput.parse({ alias: "주거래", kind: "paste", content, requestKey: randomUUID(), ...more });

function memory() {
  const rows: SavedRow[] = [];
  const periods:{from:string;to:string}[]=[];
  const batches = new Map<string, { id: string; submittedBy: string }>();
  const receipts = new Map<string, { staffId: string; inputDigest: string; resultIds: string[] }>();
  const reviews = new Map<string, Review>();
  const batchActors = new Map<string, string>();
  let clock = 1800000000000;
  const run: RunBank = async (actor, alias, _key, _write, work) =>
    work({
      review: async (id) => reviews.get(id),
      pending: async (alias, hash) =>
        Array.from(reviews.values()).find(
          (r) => r.accountAlias === alias && r.sourceSha256 === hash && r.status === "pending"
        ),
      enqueue: async (r) => {
        reviews.set(r.id, { ...r, status: "pending", decidedBy: null, decisionDigest: null, importId: null });
      },
      finish: async (id, status, importId, decisionDigest) => {
        Object.assign(reviews.get(id)!, { status, importId, decisionDigest, decidedBy: actor.id, snapshot: null });
      },
      previous: async (key) => receipts.get(key),
      batch: async (account, hash) => batches.get(account + hash),
      captureLedger:async(_alias,first,last)=>{
        const key=(r:{tradedOn:string;tradedTime:string|null})=>r.tradedOn+" "+(r.tradedTime??"");
        const sorted=[...rows].sort((a,b)=>key(a).localeCompare(key(b)));
        return {prior:sorted.filter(r=>key(r)<key(first)).reverse().slice(0,2),within:sorted.filter(r=>key(r)>=key(first) && key(r)<=key(last))};
      },
      sheetPeriods: async () => periods,
      candidates: async (_account, dates) => rows.filter((r) => dates.includes(r.tradedOn)),
      insert: async (source, parsed, plan, submission) => {
        const id = randomUUID();
        if(source.kind==="xlsx" || source.kind==="csv") periods.push({from:plan.preview.period[0],to:plan.preview.period[1]});
        batches.set(source.alias + parsed.hash, { id, submittedBy: submission.staffId });
        batchActors.set(id, actor.id);
        rows.push(...plan.inserts.map((r) => ({ ...r, id: randomUUID() })));
        return id;
      },
      receipt: async (key, inputDigest, id) => {
        receipts.set(key, { staffId: actor.id, inputDigest, resultIds: [id] });
      },
    });
  const service = new BankImports(
    run,
    () => "synthetic-test-only",
    () => clock
  );
  async function save(source: BankInput, actor = owner) {
    const p = await service.preview(actor, source, "session");
    assert.ok(p.token, p.issues.join("; "));
    return service.confirm(actor, source, "session", p.token);
  }
  return {
    rows,
    reviews,
    batchActors,
    receipts,
    batches,
    service,
    save,
    advance() {
      clock += 600001;
    },
  };
}

test("국민은행 형식 CSV에서 머리글을 찾고 부호와 인용값·빈 줄·소계를 처리한다", async () => {
  const parsed = await parseBankFile(
    input(["가상 기업 거래내역", csv(deposit, "", withdrawal, "소계 (2건),1173,191,,,")].join("\n"))
  );
  assert.equal(parsed.headerRow, 2);
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.chain, "ok");
  assert.deepEqual(
    parsed.rows.map((r) => [r.sourceRow, r.direction, r.amount, r.balanceAfter]),
    [
      [3, "in", 1173, 3021],
      [5, "out", 191, 2830],
    ]
  );
  assert.equal(parsed.rows[0].memoMasked, "시험, 자료");
  assert.equal((await parseBankFile(input(csv(withdrawal, deposit)))).chain, "ok");
});
test("XLSX에서 실제 날짜 셀·열 순서·최신순 잔액·자료 바이트를 읽는다", async () => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("가상 거래표");
  sheet.addRows([
    ["적요", "잔액", "거래금액", "거래일시"],
    ["가상 지급", 2830, -191, new Date("2099-04-09T09:00:01Z")],
    ["가상 수납", 3021, 1173, new Date("2099-04-08T10:30:05Z")],
  ]);
  sheet.getCell("D2").numFmt = "yyyy-mm-dd hh:mm:ss";
  sheet.getCell("D3").numFmt = "yyyy-mm-dd hh:mm:ss";
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const parsed = await parseBankFile(input(bytes.toString("base64"), { kind: "xlsx" }));
  assert.equal(parsed.hash, digest(bytes));
  assert.deepEqual(parsed.issues, []);
  assert.equal(parsed.chain, "ok");
  assert.equal(parsed.rows[0].direction, "out");
  assert.equal(parsed.rows[1].tradedTime, "10:30:05");
  assert.equal(parsed.rows[1].tradedOn, "2099-04-08");
});
test("TSV의 모르는 제목은 수동 대응한 뒤에만 처리하고 중복 열 지정은 거절한다", async () => {
  const source = input("처리일\t임의금액\t적요\n2099.4.8\t+173\t가상 입금");
  const first = await parseBankFile(source);
  assert.ok(first.issues.length);
  assert.equal(first.rows.length, 0);
  const mapped = await parseBankFile({ ...source, mapping: { date: 0, signed: 1, memo: 2 } });
  assert.deepEqual(mapped.issues, []);
  assert.equal(mapped.rows[0].tradedTime, null);
  assert.equal(mapped.rows[0].amount, 173);
  assert.ok((await parseBankFile({ ...source, mapping: { date: 0, signed: 0 } })).issues.length);
  assert.ok((await parseBankFile(input("날짜,입금액,추가자료\n2099-04-08,173,기타"))).issues.length);
});
test("입금자명과 적요에서 가상 계좌 패턴을 가리고 자료 머리말은 버린다", async () => {
  const raw = "００００００－００－００００００";
  const source = input(
    "가상 표 " + raw + "\n날짜,입금액,입금자명,메모\n2099-04-08,173,가상 " + raw + ",타인 0000 0000 0000"
  );
  const result = await parseBankFile(source);
  assert.deepEqual(result.issues, []);
  assert.equal(result.rows[0].partyLabel, "가상 [계좌 가림]");
  assert.equal(result.rows[0].memoMasked, "타인 [계좌 가림]");
  assert.equal(maskBankText("비번=가상값"), "[내용 가림]");
  assert.doesNotMatch(JSON.stringify(result), /0000 0000|００００００/);
});
test("미리보기만으로 원장·묶음·변경 요청 저장 0건, 확정 후 동일 요청은 만료 후에도 같은 결과", async () => {
  const db = memory(),
    source = input(csv(deposit, withdrawal));
  const preview = await db.service.preview(owner, source, "session");
  assert.ok(preview.token);
  assert.deepEqual([db.rows.length, db.batches.size, db.receipts.size], [0, 0, 0]);
  const saved = await db.service.confirm(owner, source, "session", preview.token);
  db.advance();
  assert.deepEqual(await db.service.confirm(owner, source, "session", preview.token), saved);
  assert.deepEqual(await db.save({ ...source, requestKey: randomUUID() }), saved);
  assert.deepEqual([db.rows.length, db.batches.size, db.receipts.size], [2, 1, 2]);
});
test("기간이 겹친 파일은 정확한 중복을 제외하고 신규 행만 더한다", async () => {
  const db = memory();
  await db.save(input(csv(deposit, withdrawal)));
  const overlap = input(csv(withdrawal, nextDeposit));
  const p = await db.service.preview(owner, overlap, "session");
  assert.deepEqual(
    p.rows.map((r) => r.status),
    ["duplicate", "new"]
  );
  assert.equal(p.addedIn, 37);
  assert.equal(p.addedOut, 0);
  await db.save(overlap);
  assert.equal(db.rows.length, 3);
});
test("같은 별칭·날짜·방향·금액은 잔액 또는 시각만 달라도 충돌이며 사람이 대조해야 한다", async () => {
  const db = memory();
  await db.save(input(csv(deposit)));
  const changed = input(csv(deposit.replace("3021", "3031")));
  const p = await db.service.preview(owner, changed, "session");
  assert.equal(p.token, undefined);
  assert.equal(p.rows[0].status, "conflict");
  assert.equal(p.rows[0].candidates.length, 1);
  assert.equal(
    (await db.service.preview(owner, input(csv(deposit.replace("10:30:05", "10:30:15"))), "session")).rows[0].status,
    "conflict"
  );
  await db.save({ ...changed, decisions: { 2: "skip" } });
  assert.equal(db.rows.length, 1);
  await db.save(input(csv(deposit.replace("3021", "3041")), { decisions: { 2: "separate" } }));
  assert.equal(db.rows.length, 2);
});
test("확정 직전 원장이 바뀌었거나 요청 키가 재사용된 경우 새 행을 만들지 않는다", async () => {
  const db = memory(),
    a = input(csv(deposit)),
    b = input(csv(deposit.replace("3021", "3031")));
  const preview = await db.service.preview(owner, b, "session");
  assert.ok(preview.token);
  await db.save(a);
  await assert.rejects(db.service.confirm(owner, b, "session", preview.token), { status: 409 });
  await assert.rejects(db.save(input(csv(withdrawal), { requestKey: a.requestKey })), { status: 409 });
  assert.equal(db.rows.length, 1);
});
test("미리보기 토큰은 직원·세션·요청 키·입력·만료 시각을 검증한다", async () => {
  const db = memory(),
    source = input(csv(deposit)),
    p = await db.service.preview(owner, source, "session");
  assert.ok(p.token);
  for (const args of [
    [member, source, "session"],
    [owner, source, "other"],
    [owner, { ...source, requestKey: randomUUID() }, "session"],
    [owner, { ...source, content: csv(withdrawal) }, "session"],
  ] as const)
    await assert.rejects(db.service.confirm(args[0], args[1], args[2], p.token), { status: 409 });
  db.advance();
  await assert.rejects(db.service.confirm(owner, source, "session", p.token), { status: 409 });
  assert.equal(db.rows.length, 0);
});
test("직원 검수에는 입금만 보이며 혼합 자료·잔액 열 우회·다른 직원 자료의 확정을 막는다", async () => {
  const db = memory(),
    mixed = input(csv(deposit, withdrawal));
  const p = await db.service.preview(member, mixed, "session");
  assert.equal(p.needsOwner, true);
  assert.equal(p.token, undefined);
  assert.deepEqual(p.period, ["2099-04-08", "2099-04-08"]);
  assert.equal(p.rows.length, 1);
  assert.ok(!("outgoing" in p));
  assert.ok(!("balanceAfter" in p.rows[0]));
  assert.ok(
    !(await db.service.preview(member, { ...mixed, mapping: { date: 0, incoming: 1, memo: 3 } }, "session")).token
  );
  const pure = input("거래일,입금액\n2099-04-08,1173");
  await db.save(pure, member);
  await assert.rejects(db.service.preview({ ...member, id: "other" }, pure, "session"), { status: 409 });
});
test("잘못된 날짜·부호·동시 입출금 및 잔액 검산 불일치를 확인 전까지 막는다", async () => {
  const db = memory();
  for (const row of [
    deposit.replace("04-08", "02-30"),
    deposit.replace("1,173", "-1,173"),
    deposit.replace(",,3021", ",21,3021"),
  ])
    assert.ok(!(await db.service.preview(owner, input(csv(row)), "session")).token);
  const source = input(csv(deposit, withdrawal.replace("2830", "2831")));
  const preview = await db.service.preview(owner, source, "session");
  assert.equal(preview.chain, "mismatch");
  assert.equal(preview.token, undefined);
  await db.save({ ...source, acceptChain: true });
});
test("같은 자료 안에 반복되는 같은 날·같은 금액은 별개 확인 시 구별 순번을 기록한다", async () => {
  const db = memory(),
    source = input(csv(deposit, deposit));
  const preview = await db.service.preview(owner, source, "session");
  assert.deepEqual(
    preview.rows.map((r) => r.status),
    ["conflict", "conflict"]
  );
  await db.save({ ...source, decisions: { 2: "separate", 3: "separate" }, acceptChain: true });
  assert.deepEqual(
    db.rows.map((r) => r.occurrence),
    [1, 2]
  );
});

test("일부 잔액이 빠져도 검산 가능한 인접 거래의 불일치를 잡는다", async () => {
  const noBalance = nextDeposit.replace("2867", "");
  const ok = await parseBankFile(input(csv(deposit, withdrawal, noBalance)));
  assert.equal(ok.chain, "unknown");
  const bad = await parseBankFile(input(csv(deposit, withdrawal.replace("2830", "2833"), noBalance)));
  assert.equal(bad.chain, "mismatch");
});

test("계좌번호 열을 수동으로 지정해도 금액이나 상대방으로 저장하지 않는다", async () => {
  const source = input("거래일,입금액,상대계좌번호\n2099-04-08,173,000000000000", {
    mapping: { date: 0, incoming: 1, party: 2 },
  });
  const result = await parseBankFile(source);
  assert.equal(result.rows.length, 0);
  assert.match(result.issues.join(" "), /계좌번호/);
});

test("날짜가 있어도 거래일·적요·구분·상대방의 집계 라벨을 원장에서 제외한다", async () => {
  const db = memory(),
    source = input("거래일,입금액,적요\n2099-04-08,173,가상 수납\n2099-04-30,173000,합계");
  await db.save(source);
  assert.deepEqual(
    db.rows.map((r) => r.amount),
    [173]
  );
  for (const label of ["소계", "합계", "총계", "누계", "월계", "일계", "이월", "이월(잔액)", "이월 잔액"]) {
    for (const i of [0, 2, 3, 4]) {
      const cells = ["2099-04-30", "173000", "", "입금", ""];
      cells[i] = label;
      const parsed = await parseBankFile(
        input("거래일,입금액,적요,구분,상대방\n2099-04-08,173,가상 수납,입금,가상업체\n" + cells.join(","))
      );
      assert.deepEqual(parsed.issues, [], label);
      assert.equal(parsed.rows.length, 1, label);
    }
  }
});
test("집계 여부가 불분명한 숫자 반복 또는 불완전한 라벨은 어느 역할에도 저장 토큰을 발급하지 않는다", async () => {
  const db = memory();
  for (const content of [
    "거래일,입금액\n2099-04-08,173\n2099-04-30,173",
    "거래일,입금액,적요\n2099-04-08,173,수납\n2099-04-30,173,월계 추정",
    "거래일,입금액,적요\n2099-04-08,173,173\n2099-04-30,173,173",
    "거래일,입금액,적요\n2099-04-08 10:22:13,173,가상 수납\n2099-04-30,173,",
  ]) {
    for (const actor of [owner, member]) {
      const p = await db.service.preview(actor, input(content), "s");
      assert.ok(p.issues.some((i) => i.includes("3행")));
      assert.equal(p.token, undefined);
      assert.equal(p.reviewToken, undefined);
    }
  }
  assert.equal(db.rows.length, 0);
});
test("모든 제목에 지정 또는 버리기가 있어야 하며 버린 잔고·출금 열은 대표에게 넘어간다", async () => {
  const db = memory(),
    source = input("거래일,입금액,거래후잔고,기타설명,인출예정액\n2099-04-08,173,2300,가상 표시,0", {
      mapping: { date: 0, incoming: 1 },
    });
  for (const discarded of [undefined, [], [2, 3], [2, 3, 3, 4], [1, 2, 3, 4]]) {
    const p = await db.service.preview(member, { ...source, discarded }, "s");
    assert.ok(p.issues.length);
    assert.ok(!p.token && !p.reviewToken);
  }
  const picked = { ...source, discarded: [2, 3, 4] };
  const memberView = await db.service.preview(member, picked, "s");
  assert.deepEqual(memberView.sensitiveDiscarded, [2, 4]);
  assert.ok(memberView.reviewToken);
  assert.equal(memberView.token, undefined);
  const ownerView = await db.service.preview(owner, picked, "s");
  assert.ok(ownerView.token);
  assert.ok(!JSON.stringify(memberView).includes("2300"));
  assert.ok(
    !(await db.service.preview(member, { ...source, mapping: { ...source.mapping, memo: 2 }, discarded: [3, 4] }, "s"))
      .reviewToken
  );
  const harmless = input("거래일,입금액,기타설명\n2099-04-08,173,가상", {
    mapping: { date: 0, incoming: 1 },
    discarded: [2],
  });
  assert.ok((await db.service.preview(member, harmless, "s")).token);
});
test("괄호·가운데점·혼합 구분자 계좌를 가린 뒤 공통 계좌 검사도 통과한다", async () => {
  for (const account of ["000(000)00·000000", "0000・0000(0000)", "０００ㆍ００００－００００"]) {
    const result = await parseBankFile(
      input("거래일,입금액,상대방,적요\n2099-04-08,173," + account + ",환급 " + account)
    );
    assert.deepEqual(result.issues, []);
    assert.match(result.rows[0].partyLabel!, /계좌 가림/);
    assert.match(result.rows[0].memoMasked!, /계좌 가림/);
    assert.doesNotMatch(JSON.stringify(result.rows[0].memoMasked), /000/);
  }
});
test("직원이 넘긴 검수 자료는 가린 행만 보관하고, 대표 확정 시 제출자·확인자를 구분하고 대기 사본을 지운다", async () => {
  const db = memory(),
    raw = input(csv(deposit.replace("시험, 자료", "시험, 000000·00·000000"), withdrawal));
  const p = await db.service.preview(member, raw, "직원 세션");
  assert.ok(p.reviewToken);
  assert.equal(p.token, undefined);
  assert.equal(db.reviews.size, 0);
  await assert.rejects(db.service.confirm(member, raw, "직원 세션", p.reviewToken), { status: 409 });
  await assert.rejects(db.service.submitReview(member, raw, "다른 세션", p.reviewToken), { status: 409 });
  const queued = await db.service.submitReview(member, raw, "직원 세션", p.reviewToken);
  assert.deepEqual(await db.service.submitReview(member, raw, "직원 세션", p.reviewToken), queued);
  assert.equal(queued.status, "pending");
  assert.equal(db.rows.length, 0);
  assert.equal(db.batches.size, 0);
  const snapshot = db.reviews.get(queued.id)?.snapshot;
  assert.ok(snapshot);
  assert.equal(snapshot.rows.length, 2);
  assert.doesNotMatch(JSON.stringify(snapshot), /000000·00·000000|"content":/);
  await assert.rejects(db.service.preview(owner, { ...raw, requestKey: randomUUID() }, "대표 세션"), { status: 409 });
  await assert.rejects(db.service.reviewPreview(member, queued.id, {}, "직원 세션"), { status: 403 });
  const full = await db.service.reviewPreview(owner, queued.id, {}, "대표 세션");
  assert.ok(full.token);
  assert.deepEqual(
    full.rows.map((r) => r.direction),
    ["in", "out"]
  );
  assert.equal(full.rows[1].balanceAfter, 2830);
  await assert.rejects(db.service.approveReview(owner, queued.id, {}, "다른 세션", full.token), { status: 409 });
  const saved = await db.service.approveReview(owner, queued.id, {}, "대표 세션", full.token);
  assert.deepEqual(await db.service.approveReview(owner, queued.id, {}, "대표 세션", full.token), saved);
  assert.equal(db.rows.length, 2);
  assert.equal(db.batchActors.get(saved.id), owner.id);
  assert.equal(Array.from(db.batches.values())[0].submittedBy, member.id);
  assert.equal(db.reviews.get(queued.id)?.snapshot, null);
  assert.equal(db.reviews.get(queued.id)?.status, "approved");
  await assert.rejects(db.service.rejectReview(owner, queued.id), { status: 409 });
});
test("대표 반려는 원장을 쓰지 않고 사본을 제거하며 같은 건의 늦은 확정을 막는다", async () => {
  const db = memory(),
    source = input(csv(deposit));
  const p = await db.service.preview(member, source, "s");
  assert.ok(p.reviewToken);
  const { id } = await db.service.submitReview(member, source, "s", p.reviewToken);
  const opened = await db.service.reviewPreview(owner, id, {}, "s");
  assert.ok(opened.token);
  await assert.rejects(db.service.rejectReview(member, id), { status: 403 });
  await db.service.rejectReview(owner, id);
  await db.service.rejectReview(owner, id);
  assert.equal(db.reviews.get(id)?.status, "rejected");
  assert.equal(db.reviews.get(id)?.snapshot, null);
  await assert.rejects(db.service.approveReview(owner, id, {}, "s", opened.token), { status: 409 });
  assert.equal(db.rows.length, 0);
  assert.equal(db.batches.size, 0);
});
test("대표 검수 중 원장이 변하면 옛 토큰을 거부하고 충돌 결정 후 같은 자료를 다시 미리본다", async () => {
  const db = memory(),
    source = input(csv(deposit));
  const p = await db.service.preview(member, source, "s");
  assert.ok(p.reviewToken);
  const { id } = await db.service.submitReview(member, source, "s", p.reviewToken);
  const first = await db.service.reviewPreview(owner, id, {}, "s");
  assert.ok(first.token);
  await db.save(input(csv(deposit.replace("3021", "3031"))));
  await assert.rejects(db.service.approveReview(owner, id, {}, "s", first.token), { status: 409 });
  assert.equal(db.reviews.get(id)?.status, "pending");
  const updated = await db.service.reviewPreview(owner, id, {}, "s");
  assert.equal(updated.token, undefined);
  assert.equal(updated.rows[0].status, "conflict");
  const choices = { decisions: { 2: "skip" } };
  const decided = await db.service.reviewPreview(owner, id, choices, "s");
  assert.ok(decided.token);
  await db.service.approveReview(owner, id, choices, "s", decided.token);
  assert.equal(db.rows.length, 1);
});

const imageSource = (hash: string) => ({
  source: { kind: "image", fileId: "F123", channel: "C0CN3JYEUHX", team: "T123", sha256: digest(hash) },
  requestKey: randomUUID(),
  expectedPeriod:{from:"2099-04-08",to:"2099-04-09"},
  capture: {
    openingBalance: 1000,
    uncertain: false,
    rows: [
      {
        date: "2099-04-08",
        time: "10:10",
        direction: "in",
        amount: 73,
        balance: 1073,
        party: "가상입금",
        memo: null,
      },
      {
        date: "2099-04-09",
        time: "10:10",
        direction: "out",
        amount: 13,
        balance: 1060,
        party: "가상출금",
        memo: null,
      },
    ],
  },
});
for (const mode of ["잔액 불일치", "시작 잔액 없음", "불확실 OCR", "한 행"]) {
  test("슬랙 캡처 " + mode + "는 대표 원본 대조까지 원장에 저장되지 않는다", async () => {
    const f = memory(), raw = imageSource(mode);
    if (mode === "잔액 불일치") raw.capture.rows[1].balance++;
    if (mode === "시작 잔액 없음") Object.assign(raw.capture, { openingBalance: null });
    if (mode === "불확실 OCR") raw.capture.uncertain = true;
    if (mode === "한 행") raw.capture.rows.pop();
    const p = await f.service.slackPreview(owner, raw, "slack/user");
    assert.ok("ticket" in p && p.ticket);
    assert.equal(p.review, true);
    const pending = await f.service.slackConfirm(owner, p.ticket, "slack/user");
    assert.equal(f.rows.length, 0);
    const review = await f.service.reviewPreview(owner, pending.id, {}, "web");
    assert.equal(review.token, undefined);
    assert.equal(review.capture, true);
    const checked = await f.service.reviewPreview(owner, pending.id, { acceptChain: true }, "web");
    assert.ok(checked.token);
    await f.service.approveReview(owner, pending.id, { acceptChain: true }, "web", checked.token);
    assert.equal(f.rows.length, raw.capture.rows.length);
  });
}
test("직원의 캡처 미리보기에는 출금·잔액이 없고 요청자·역할을 바꾸어 저장할 수 없다", async () => {
  const f = memory(), raw = imageSource("binding");
  const p = await f.service.slackPreview(member, raw, "slack/employee");
  assert.ok("ticket" in p && p.ticket);
  assert.equal(p.review, true);
  assert.equal(p.outgoing, undefined);
  assert.equal(p.rows.length, 1);
  assert.doesNotMatch(JSON.stringify(p), /가상출금|1073|1060/);
  await assert.rejects(f.service.slackConfirm(owner, p.ticket, "slack/employee"), { status: 409 });
  await assert.rejects(f.service.slackConfirm(member, p.ticket, "slack/other"), { status: 409 });
  const r = await f.service.slackConfirm(member, p.ticket, "slack/employee");
  assert.equal(f.rows.length, 0);
  assert.equal(f.reviews.get(r.id)?.snapshot?.source?.fileId, "F123");
});
test("캡처 미리보기 뒤 같은 기간 거래표가 도착하면 재검사하고 겹친 날짜만 제외한다", async () => {
  const f = memory(), raw = imageSource("priority");
  await f.save(input(csv("2099-04-07 10:00:00,19,,1000,가상,시험")));
  const p = await f.service.slackPreview(owner, raw, "slack/user");
  assert.ok("ticket" in p && p.ticket);
  assert.equal(p.review, false);
  await f.save(input(csv(deposit), { kind: "csv" }));
  await assert.rejects(f.service.slackConfirm(owner, p.ticket, "slack/user"), { status: 409 });
  const refreshed = await f.service.slackPreview(owner, raw, "slack/user");
  assert.equal(refreshed.sheetExcluded, 1);
  assert.equal(refreshed.rows.length, 1);
  assert.ok("ticket" in refreshed && refreshed.ticket);
  const result=await f.service.slackConfirm(owner,refreshed.ticket,"slack/user");
  if(refreshed.review){
    const approved=await f.service.reviewPreview(owner,result.id,{acceptChain:true},"web");
    await f.service.approveReview(owner,result.id,{acceptChain:true},"web",approved.token!);
  }
  await f.service.slackConfirm(owner,refreshed.ticket,"slack/user");
  assert.deepEqual(f.rows.map((r)=>r.amount),[19,1173,13]);
});
test("엑셀 기간이 캡처 전체를 덮으면 원장 저장 버튼을 발급하지 않는다", async () => {
  const db = memory(), raw = imageSource("complete overlap");
  await db.save(input(csv(deposit, withdrawal), { kind: "csv" }));
  const p = await db.service.slackPreview(owner, raw, "dm");
  assert.equal(p.sheetExcluded, 2);
  assert.equal(p.rows.length, 0);
  assert.ok(!("ticket" in p));
  assert.equal(db.rows.length, 2);
});
test("같은 날 시각을 뒤집어야만 시작 잔액이 맞는 캡처는 대표 원본 대조가 필요하다",async()=>{
  const f=memory(),raw=imageSource("reverse time");
  raw.capture.openingBalance=1073;
  Object.assign(raw.capture.rows[1],{date:raw.capture.rows[0].date,time:"10:20",amount:73,balance:1000});
  const p=await f.service.slackPreview(owner,raw,"dm");
  assert.equal(p.review,true);assert.equal(f.rows.length,0);
});
for(const kind of ["csv","xlsx"] as const)
test("슬랙 "+kind+" 원본 바이트를 웹 파서로 미리보고 확인한 입금 한 건만 등록한다",async()=>{
  const f=memory(),sheet=new ExcelJS.Workbook();
  const rows=[["거래일","입금액","입금자명"],["2099-05-01",371,"가상입금자"]];
  sheet.addWorksheet("가상거래").addRows(rows);
  const bytes=kind==="csv"?Buffer.from(rows.map(row=>row.join(",")).join("\n")):Buffer.from(await sheet.xlsx.writeBuffer());
  const raw={requestKey:randomUUID(),source:{team:"TABC",channel:"C0CN3JYEUHX",fileId:"FABC",kind,sha256:digest(bytes)},content:bytes.toString("base64")};
  await assert.rejects(f.service.slackPreview(member,{...raw,source:{...raw.source,sha256:"0".repeat(64)}},"dm"),{status:409});
  const p=await f.service.slackPreview(member,raw,"dm");
  assert.equal(p.incoming,371);assert.equal(p.counts.new,1);assert.equal(f.rows.length,0);assert.ok("ticket" in p && p.ticket);
  await f.service.slackConfirm(member,p.ticket,"dm");assert.equal(f.rows.length,1);
});

for(const fault of ["기준 없음","직전 잔액 불일치","기간 없음","날짜 오인식","기준 시각 중복","중간 행 누락"]){
  test("캡처 내부 산식이 맞아도 "+fault+"이면 대표 원본 대조까지 보류한다",async()=>{
    const f=memory(),raw=imageSource(fault);
    if(fault!=="기준 없음") await f.save(input(csv("2099-04-07 09:00:00,31,,"+(fault==="직전 잔액 불일치"?999:1000)+",가상,기준")));
    if(fault==="날짜 오인식") raw.capture.rows[1].date="2099-04-28";
    if(fault==="기간 없음") delete (raw as Partial<typeof raw>).expectedPeriod;
    if(fault==="기준 시각 중복") await f.save(input(csv("2099-04-07 09:00:00,17,,1000,가상,동시각")));
    if(fault==="중간 행 누락") await f.save(input(csv("2099-04-08 14:00:00,18,,1091,가상,중간")));
    const before=f.rows.length,p=await f.service.slackPreview(owner,raw,"dm");
    assert.equal(p.review,true);assert.ok("ticket" in p && p.ticket);
    const pending=await f.service.slackConfirm(owner,p.ticket,"dm");assert.equal(f.rows.length,before);
    assert.equal((await f.service.reviewPreview(owner,pending.id,{},"web")).token,undefined);
    const checked=await f.service.reviewPreview(owner,pending.id,{acceptChain:true},"web");assert.ok(checked.token);
  });
}
test("확정 전에 직전 원장 잔액이 바뀌면 기존 캡처 확인표를 거절한다",async()=>{
  const f=memory(),raw=imageSource("원장 변동");
  await f.save(input(csv("2099-04-08 08:20:00,19,,1000,가상,직전")));
  const p=await f.service.slackPreview(owner,raw,"dm");
  assert.equal(p.review,false);assert.ok("ticket" in p && p.ticket);
  await f.save(input(csv("2099-04-08 08:21:00,11,,1011,가상,추가")));
  await assert.rejects(f.service.slackConfirm(owner,p.ticket,"dm"),{status:409});assert.equal(f.rows.length,2);
  assert.equal((await f.service.slackPreview(owner,raw,"dm")).review,true);
});
