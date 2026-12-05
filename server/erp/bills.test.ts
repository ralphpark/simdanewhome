import assert from "node:assert/strict";
import test from "node:test";
import { getTableColumns } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Client } from "pg";
import * as schema from "../../shared/schema";
import { erpBills, erpApprovals, erpBillIssueAttempts, erpSites } from "../../shared/erp-schema";
import { checkedAmounts } from "./bill-reads";
import { BILL, BILLING_DATA_SOURCE_ID, STATUS } from "./notion-schema";
import { convertBill, formulaWarnings, importedBillStatus } from "./notion-bills";
import { readSource } from "./notion-import";
import { importBills } from "./notion-bill-store";

const sourceId = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002";
const clientPage = "00000000-0000-4000-8000-000000000003", clientId = "00000000-0000-4000-8000-000000000004";
const rich = (s?: string) => ({ rich_text: s ? [{ plain_text: s }] : [] });
const select = (name: string | null) => ({ select: name ? { name } : null });
const properties = {
  합계: { formula: { number: 11006 } }, 부가세: { formula: { number: 1001 } }, 미수금: { formula: { number: 500 } },
  "입금 상태": { formula: { string: "부분 입금" } }, 입금액: { number: 123 }, "입금 기한": { date: null }, 입금일: { date: null },
  "청구 월": { date: { start: "2026-10-31" } }, 담당: { people: [{ id: "사람" }] }, 메모: rich("월말 청구"),
  "입금 내역": { relation: [], has_more: false }, 계약: { relation: [] }, "포함 방문": { relation: [] },
  청구: { title: [{ plain_text: "식물" }, { plain_text: " 관리" }] }, 거래처: { relation: [{ id: clientPage }] },
  품목: rich("식물, 화분\n관리"), 공급가액: { number: 10005 }, "계산서 발행일": { date: { start: "2026-11-30T23:00:00-09:00" } },
  "발행 요청": { checkbox: true }, "발행 상태": select(STATUS.ready), 승인번호: rich(), "발행 오류": rich("수신처 qa@example.com"),
  "볼타 발행키": rich(), "발행 참조번호": rich(), "계산서 업종": select("정기 식물관리"), "계산서 발행": { checkbox: false },
  "청구 번호": { unique_id: { prefix: "B", number: 17 } }
};
const make = (overrides: Record<string, unknown> = {}) => convertBill({
  id: sourceId, last_edited_time: "2026-11-30T00:00:00Z",
  properties: { ...properties, ...overrides }
});

