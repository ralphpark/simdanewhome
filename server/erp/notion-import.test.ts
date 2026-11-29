import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableColumns } from "drizzle-orm";
import type { Client } from "pg";
import { erpChannels } from "../../shared/erp-schema";
import * as schema from "../../shared/schema";
import { importGroups } from "./notion-import-store";
import { CUSTOMER_DATA_SOURCE_ID as clientSource } from "./notion-schema";
import { convertPages, discoverChannels, planImport, readSource, runNotionImport, type ImportIssue, type Existing } from "./notion-import";

const clientId = "10000000-0000-4000-8000-000000000001";
const channelId = "20000000-0000-4000-8000-000000000002";
const parts = (text: string) => [{ plain_text: text }];
const rich = (text: string) => ({ rich_text: parts(text) });
const client = { id: clientId, properties: {
  거래처명: { title: parts("테스트 거래처") }, 상태: { status: { name: "진행중" } },
  구분: { multi_select: [{ name: "교육" }, { name: "정기관리" }] }, 월관리비: { number: 0 },
  사업자번호: rich("220-81-62517"), 주소: rich("서울"), 연락처: { phone_number: "010-0000-0000" },
  "방문 주기": { select: { name: "주 1회" } }, "주차·출입 요령": rich("지하 주차"),
  "관리 유의사항": rich("수분 확인"), "사전 연락": { checkbox: true },
  "우리 담당": { people: [{ name: "노션 사용자" }] }, "계산서 이메일": { email: null },
} };
const channel = { id: channelId, properties: {
  사이트: { title: parts("테스트 상점") }, 주소: { url: "https://example.com" },
  용도: { select: { name: "쇼핑몰" } }, "결제사(PG)": { select: { name: "토스페이먼츠" } },
  "정산 계좌(별칭)": rich("주거래"), 결제수단: { multi_select: [{ name: "카드" }, { name: "이체" }] },
  담당: { people: [{ name: "노션 사용자" }] }, "관리자 비밀번호": rich("should-not-import"),
} };

test("노션 거래처의 세금·계약 필드, 현장 안내, 별칭과 결제 수단을 매핑한다", () => {
  const { groups, issues } = convertPages([client], [channel]);
  assert.deepEqual(issues, []);
  assert.deepEqual(groups, [
    { entity: "client", sourceId: clientId,
      client: { name: "테스트 거래처", status: "진행중", categories: ["교육", "정기관리"], monthlyFee: 0,
        businessNumber: "2208162517", invoiceEmail: null, phone: "010-0000-0000", address: "서울" },
      site: { address: "서울", phone: "010-0000-0000", visitCycle: "주 1회", preContact: "필요",
        accessNotes: "지하 주차", careNotes: "수분 확인" } },
    { entity: "channel", sourceId: channelId, channel: { site: "테스트 상점", url: "https://example.com", purpose: "쇼핑몰",
      pg: ["토스페이먼츠"], settlementAccountAlias: "주거래", paymentMethods: "카드, 이체" } },
  ]);
});

test("노션 결제사의 빈 선택과 복수 선택을 이관하고 결제 없음 혼합은 거부한다", () => {
  const convert = (pg: unknown) => convertPages([], [{ ...channel, properties: { ...channel.properties, "결제사(PG)": pg } }]);
  for (const [input, expected] of [
    [{ select: null }, []], [rich("페이플"), ["페이플"]], [rich(""), []],
    [{ multi_select: [{ name: "페이플" }, { name: "Dodo Payments" }] }, ["페이플", "Dodo Payments"]],
  ] as const) {
    const result = convert(input);
    assert.deepEqual(result.issues, []);
    assert.ok(result.groups[0].entity === "channel");
    assert.deepEqual(result.groups[0].channel.pg, expected);
  }
  const invalid = convert({ multi_select: [{ name: "페이플" }, { name: "결제 없음" }] });
  assert.deepEqual(invalid.groups, []);
  assert.equal(invalid.issues[0].field, "결제사(PG)");
});

