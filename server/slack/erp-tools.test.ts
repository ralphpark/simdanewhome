import assert from "node:assert/strict";
import test from "node:test";
import { BILL, BILLING_DATA_SOURCE_ID, CUSTOMER, STATUS } from "../erp/notion-schema";
import { billRow, createToolExecutor, parseToolInput } from "./erp-tools";

const parts = (...strings: string[]) => strings.map(plain_text => ({ plain_text }));
const customerPath = "/v1/data_sources/4220808e-1338-811b-9195-000bc9660c71/query";
const billsPath = `/v1/data_sources/${BILLING_DATA_SOURCE_ID}/query`;
const customer = { id: "c", properties: {
  [CUSTOMER.title]: { title: parts("심다", " 꽃집") }, [CUSTOMER.company]: { rich_text: parts("심다상회") },
  [CUSTOMER.businessNumber]: { rich_text: parts("123-45-67890") }, [CUSTOMER.representative]: { rich_text: parts("김대표") },
  [CUSTOMER.businessType]: { rich_text: parts("도매") }, [CUSTOMER.businessItem]: { rich_text: parts("화훼") },
  [CUSTOMER.email]: { email: "billing@example.com" }, [CUSTOMER.address]: { rich_text: parts("제외할 주소") },
} };
const bill = { id: "b", properties: { [BILL.number]: { unique_id: { prefix: "B", number: 7 } },
  [BILL.customer]: { relation: [{ id: "c" }] }, [BILL.item]: { rich_text: parts("조경 ", "관리") },
  [BILL.supplyCost]: { number: 0 }, [BILL.date]: { date: { start: "2026-11-29" } },
  [BILL.status]: { select: { name: STATUS.pending } }, [BILL.approval]: { rich_text: parts("승인번호 원문") },
} };
const list = (results: unknown[], cursor?: string) =>
  Response.json({ results, has_more: Boolean(cursor), next_cursor: cursor ?? null });

test("청구 속성을 요청된 칸만으로 변환하고 빈 값과 실제 0을 구분한다", () => {
  assert.deepEqual(billRow(bill, new Map([["c", "심다 꽃집"]])), { "청구 번호": "B-7", 거래처명: ["심다 꽃집"],
    품목: "조경 관리", 공급가액: 0, "계산서 발행일": "2026-11-29", "발행 상태": STATUS.pending, "승인번호 있음": true });
  assert.deepEqual(billRow({ id: "empty", properties: {} }, new Map()), { "청구 번호": null, 거래처명: [],
    품목: null, 공급가액: null, "계산서 발행일": null, "발행 상태": null, "승인번호 있음": false });
});

test("입력 길이, 허용 상태, 실제 달력 날짜·범위와 limit을 검사한 후에만 조회한다", async () => {
  assert.deepEqual(parseToolInput("find_bills", {}).args, { limit: 20 });
  assert.deepEqual(parseToolInput("find_bills", { from: "2028-02-29", to: "2028-02-29", limit: 50 }).args,
    { from: "2028-02-29", to: "2028-02-29", limit: 50 });
  let calls = 0;
  const execute = createToolExecutor("fixture", async () => { calls++; return list([]); });
  const invalid: [string, unknown[]][] = [
    ["find_bills", [null, [], { unknown: 1 }, { status: "발행" }, { customer: "  " }, { customer: "가".repeat(101) },
      { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "5" }, { from: "2025-02-29" }, { to: "2026-4-01" },
      { from: "2026-05-02", to: "2026-05-01" }]],
    ["find_customers", [{}, { name: " 가 " }, { name: "🌱" }, { name: 22 }, { name: "가".repeat(101) }, { name: "심다", extra: true }]],
    ["find_channels", [null, { extra: true }]],
    ["update_bill", [{}]],
  ];
  for (const [name, inputs] of invalid) for (const input of inputs) {
    const result = await execute({ id: "bad", name, input });
    assert.equal(result.is_error, true);
    assert.equal(result.tool_use_id, "bad");
  }
  assert.equal(calls, 0);
});

test("거래처명의 다음 페이지까지 검색해 청구 relation·상태·발행일 필터를 결합한다", async () => {
  const calls: string[] = [];
  const execute = createToolExecutor("fixture", async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    assert.equal(init?.method, "POST");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Notion-Version"), "2025-09-03");
    assert.equal(headers.get("Authorization"), "Bearer fixture");
    const body = JSON.parse(String(init.body));
    if (path === customerPath) {
      assert.ok(!("sorts" in body));
      assert.deepEqual(body.filter, { property: CUSTOMER.title, title: { contains: "심다" } });
      return body.start_cursor ? list([customer]) : list([{ ...customer, id: "first" }], "next");
    }
    assert.equal(path, billsPath);
    assert.deepEqual(body.sorts, [{ property: BILL.date, direction: "descending" }]);
    assert.equal(body.page_size, 1);
    const id = calls.length === 2 ? "first" : "c";
    assert.deepEqual(body.filter.and, [
      { property: BILL.status, select: { equals: STATUS.pending } },
      { property: BILL.date, date: { on_or_after: "2026-11-01" } },
      { property: BILL.date, date: { on_or_before: "2026-11-30" } },
      { or: [{ property: BILL.customer, relation: { contains: id } }] },
    ]);
    return id === "first" ? list([]) : list([bill]);
  });
  const result = await execute({ id: "b", name: "find_bills", input: { customer: " 심다 ", status: STATUS.pending,
    from: "2026-11-01", to: "2026-11-30", limit: 1 } });
  assert.equal(result.is_error, undefined);
  assert.deepEqual(JSON.parse(String(result.content)), { 청구: [billRow(bill, new Map([["c", "심다 꽃집"]]))], 추가결과: false });
  assert.deepEqual(calls, [customerPath, billsPath, customerPath, billsPath]);
});