test("청구 27칸, 작성일의 원래 달력 날짜, 한 품목, 정제한 오류, 미상 자료를 보존한다", () => {
  assert.equal(Object.keys(properties).length, 27);
  assert.deepEqual(make(), {
    lineItems:[{name:"식물, 화분\n관리",supplyAmount:10005}], memo: "월말 청구", supplyMonth: "2026-10-01", formulas: { total: 11006, tax: 1001, balance: 500, payment: "부분 입금" },
    sourceId, sourceWarnings: [], notionEditedAt: "2026-11-30T00:00:00.000Z", title: "식물 관리", billNo: "B-17",
    notionCustomerIds: [clientPage], itemName: "식물, 화분\n관리", supplyAmount: 10005, writtenOn: "2026-11-30", notionRequested: true,
    notionStatus: STATUS.ready, ntsTransactionId: null, issueError: "수신처 [이메일 제거]", boltaKey: null, notionReference: null,
    boltaReference: null, industry: "정기 식물관리", notionInvoiced: false
  });
  const blank = make({
    청구: { title: [] }, 품목: rich(), 공급가액: { number: null }, 거래처: { relation: [] },
    "계산서 발행일": { date: null }, "발행 상태": select(null), "계산서 업종": select(null), "청구 번호": { number: null }
  });
  for (const key of ["title", "billNo", "itemName", "supplyAmount", "writtenOn", "notionStatus", "industry"] as const) assert.equal(blank[key], null);
  assert.deepEqual(blank.notionCustomerIds, []);
  assert.deepEqual(make({ 거래처: { relation: [{ id: other }, { id: clientPage }] } }).notionCustomerIds, [other, clientPage]);
  assert.throws(() => make({ 거래처: { relation: [], has_more: true } }), /거래처/);
  assert.throws(() => make({ 품목: rich("비밀번호: example") }), /품목/);
  for (const value of [0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => make({ 공급가액: { number: value } }), /공급가액/);
});
test("청구 번호의 모양을 유지하고 해석할 수 없는 수식을 거절한다", () => {
  for (const [value, expected] of [[{ number: 0 }, "0"], [{ formula: { number: 17 } }, "17"], [{ formula: { string: "0007" } }, "0007"],
  [{ unique_id: { prefix: null, number: 15 } }, "15"], [rich(" 구-1 "), "구-1"], [rich(), null]] as const) {
    assert.equal(make({ "청구 번호": value }).billNo, expected);
  }
  assert.throws(() => make({ "청구 번호": { formula: { boolean: true } } }), /청구 번호/);
});
test("청구 원본의 추가·누락 칸을 빈 원본에서도 찾아낸다", async () => {
  const result = await readSource(async method => Response.json(method === "GET" ? {
    properties: { ...Object.fromEntries(Object.entries(properties).filter(([k]) => k !== BILL.approval).map(([k, v]) => [k, { type: Object.keys(v)[0] }])), 추가칸: {} },
  } : { has_more: false, next_cursor: null, results: [] }), BILLING_DATA_SOURCE_ID, "bill");
  assert.deepEqual(result.issues.map(i => i.field), [BILL.approval, "추가칸"]);
});
test("원본 증거 우선순위와 구형 참조 복원을 적용하며 결재·선점 가능한 상태를 만들지 않는다", () => {
  const cases = [
    [{ 승인번호: rich(" 국세청-1 "), "계산서 발행": { checkbox: false }, "발행 상태": select("알 수 없음") }, "issued"],
    [{ "계산서 발행": { checkbox: true } }, "review"], [{ "발행 상태": select(STATUS.complete) }, "review"],
    [{ "발행 상태": select(STATUS.pending) }, "issuing"], [{ "발행 상태": select(STATUS.failed), "발행 참조번호": rich("원래참조") }, "review"],
    [{ "볼타 발행키": rich("원래키") }, "review"], [{ "발행 상태": select(STATUS.failed) }, "failed"],
    [{ "발행 상태": select(null) }, "draft"], [{}, "draft"], [{ "발행 상태": select("기타") }, "review"],
    [{ "계산서 업종": select("미상") }, "review"],
  ] as const;
  for (const [fields, status] of cases) assert.equal(importedBillStatus(make(fields), "test"), status);
  const pending = make({ "발행 상태": select(STATUS.pending) });
  assert.equal(pending.boltaReference, "erp-" + sourceId.replace(/-/g, ""));
  assert.equal(pending.notionReference, null);
  const tracked = make({ "발행 상태": select(null), "발행 참조번호": rich("원래참조") });
  assert.equal(importedBillStatus(tracked, "test"), "issuing");
  assert.equal(importedBillStatus(tracked, null), "review");
  assert.equal(importedBillStatus(pending, null), "review");
  assert.equal(importedBillStatus(make(), null), "draft");
});

test("DB 원 단위 산식과 API 정수 검증이 1·4·5·10,005원, 면세 NULL, 과세유형 미상을 구분한다", () => {
  const expr = (col: typeof erpBills.taxAmount) => new PgDialect().sqlToQuery(col.generated!.as as any).sql;
  assert.match(expr(erpBills.taxAmount), /erp_bill_line_tax/);
  assert.match(expr(erpBills.totalAmount), /erp_bill_line_tax/);
  assert.match(expr(erpBills.legacyTaxAmount), /WHEN tax_type = 'TAXABLE' THEN \(supply_amount \+ 5\) \/ 10 END/);
  assert.match(expr(erpBills.legacyTotalAmount), /WHEN 'TAX_FREE' THEN supply_amount WHEN 'TAXABLE' THEN supply_amount \+ \(supply_amount \+ 5\) \/ 10/);
  for (const [s, t] of [[1, 0], [4, 0], [5, 1], [10005, 1001]]) {
    checkedAmounts({ taxType: "TAXABLE", supplyAmount: s, taxAmount: t, totalAmount: s + t });
    checkedAmounts({ taxType: "TAX_FREE", supplyAmount: s, taxAmount: null, totalAmount: s });
    checkedAmounts({ taxType: null, supplyAmount: s, taxAmount: null, totalAmount: null });
    assert.throws(() => checkedAmounts({ taxType: "TAX_FREE", supplyAmount: s, taxAmount: 0, totalAmount: s }));
  }
  assert.throws(() => checkedAmounts({ taxType: "TAXABLE", supplyAmount: Number.MAX_SAFE_INTEGER, taxAmount: 0, totalAmount: 0 }));
  for (const table of [erpBills, erpApprovals, erpBillIssueAttempts]) assert.equal(getTableConfig(table).enableRLS, true);
  assert.ok(getTableConfig(erpSites).uniqueConstraints.some(c => c.getName() === "erp_sites_id_client_unique"));
});

function recordingDB(existing: Record<string, unknown>[] = [], history: string[] = [], attemptRows: unknown[][] = [], fixture: {
  allocated?: string[]; customers?: string[][]; decisions?: string[]; currentNext?: string; storedMax?: string; failAt?: RegExp;
} = {}) {
  const calls: { text: string; params: unknown[] }[] = [];
  const pg = {
    async query(q: { text: string }, params: unknown[]) {
      calls.push({ text: q.text, params });
      if (fixture.failAt?.test(q.text)) throw new Error("모의 트랜잭션 오류");
      if (q.text.includes("FROM public.erp_bill_number_seq")) return { rows: [{ current_next: fixture.currentNext ?? "1", stored_max: fixture.storedMax ?? null }] };
      if (q.text.includes('from "erp_visit_extras"')) return { rows: (fixture.allocated ?? []).map(id => [id]) };
      if (q.text.includes('from "erp_clients"')) return { rows: fixture.customers ?? [[clientId, clientPage]] };
      if (q.text.includes('from "erp_approvals"')) return { rows: (fixture.decisions ?? []).map(id => [id]) };
      if (q.text.includes('from "erp_bills"')) return { rows: existing.map(row => Object.keys(getTableColumns(erpBills)).map(k => row[k] ?? null)) };
      if (q.text.includes('from "erp_activity"')) return { rows: history.map(id => [id]) };
      if (q.text.includes('from "erp_bill_issue_attempts"')) return { rows: attemptRows };
      return { rows: [] };
    }
  };
  return { calls, db: drizzle(pg as unknown as Client, { schema }) };
}
test("입금 내역·계약·포함 방문의 잘림은 각각 미리보기에 경고하고 실제 이관 전체를 쓰기 전에 중단한다", async () => {
  for (const field of ["입금 내역", "계약", "포함 방문"]) {
    const incomplete = make({ [field]: { relation: [{ id: clientPage }], has_more: true } });
    const rows = [{ ...make(), sourceId: other, billNo: "B-16" }, incomplete];
    const preview = recordingDB();
    const { steps } = await importBills(preview.db, rows, true, null);
    assert.equal(steps.length, 2);
    assert.ok(steps[1].warnings.some(warning => warning.startsWith(field + " · 원본 관계가 잘렸습니다.")));
    assert.ok(!steps[0].warnings.some(warning => warning.includes("잘렸습니다")));
    assert.ok(!preview.calls.some(q => /^(insert|update|delete)|setval\(/i.test(q.text)));
    const apply = recordingDB();
    await assert.rejects(importBills(apply.db, rows, false, null), new RegExp(sourceId + " · " + field + " · 원본 관계가 잘렸습니다"));
    assert.equal(apply.calls.length, 0);
  }
});
test("청구 원본 ID 재실행은 추가 행·활동 0, 미리보기는 읽기 전용, 발행 증거와 ERP 편집은 보호한다", async () => {
  const row = make({ 승인번호: rich("NTS-1"), "볼타 발행키": rich("key-1"), "발행 참조번호": rich("r-1") });
  const initial = recordingDB();
  assert.equal((await importBills(initial.db, [row], false, null)).steps[0].action, "create");
  const writes = initial.calls.filter(q => q.text.startsWith("insert into"));
  assert.deepEqual(writes.map(q => q.text.split('"')[1]), ["erp_bills", "erp_bill_issue_attempts", "erp_activity"]);
  assert.match(writes[1].text, /greatest\(now\(\),/);
  assert.ok(writes[1].params.includes("completed"));
  const saved = { ...row, id: other, clientId, status: "issued", notionEditedAt: "2026-11-30 00:00:00+00" };
  const rerun = recordingDB([saved], [], [["r-1", other, "notion", null, "key-1", "NTS-1", sourceId]]);
  assert.equal((await importBills(rerun.db, [row], false, null)).steps[0].action, "unchanged");
  assert.equal((await importBills(rerun.db, [make()], false, null)).steps[0].action, "protected");
  assert.ok(!rerun.calls.some(q => /^(insert|update) /.test(q.text)));
  const edited = recordingDB([{ ...make(), id: other, clientId, status: "draft" }], [other]);
  assert.equal((await importBills(edited.db, [{ ...make(), title: "바뀜" }], false, null)).steps[0].action, "protected");
  const preview = recordingDB();
  for (const [ids, expectedId] of [[[], null], [[clientPage], clientId], [[other], null], [[clientPage, other], null]] as const) {
    const { steps: [step] } = await importBills(preview.db, [{ ...make(), notionCustomerIds: [...ids] }], true, null);
    assert.equal(step.clientId, expectedId);
  }
  assert.ok(preview.calls.some(q => q.text === "SET TRANSACTION READ ONLY"));
  assert.ok(!preview.calls.some(q => /for update|^(insert|update) /.test(q.text)));
});
test("서로 다른 페이지의 중복 승인번호와 기존 발행 증거 충돌은 청구 전체를 롤백한다", async () => {
  const row = { ...make(), ntsTransactionId: "NTS-1", billNo: null };
  const existing = recordingDB();
  await assert.rejects(importBills(existing.db, [row, { ...row, sourceId: other }], false, null), /승인번호/);
  assert.equal(existing.calls.at(-1)?.text, "rollback");
  assert.ok(!existing.calls.some(q => q.text.startsWith("insert ")));
  const conflict = recordingDB([{ ...row, id: other, sourceId: other }]);
  await assert.rejects(importBills(conflict.db, [row], true, null), /승인번호/);
  const keys = recordingDB([], [], [["r", other, "erp", "test", "reuse", null, other]]);
  await assert.rejects(importBills(keys.db, [{ ...row, boltaKey: "reuse" }], false, null), /발행키/);
});

test("기존 미결의 환경과 참조를 보존하고 새 완료 증거를 같은 시도에 기록한다", async () => {
  const row = make({ "발행 상태": select(STATUS.pending), "발행 참조번호": rich("legacy-ref") });
  const existing = { ...row, id: other, clientId, status: "review" };
  const attempt = ["legacy-ref", other, "notion", null, null, null, sourceId];
  const { db, calls } = recordingDB([existing], [], [attempt]);
  assert.equal((await importBills(db, [row], false, "live")).steps[0].status, "issuing");
  assert.equal(calls.filter(q => q.text.startsWith('update "erp_bill_issue_attempts"')).length, 1);
  assert.ok(!calls.some(q => q.text.startsWith('insert into "erp_bill_issue_attempts"')));
  const completed = { ...row, ntsTransactionId: "확인번호", boltaKey: "기존키" };
  const liveAttempt = [...attempt];
  liveAttempt[3] = "live";
  const saved = recordingDB([{ ...existing, status: "issuing" }], [], [liveAttempt]);
  assert.equal((await importBills(saved.db, [completed], false, null)).steps[0].status, "issued");
  const changed = saved.calls.find(q => q.text.startsWith('update "erp_bill_issue_attempts"'))!;
  for (const value of ["live", "completed", "확인번호", "기존키", "legacy-ref"]) assert.ok(changed.params.includes(value));
  await assert.rejects(importBills(saved.db, [completed], false, "test"), /환경/);
});

test("이관 활동 쓰기 실패 시 청구·시도와 함께 롤백한다", async () => {
  const calls: string[] = [];
  const pg = {
    async query(q: { text: string }) {
      calls.push(q.text);
      if (q.text.startsWith('insert into "erp_activity"')) throw new Error("기록 실패");
      return { rows: [] };
    }
  };
  const db = drizzle(pg as unknown as Client, { schema });
  await assert.rejects(importBills(db, [make({ "발행 상태": select(STATUS.pending) })], false, null));
  assert.ok(calls.some(s => s.startsWith('insert into "erp_bill_issue_attempts"')));
  assert.equal(calls.at(-1), "rollback");
});

test("발행 증거가 없는 미연결 거래처는 원본 관계와 순서를 보존한 초안이다", async () => {
  for (const ids of [[], [other], [clientPage, other]]) {
    const row = make({ 거래처: { relation: ids.map(id => ({ id })) } });
    const { db, calls } = recordingDB();
    const { steps: [step] } = await importBills(db, [row], false, null);
    assert.deepEqual(row.notionCustomerIds, ids);
    assert.equal(step.status, "draft");
    assert.equal(step.clientId, null);
    const insert = calls.find(q => q.text.startsWith('insert into "erp_bills"'))!;
    assert.ok(insert.params.includes("draft"));
    assert.ok(insert.params.includes("{" + ids.join(",") + "}") || insert.params.includes('{' + ids.map(id => '"' + id + '"').join(",") + '}'));
    assert.ok(!calls.some(q => q.text.startsWith('insert into "erp_approvals"')));
  }
});

test("재이관은 원본 증거를 정정한 review를 초안·실패로 돌리고 원래 노션 시도는 이력에 남긴다", async () => {
  const legacy = make({ "계산서 발행": { checkbox: true }, "볼타 발행키": rich("old-key"), "발행 참조번호": rich("old-reference") });
  const saved = { ...legacy, id: other, clientId, status: "review" };
  const attempts = [["old-reference", other, "notion", null, "old-key", null, sourceId]];
  for (const [originalStatus, expected] of [[STATUS.ready, "draft"], [STATUS.failed, "failed"]] as const) {
    const { db, calls } = recordingDB([saved], [], attempts);
    const { steps: [step] } = await importBills(db, [make({ "발행 상태": select(originalStatus) })], false, null);
    assert.equal(step.action, "update");
    assert.equal(step.status, expected);
    const retired = calls.find(q => q.text.startsWith('update "erp_bill_issue_attempts"'))!;
    for (const param of ["withdrawn", "old-reference", other, "notion", "review"]) assert.ok(retired.params.includes(param));
    assert.doesNotMatch(retired.text.split(" where ")[0], /issuance_key|nts_transaction_id/);
  }
  for (const evidence of [{ "계산서 발행": { checkbox: true } }, { "발행 상태": select(STATUS.complete) },
    { "볼타 발행키": rich("old-key") }, { "발행 참조번호": rich("old-reference") }]) {
    const { db, calls } = recordingDB([saved], [], attempts);
    const { steps: [step] } = await importBills(db, [make(evidence)], false, null);
    assert.equal(step.status, "review");
    assert.ok(!calls.some(q => q.params?.includes("withdrawn")));
  }
  const noRef = { ...make(), id: other, clientId, status: "review", notionStatus: STATUS.complete };
  const { steps } = await importBills(recordingDB([noRef]).db, [make()], false, null);
  assert.equal(steps[0].status, "draft");
});

test("원본을 정정해도 직원 편집·결재·review 결정 또는 ERP 시도 이력이 있는 청구는 보호한다", async () => {
  const saved = { ...make(), id: other, clientId, status: "review", notionInvoiced: true };
  for (const { db, calls } of [recordingDB([saved], [other]), recordingDB([saved], [], [], { decisions: [other] }),
    recordingDB([{ ...saved, reviewedBy: clientId, reviewedAt: "2026-11-30T00:00:00Z" }]),
    recordingDB([saved], [], [["ref", other, "erp", "live", null, null, sourceId]])]) {
    const { steps: [step] } = await importBills(db, [make()], false, null);
    assert.equal(step.action, "protected");
    assert.equal(step.status, "review");
    assert.ok(!calls.some(q => /^(insert|update|delete) /.test(q.text)));
  }
});

test("거래처 원본 ID는 비교할 때만 하이픈과 대소문자를 정규화하고 중복 연결을 피한다", async () => {
  const lower = "aabcdef0-baad-4abc-8def-fedcba012345";
  const compact = lower.replace(/-/g, "");
  for (const [stored, relation] of [[compact.toUpperCase(), lower], [lower.toUpperCase(), compact], [lower, compact.toUpperCase()]]) {
    const row = make({ 거래처: { relation: [{ id: relation }] } });
    const { db, calls } = recordingDB([], [], [], { customers: [[clientId, stored]] });
    const { steps: [step] } = await importBills(db, [row], true, null);
    assert.equal(step.clientId, clientId);
    assert.deepEqual(row.notionCustomerIds, [lower]);
    const find = calls.find(q => q.text.includes('from "erp_clients"'))!;
    assert.match(find.text, /lower\(replace\("erp_clients"\."source_id", '-', ''\)\)/);
    assert.deepEqual(find.params, [[compact]]);
    assert.ok(!calls.some(q => q.text.startsWith('update "erp_clients"')));
  }
  const duplicate = recordingDB([], [], [], { customers: [[clientId, lower], [other, compact]] });
  const { steps: [ambiguous] } = await importBills(duplicate.db, [make({ 거래처: { relation: [{ id: lower }] } })], true, null);
  assert.equal(ambiguous.clientId, null);
  assert.equal(ambiguous.status, "draft");
});

test("ERP 번호 최대값과 현재 시퀀스 중 앞선 값을 쓰고 미리보기·재실행은 시퀀스를 소비하지 않는다", async () => {
  const rows = [{ ...make(), billNo: "ERP-9" }, { ...make(), sourceId: other, billNo: "ERP-0009007199254740993" }];
  for (const [dryRun, currentNext, storedMax, expected, advance] of [
    [true, "1", "12", "9007199254740994", false],
    [false, "1", "12", "9007199254740994", true],
    [false, "1", "9007199254741000", "9007199254741001", true],
    [false, "9007199254741009", "12", "9007199254741009", false],
    [false, "9007199254740994", "12", "9007199254740994", false],
  ] as const) {
    const { db, calls } = recordingDB([], [], [], { storedMax, currentNext });
    const { nextBillNumber } = await importBills(db, rows, dryRun, null);
    assert.equal(nextBillNumber, expected);
    const bump = calls.filter(q => q.text.includes("setval("));
    assert.equal(bump.length, Number(advance));
    const seq = calls.find(q => q.text.includes("FROM public.erp_bill_number_seq"))!;
    assert.match(seq.text, /last_value::numeric \+ is_called::int/);
    if (advance) {
      assert.deepEqual(bump[0].params, [expected]);
      assert.match(bump[0].text, /::bigint, false\)/);
      assert.match(calls.at(-3)!.text, /SET CONSTRAINTS ALL IMMEDIATE/);
      assert.equal(calls.at(-2), bump[0]);
      assert.equal(calls.at(-1)?.text, "commit");
    }
    if (dryRun) assert.ok(!calls.some(q => /^(LOCK|insert|update|delete)|setval\(/i.test(q.text)));
    else {
      const lock = calls.findIndex(q => q.text.startsWith("LOCK TABLE"));
      const firstWrite = calls.findIndex(q => q.text.startsWith('insert into "erp_bills"'));
      assert.ok(lock >= 0 && lock < calls.indexOf(seq) && calls.indexOf(seq) < firstWrite);
    }
  }
  const control = recordingDB();
  const { nextBillNumber } = await importBills(control.db, [make()], false, null);
  assert.equal(nextBillNumber, null);
  assert.ok(!control.calls.some(q => /erp_bill_number_seq|LOCK TABLE/.test(q.text)));
});

test("시퀀스 범위 초과 및 이관·지연 제약 실패 시 setval 호출 전에 롤백한다", async () => {
  for (const [billNo, failAt] of [["ERP-9223372036854775807", undefined], ["ERP-7", /^insert into "erp_activity"/],
    ["ERP-7", /SET CONSTRAINTS ALL IMMEDIATE/]] as const) {
    const { db, calls } = recordingDB([], [], [], { failAt });
    await assert.rejects(importBills(db, [{ ...make(), billNo }], false, null));
    assert.ok(!calls.some(q => q.text.includes("setval(")));
    assert.equal(calls.at(-1)?.text, "rollback");
  }
});

test("운영 27칸 빈 원본의 미리보기가 성공하고 공식 1원 차이와 1C 미대조를 구별한다", async () => {
  const source = await readSource(async method => Response.json(method === "GET" ? {
    properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, {type: Object.keys(v)[0]}])),
  } : {results: [], has_more: false, next_cursor: null}), BILLING_DATA_SOURCE_ID, "bill");
  assert.deepEqual(source, {pages: [], issues: []});
  assert.deepEqual((await importBills(recordingDB().db, [], true, null)).steps, []);
  const values = make().formulas;
  assert.deepEqual(formulaWarnings(values, {total: 11005, tax: 1000}).map(w => w.split(" · ")[0]), ["합계", "부가세", "미수금", "입금 상태"]);
  assert.match(formulaWarnings(values, {total: 11006, tax: 1000})[0], /차이 1원/);
  assert.deepEqual(formulaWarnings({...values,balance:null,payment:null}, {total:11006,tax:1001}), []);
  assert.throws(() => make({추가칸: rich()}));
});

test("방문 추가 작업 배부 청구는 가져오기 미리보기와 적용 모두 건너뛴 근거를 표시한다",async()=>{
  const row=make(), saved={...row,id:other,status:"draft",sourceId:row.sourceId};
  for(const dryRun of [true,false]){
    const s=recordingDB([saved],[],[],{allocated:[other]});
    const result=await importBills(s.db,[{...row,title:"변경 제목"}],dryRun,null);
    assert.equal(result.steps[0].action,"protected");
    assert.match(result.steps[0].warnings.join(" "),/방문 추가 작업/);
    assert.ok(!s.calls.some(c=>c.text.startsWith('update "erp_bills"')));
  }
});