test("검증 문제에 원문 값을 남기지 않고, 현장 오류가 있으면 그 거래처도 제외한다", () => {
  const badClient = { ...client, properties: { ...client.properties, 사업자번호: rich("1234567890"),
    "관리 유의사항": rich("비밀번호: bad-secret-fixture") } };
  const badChannel = { ...channel, properties: { ...channel.properties, "정산 계좌(별칭)": rich("0000-1234567"),
    용도: { select: { name: "private-fixture" } } } };
  const { groups, issues } = convertPages([badClient], [badChannel]);
  assert.equal(groups.length, 0);
  assert.equal(issues.length, 4);
  assert.deepEqual(issues.map(issue => issue.field).sort(), ["사업자번호", "관리 유의사항", "정산 계좌(별칭)", "용도"].sort());
  assert.doesNotMatch(JSON.stringify(issues), /1234567890|bad-secret|0000-1234567|private-fixture/);
});

test("원본 ID로 같은 거래처·현장을 연결하며 동일한 재실행은 건수와 감사 기록을 늘리지 않는다", () => {
  const { groups } = convertPages([client], [channel]);
  const existing: Existing = { client: [], site: [], channel: [] };
  const planned = planImport(groups, existing);
  assert.deepEqual(planned.map(step => step.action), ["create", "create", "create"]);
  const [customer, location] = planned;
  assert.equal(location.entity, "site");
  if (location.entity !== "site") throw new Error();
  assert.equal(location.data.clientId, customer.id);
  assert.equal(location.sourceId, customer.sourceId);
  for (const step of planned) {
    // The fake only needs previously imported data and the natural key.
    const row = { ...step.data, id: step.id, sourceId: step.sourceId, ownerStaffId: "preserve-erp-owner" };
    (existing[step.entity] as object[]).push(row);
  }
  const retry = planImport(groups, existing);
  assert.deepEqual(retry.map(x => x.action), ["unchanged", "unchanged", "unchanged"]);
  assert.deepEqual(retry.map(x => x.id), planned.map(x => x.id));
  const changed = convertPages([{ ...client, properties: { ...client.properties, 월관리비: { number: 5000 } } }], [channel]);
  assert.deepEqual(planImport(changed.groups, existing).map(x => x.action), ["update", "unchanged", "unchanged"]);
});

test("노션 다음 페이지, 중복 ID, 보관·휴지통·잘못된 커서를 처리한다", async () => {
  const requests: unknown[] = [];
  const source = await readSource(async (method, path, body) => {
    if (method === "GET") {
      assert.equal(path, `/data_sources/${clientSource}`);
      return Response.json({ properties: client.properties });
    }
    assert.equal(method, "POST");
    assert.equal(path, `/data_sources/${clientSource}/query`);
    requests.push(body);
    return requests.length === 1
      ? Response.json({ results: [client, { ...channel, archived: true }], has_more: true, next_cursor: "next" })
      : Response.json({ results: [client, { ...channel, in_trash: true }], has_more: false, next_cursor: null });
  }, clientSource, "client");
  assert.deepEqual(requests, [{ page_size: 100 }, { page_size: 100, start_cursor: "next" }]);
  assert.deepEqual(source.pages, [client]);
  await assert.rejects(readSource(async method => method === "GET" ? Response.json({ properties: {} })
    : Response.json({ results: [], has_more: true, next_cursor: "same" }), clientSource, "client"), /커서/);
});