test("거래처가 여러 페이지이면 각 청구 조회의 결과를 합쳐 발행일 최신순으로 제한한다", async () => {
  const datedBill = (date: string) => ({ ...bill, id: date, properties: {
    ...bill.properties, [BILL.date]: { date: { start: date } },
  } });
  const execute = createToolExecutor("fixture", async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (new URL(String(url)).pathname === customerPath) {
      assert.ok(!("sorts" in body));
      return body.start_cursor ? list([{ ...customer, id: "second" }]) : list([customer], "next");
    }
    assert.deepEqual(body.sorts, [{ property: BILL.date, direction: "descending" }]);
    if (body.filter.or[0].relation.contains === "second") return list([datedBill("2026-11-30")]);
    return body.start_cursor ? list([datedBill("2026-11-01")]) : list([datedBill("2026-11-10"), datedBill("2026-11-05")], "bills-2");
  });
  const result = await execute({ id: "b", name: "find_bills", input: { customer: "심다", limit: 2 } });
  const rows = JSON.parse(String(result.content));
  assert.deepEqual(rows.청구.map((row: Record<string, unknown>) => row["계산서 발행일"]), ["2026-11-30", "2026-11-10"]);
  assert.equal(rows.추가결과, true);
});

test("관계 페이지 중복·404를 캐시하고 한 호출에서 최대 20개만 읽는다", async () => {
  const ids = Array.from({ length: 22 }, (_, i) => String(i));
  const relatedBill = { ...bill, properties: { ...bill.properties, [BILL.customer]: { relation: ids.map(id => ({ id })) } } };
  const reads: string[] = [];
  const execute = createToolExecutor("fixture", async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === billsPath) {
      assert.deepEqual(JSON.parse(String(init?.body)).sorts, [{ property: BILL.date, direction: "descending" }]);
      return list([relatedBill, { ...relatedBill, id: "b2" }]);
    }
    assert.equal(init?.method, "GET");
    reads.push(path);
    return path === "/v1/pages/2" ? new Response(null, { status: 404 }) : Response.json(customer);
  });
  const result = await execute({ id: "b", name: "find_bills", input: {} });
  const rows = JSON.parse(String(result.content)).청구;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].거래처명, ids.map((id, i) => id === "2" || i >= 20 ? null : "심다 꽃집"));
  assert.deepEqual(rows[0], rows[1]);
  assert.deepEqual(reads, ids.slice(0, 20).map(id => `/v1/pages/${id}`));
});

test("거래처 검색은 ERP 전용 토큰으로 조회하고 표시 가능한 칸, 한도 표시, HTTP 상태만 반환한다", async () => {
  const row = { name: "심다 꽃집", legalName: "심다상회", businessNumber: "1234567890", representative: "김대표",
    businessType: "도매", businessItem: "화훼", invoiceEmail: "billing@example.com", phone: "excluded" };
  const execute = createToolExecutor("notion-fixture", async (url, init) => {
    const request = new URL(String(url));
    assert.equal(request.origin, "https://erp.example");
    assert.equal(request.pathname, "/api/erp/bot/clients");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer erp-fixture");
    assert.equal(init?.redirect, "error");
    if (request.searchParams.get("q") === "오류") return new Response("fixture-sensitive-response", { status: 403 });
    assert.equal(request.searchParams.get("q"), "심다 & 꽃");
    return Response.json({ items: Array(20).fill(row), hasMore: true });
  }, { baseUrl: "https://erp.example", token: "erp-fixture" });
  const lookup = (name: string) => execute({ id: "find", name: "find_customers", input: { name } });
  const result = JSON.parse(String((await lookup("심다 & 꽃")).content));
  assert.equal(result.거래처.length, 20);
  assert.equal(result.추가결과, true);
  assert.deepEqual(result.거래처[0], { 거래처명: "심다 꽃집", 상호: "심다상회", 사업자번호: "123-45-67890",
    대표자명: "김대표", 업태: "도매", 종목: "화훼", "계산서 이메일": "billing@example.com" });
  assert.deepEqual(await lookup("오류"), { type: "tool_result", tool_use_id: "find", is_error: true,
    content: "ERP 조회 실패 (HTTP 403)" });
});

test("채널 조회는 허용된 정산 정보만 전달하고, ERP 설정이 없으면 요청하지 않는다", async () => {
  const fetchErp: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://erp.example/api/erp/bot/channels");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    return Response.json({ items: [{
      site: "예시몰", url: null, purpose: "쇼핑몰", platform: null, pg: "토스페이먼츠", paymentMethods: null,
      fee: null, settlementCycle: null, settlementBank: "국민은행", settlementAccountAlias: "주거래",
      refundMethod: null, pgSupport: null, pgAdminUrl: null, siteAdminUrl: null, memo: "제외",
    }], hasMore: false });
  };
  const tool = { id: "channel", name: "find_channels", input: {} };
  const result = await createToolExecutor("notion", fetchErp, { baseUrl: "https://erp.example", token: "fixture" })(tool);
  const content = JSON.parse(String(result.content));
  assert.equal(content.채널[0]["정산 계좌 별칭"], "주거래");
  assert.equal(content.채널[0]["정산 주기"], null);
  assert.equal(content.추가결과, false);
  assert.doesNotMatch(String(result.content), /제외/);
  const missing = await createToolExecutor("notion", () => { throw new Error("unexpected"); },
    { baseUrl: "https://erp.example", token: undefined })(tool);
  assert.equal(missing.content, "ERP_BOT_TOKEN 설정이 필요합니다.");
});