test("활성 ‘채널·결제’ 데이터 소스 한 개만 자동 선택한다", async () => {
  const matches = (id: string, title: string) => ({ id, title: parts(title), object: "data_source" });
  const response = (rows: unknown[]) => Response.json({ results: rows, has_more: false, next_cursor: null });
  const sourceId = await discoverChannels(async (method, path, body) => {
    assert.equal(method, "POST");
    assert.equal(path, "/search");
    assert.deepEqual(body, { page_size: 100, query: "채널·결제", filter: { property: "object", value: "data_source" } });
    return response([matches(channelId, "채널·결제"), matches(clientId, "채널·결제 현황")]);
  });
  assert.equal(sourceId, channelId);
  await assert.rejects(discoverChannels(async () => response([matches(channelId, "채널·결제"), matches(clientId, "채널·결제")])), /--channels-source/);
  await assert.rejects(discoverChannels(async () => response([])), /--channels-source/);
});

test("구분의 빈 선택과 지원하지 않는 노션 타입을 구별해 기존 구분을 보존한다", () => {
  for (const blank of [{ multi_select: [] }, { select: null }, { status: null }]) {
    const { groups, issues } = convertPages([{ ...client, properties: { ...client.properties, 구분: blank } }], []);
    assert.deepEqual(issues, []);
    assert.equal(groups[0].entity, "client");
    if (groups[0].entity === "client") assert.deepEqual(groups[0].client.categories, []);
  }
  for (const unknown of [rich("교육"), { formula: { type: "string", string: "교육" } }, { people: [] }]) {
    const { groups, issues } = convertPages([{ ...client, properties: { ...client.properties, 구분: unknown } }], []);
    assert.deepEqual(groups, []);
    assert.deepEqual(issues, [{ entity: "client", sourceId: client.id, field: "구분", reason: "지원되지 않거나 잘린 노션 속성" }]);
  }
});

const clientMetadata = ["거래처명", "상태", "구분", "청구방식", "월관리비", "입금자명", "상호", "사업자등록번호",
  "대표자명", "업태", "종목", "계산서 이메일", "이메일", "고객 담당자", "연락처", "주소", "메모",
  "방문주기", "사전 연락", "주차/출입 요령", "관리 유의사항"];
const channelMetadata = ["사이트명", "홈페이지 주소", "용도", "운영", "PG사", "결제 방식", "수수료", "정산 주기", "정산 은행",
  "정산 계좌(별칭만)", "환불 위치·방법", "PG 고객센터", "PG 관리자", "사이트 관리자 링크", "메모"];

test("빈 표도 실제 데이터 소스 메타데이터를 조회해 각 칸의 별칭을 확인한다", async () => {
  const visited: string[] = [];
  const result = await runNotionImport(async (method, path) => {
    visited.push(method + " " + path);
    if (method === "POST") return Response.json({ results: [], has_more: false, next_cursor: null });
    const labels = path.endsWith(clientSource) ? clientMetadata : channelMetadata;
    return Response.json({ properties: Object.fromEntries(labels.map(name => [name, {}])) });
  }, channelId, false, async groups => {
    assert.deepEqual(groups, []);
    return [];
  }, () => assert.fail("사용 가능한 별칭에 경고 발생"));
  assert.deepEqual(result.issues, []);
  assert.ok(visited.includes("GET /data_sources/" + clientSource));
  assert.ok(visited.includes("GET /data_sources/" + channelId));
});

test("선택 입력 칸이라도 데이터 소스에 모든 별칭이 빠지면 미리보기에서 경고하고 실제 반영 전 멈춘다", async () => {
  const request = async (method: string, path: string) => {
    if (method === "POST") return Response.json({ results: [], has_more: false, next_cursor: null });
    const labels = path.endsWith(clientSource) ? clientMetadata : channelMetadata.filter(s => s !== "정산 계좌(별칭만)");
    return Response.json({ properties: Object.fromEntries(labels.map(name => [name, {}])) });
  };
  const warnings: ImportIssue[] = [];
  let comparisons = 0;
  await runNotionImport(request, channelId, true, async (_groups, preview) => {
    assert.equal(preview, true);
    comparisons++;
    return [];
  }, warning => warnings.push(warning));
  assert.equal(comparisons, 1);
  assert.deepEqual(warnings.map(({ entity, field, sourceId }) => ({ entity, field, sourceId })), [
    { entity: "channel", field: "정산 계좌(별칭)", sourceId: channelId },
  ]);
  await assert.rejects(runNotionImport(request, channelId, false, () => assert.fail("DB 반영 호출"),
    warning => assert.deepEqual(warning, warnings[0])), /반영하지 않았습니다/);
});

test("동일 페이지의 거래처·현장·채널은 따로 보호하고, 마지막 import보다 최신·동시 ERP 수정 및 이전 이관이 없는 수정을 지킨다", () => {
  const { groups } = convertPages([client], [channel]);
  const existing: Existing = { client: [], site: [], channel: [] };
  const planned = planImport(groups, existing);
  for (const step of planned) {
    (existing[step.entity] as object[]).push({ ...step.data, id: step.id, sourceId: step.sourceId });
  }
  const previous = "1900000000000001", next = "1900000000000002";
  for (const [lastImport, lastEdit, expected] of [
    [previous, next, "protected"], [previous, previous, "protected"], [null, next, "protected"],
    [next, previous, "unchanged"], [next, null, "unchanged"],
  ] as const) {
    for (const step of planned) {
      const history = [{ entity: step.entity, entityId: step.id, lastImport, lastEdit }];
      assert.deepEqual(planImport(groups, existing, history).map(r => r.action),
        planned.map(row => row.id === step.id ? expected : "unchanged"));
    }
  }
});

test("행 잠금 후 update·archive·restore 기록과 import 시각을 조회하며 덮어쓸 때만 필드 diff를 활동으로 저장한다", async () => {
  const groups = convertPages([], [channel]).groups;
  assert.ok(groups[0].entity === "channel");
  const before: Record<string, unknown> = {
    ...groups[0].channel, site: "이전 상점", settlementAccountAlias: "123-4567-890", id: channelId, sourceId: channelId,
  };
  for (const [dryRun, lastEdit, action] of [[true, "1", "update"], [false, "1", "update"], [false, "3", "protected"]] as const) {
    const calls: { text: string; params: unknown[] }[] = [];
    const pg = { async query(query: { text: string }, params: unknown[]) {
      calls.push({ text: query.text, params });
      if (query.text.includes('from "erp_channels"')) {
        return { rows: [Object.keys(getTableColumns(erpChannels)).map(key => before[key] ?? null)] };
      }
      if (query.text.includes('from "erp_activity"')) {
        return { rows: [["channel", channelId, "2", lastEdit]] };
      }
      return { rows: [] };
    } };
    const steps = await importGroups(drizzle(pg as unknown as Client, { schema }), groups, dryRun);
    assert.equal(steps[0].action, action);
    const expectedChanges = action === "update" ? { site: ["이전 상점", "테스트 상점"], settlementAccountAlias: ["가림", "주거래"] } : null;
    assert.deepEqual(steps[0].changes, expectedChanges);
    const read = calls.findIndex(query => query.text.includes('from "erp_activity"'));
    assert.ok(read >= 0);
    assert.match(calls[read].text, /max\("created_at"\) filter/);
    assert.deepEqual(calls[read].params.slice(0, 4), ["import", "update", "archive", "restore"]);
    const writes = calls.filter(query => query.text.startsWith("insert into"));
    if (dryRun || action === "protected") assert.deepEqual(writes, []);
    if (dryRun) {
      assert.ok(calls.some(query => query.text === "SET TRANSACTION READ ONLY"));
    } else {
      const locks = calls.filter(query => query.text.endsWith("for update"));
      assert.equal(locks.length, 3);
      assert.ok(locks.every(query => calls.indexOf(query) < read));
      if (action === "update") {
        assert.equal(writes.length, 2);
        assert.match(writes[1].text, /insert into "erp_activity".*clock_timestamp\(\)/);
        assert.ok(writes[1].params.includes("import"));
        assert.ok(writes[1].params.includes(JSON.stringify(expectedChanges)));
      }
    }
  }
});
