import assert from "node:assert/strict";
import test from "node:test";
import { summaryText } from "../../shared/erp-slack-billing";
import { createToolExecutor, parseToolInput, prepareWrite, tools, type TargetRecords } from "./erp-tools";
const user = "U12345678";
test("입력 길이, 허용 상태, 실제 달력 날짜·범위와 limit을 검사한 후에만 조회한다", async () => {
  assert.deepEqual(parseToolInput("find_bills", {}).args, { limit: 20 });
  assert.deepEqual(parseToolInput("find_bills", { from: "2028-02-29", to: "2028-02-29", limit: 50 }).args,
    { from: "2028-02-29", to: "2028-02-29", limit: 50 });
  let calls = 0;
  const execute = createToolExecutor(user, async () => { calls++; return Response.json({items:[],hasMore:false}); });
  const invalid: [string, unknown[]][] = [
    ["find_bills", [null, [], { unknown: 1 }, { status: "발행" }, { customer: "  " }, { customer: "가".repeat(101) },
      { limit: 0 }, { limit: 51 }, { limit: 1.5 }, { limit: "5" }, { from: "2025-02-29" }, { to: "2026-4-01" },
      { from: "2026-05-02", to: "2026-05-01" }]],
    ["find_customers", [{}, { name: " 가 " }, { name: "🌱" }, { name: 22 }, { name: "가".repeat(101) }, { name: "심다", extra: true }]],
    ["find_channels", [null, { extra: true }]],
    ["client_summary", [null, [], { name: "정원" }]],
    ["update_bill", [{}]],
  ];
  for (const [name, inputs] of invalid) for (const input of inputs) {
    const result = await execute({ id: "bad", name, input });
    assert.equal(result.is_error, true);
    assert.equal(result.tool_use_id, "bad");
  }
  assert.equal(calls, 0);
});

test("find_bills는 연결 헤더와 모든 조건을 ERP로 보내고 승인번호·키·사업자번호·이메일을 제외한다", async () => {
  const id = "00000000-0000-4000-8000-000000000007";
  const input = {customer:"심다", status:"미요청",workflowStatus:"draft",unissued:true,from:"2026-11-01",to:"2026-11-30",limit:20};
  const targets: TargetRecords = new Map();
  const read = createToolExecutor(user,async (url,init)=>{
    const path = new URL(String(url));
    assert.equal(path.pathname,"/api/erp/bot/bills");
    for (const [k,v] of Object.entries(input)) assert.equal(path.searchParams.get(k),String(v));
    assert.equal(init?.method,"GET");
    assert.equal(new Headers(init?.headers).get("X-ERP-Slack-User-Id"),user);
    return Response.json({items:[{id,contentVersion:4,billNo:"ERP-7",customerNames:["심다",null],itemName:"식물",
      supplyAmount:10005,writtenOn:"2026-11-30",taxType:"TAX_FREE",taxAmount:null,totalAmount:10005,workflowStatus:"draft",
      lastApprovalState:"rejected",status:"미요청",hasApprovalNumber:false,ntsTransactionId:"승인번호 원문",boltaKey:"발행키",
      businessNumber:"사업자번호",email:"이메일"}],hasMore:true});
  },{baseUrl:"https://erp.example",token:"fixture"},targets);
  const result = await read({id:"read",name:"find_bills",input});
  assert.doesNotMatch(String(result.content),/승인번호 원문|발행키|사업자번호|이메일/);
  const {청구,추가결과} = JSON.parse(String(result.content));
  assert.equal(추가결과,true);
  assert.deepEqual([청구[0].세액,청구[0].합계,청구[0]["최근 결재"],청구[0].거래처명],[null,10005,"반려",["심다",null]]);
  assert.equal(targets.get("bill/"+id)?.fields.contentVersion,4);
  const denied = createToolExecutor(user,async()=>new Response(null,{status:403}),{baseUrl:"https://erp.example",token:"fixture"});
  assert.match(String((await denied({id:"bad",name:"find_bills",input:{}})).content),/연결.*403/);
});

test("거래처 검색은 ERP 전용 토큰으로 조회하고 표시 가능한 칸, 한도 표시, HTTP 상태만 반환한다", async () => {
  const clientId = "00000000-0000-4000-8000-000000000001", siteId = "00000000-0000-4000-8000-000000000002";
  const targets: TargetRecords = new Map();
  const row = { id: clientId, name: "심다 꽃집", legalName: "심다상회", businessNumber: "1234567890", representative: "김대표",
    businessType: "도매", businessItem: "화훼", invoiceEmail: "billing@example.com",
    status: "진행중", categories: ["정기관리", "정원"], billingMethod: "월 정액", monthlyFee: 0,
    payerNames: "심다", contactPerson: "김담당", phone: "02-123-4567", email: null, address: "꽃길 1",
    ownerStaffName: "박담당", memo: "가림", login: "excluded", sites: [{ id: siteId, name: "본관", address: "꽃길 2", visitCycle: "월 1회",
      preContact: "먼저 전화", accessNotes: "후문 주차", careNotes: "가림", contactPerson: "이담당", phone: null, sourceId: "excluded" }] };
  const execute = createToolExecutor(user, async (url, init) => {
    const request = new URL(String(url));
    assert.equal(request.origin, "https://erp.example");
    assert.equal(request.pathname, "/api/erp/bot/clients");
    assert.equal(new Headers(init?.headers).get("X-ERP-Read-Version"),"staff-v1");
    assert.equal(new Headers(init?.headers).get("X-ERP-Slack-User-Id"),user);
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer erp-fixture");
    assert.equal(init?.redirect, "error");
    if (request.searchParams.get("q") === "오류") return new Response("fixture-sensitive-response", { status: 403 });
    assert.equal(request.searchParams.get("q"), "심다 & 꽃");
    return Response.json({ items: Array(20).fill(row), hasMore: true });
  }, { baseUrl: "https://erp.example", token: "erp-fixture" }, targets);
  const lookup = (name: string) => execute({ id: "find", name: "find_customers", input: { name } });
  const result = JSON.parse(String((await lookup("심다 & 꽃")).content));
  assert.equal(result.거래처.length, 20);
  assert.equal(result.추가결과, true);
  assert.deepEqual(result.거래처[0], { 번호: clientId, 거래처명: "심다 꽃집", 상호: "심다상회", 사업자번호: "123-45-67890",
    대표자명: "김대표", 업태: "도매", 종목: "화훼", "계산서 이메일": "billing@example.com",
    상태: "진행중", 구분: ["정기관리", "정원"], "청구 방식": "월 정액", "월 관리비": 0, 입금자명: "심다",
    "고객 담당자": "김담당", 연락처: "02-123-4567", 이메일: null, 주소: "꽃길 1", "우리 담당": "박담당", 메모: "가림",
    현장: [{ 번호: siteId, "현장 이름": "본관", 주소: "꽃길 2", "방문 주기": "월 1회", "사전 연락": "먼저 전화", "주차·출입 요령": "후문 주차",
      "관리 유의사항": "가림", "현장 담당자": "이담당", 연락처: null }] });
  assert.deepEqual(Array.from(targets.values(), record => record.name), ["심다 꽃집", "심다 꽃집 / 본관"]);
  const fields = targets.get("client/" + clientId)!.fields;
  assert.equal(fields.monthlyFee, 0);
  assert.equal(fields.memo, "가림");
  assert.ok(!Object.hasOwn(fields, "login"));
  assert.match(prepareWrite("update_site", { id: siteId, data: { visitCycle: "주 1회" } }, targets).summary, /방문 주기 · 월 1회 → 주 1회/);
  assert.deepEqual(prepareWrite("update_client", { id: clientId, data: { categories: ["교육"] } }, targets).body.categories, ["정기관리", "정원", "교육"]);
  assert.throws(() => prepareWrite("update_client", { id: clientId, data: { memo: "추가" } }, targets), /기존 메모/);
  assert.deepEqual(await lookup("오류"), { type: "tool_result", tool_use_id: "find", is_error: true,
    content: "ERP 조회 실패 (HTTP 403)" });
});

test("client_summary는 ERP 인증 GET으로 집계를 조회하고 정해진 수치만 전달한다", async () => {
  const summary = { total: 21, byStatus: { 진행중: 20, 일시중지: 0, 종료: 1 },
    byCategory: { 정기관리: 2 }, byVisitCycle: { "월 1회": 0 }, internal: "excluded" };
  const execute = createToolExecutor(user, async (url, init) => {
    assert.equal(String(url), "https://erp.example/api/erp/bot/clients/summary");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    return Response.json(summary);
  }, { baseUrl: "https://erp.example", token: "fixture" });
  const tool = { id: "summary", name: "client_summary", input: {} };
  assert.deepEqual(JSON.parse(String((await execute(tool)).content)), {
    "전체 거래처 수": 21, 상태별: summary.byStatus, 구분별: summary.byCategory, "방문 주기별": summary.byVisitCycle,
  });
  summary.total = -1;
  assert.equal((await execute(tool)).is_error, true);
});

test("채널 조회는 허용된 정산 정보만 전달하고, ERP 설정이 없으면 요청하지 않는다", async () => {
  const id = "00000000-0000-4000-8000-000000000002";
  const targets: TargetRecords = new Map();
  let pg: string | string[] | null = "토스페이먼츠";
  const fetchErp: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://erp.example/api/erp/bot/channels");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    return Response.json({ items: [{
      id, site: "dalgung.com", url: "https://excluded.invalid/", purpose: "쇼핑몰", platform: null, pg, paymentMethods: null,
      fee: "이전 수수료 확인 //example.test", settlementCycle: null, settlementBank: "농협은행", settlementAccountAlias: "정산 simda.kr",
      refundMethod: "패스워드 2580", pgSupport: null, pgAdminUrl: "https://excluded.invalid/pg", siteAdminUrl: "https://excluded.invalid/site", memo: "제외",
    }], hasMore: false });
  };
  const tool = { id: "channel", name: "find_channels", input: {} };
  const execute = createToolExecutor(user, fetchErp, { baseUrl: "https://erp.example", token: "fixture" }, targets);
  const result = await execute(tool);
  const content = JSON.parse(String(result.content));
  assert.equal(content.채널[0].사이트, "dalgung.com");
  assert.equal(content.채널[0]["정산 은행"], "농협은행");
  assert.equal(content.채널[0]["정산 계좌 별칭"], "정산 simda.kr");
  assert.equal(content.채널[0]["환불 방법"], "가림");
  for (const key of ["주소", "결제사 관리자", "사이트 관리자"]) assert.ok(!Object.hasOwn(content.채널[0], key));
  assert.doesNotMatch(String(result.content), /excluded\.invalid|패스워드/);
  assert.equal(content.채널[0]["정산 주기"], null);
  assert.equal(content.채널[0]["수수료"], "가림");
  const feeChange = prepareWrite("update_channel", { id, data: { fee: "2%" } }, targets);
  assert.match(feeChange.summary, /대상 · dalgung\.com/);
  assert.match(feeChange.summary, /가림 → 2%/);
  assert.doesNotMatch(feeChange.summary, /example\.test/);
  assert.equal(content.추가결과, false);
  assert.doesNotMatch(String(result.content), /제외/);
  assert.deepEqual(content.채널[0].결제사, ["토스페이먼츠"]);
  const proposal = prepareWrite("update_channel", { id, data: { pg: ["Dodo Payments"], memo: "새 내용" } }, targets);
  assert.deepEqual(proposal.body, { pg: ["토스페이먼츠", "Dodo Payments"], memo: "제외\n새 내용" });
  pg = ["토스페이먼츠", "Dodo Payments"];
  assert.deepEqual(JSON.parse(String((await execute(tool)).content)).채널[0].결제사, pg);
  pg = null;
  assert.deepEqual(JSON.parse(String((await execute(tool)).content)).채널[0].결제사, []);
  const missing = await createToolExecutor(user, () => { throw new Error("unexpected"); },
    { baseUrl: "https://erp.example", token: undefined })(tool);
  assert.equal(missing.content, "ERP_BOT_TOKEN 설정이 필요합니다.");
});

test("쓰기 도구는 결제사와 구분을 배열 선택지로 제공하고 수정 메모는 덧붙일 문자열만 받는다", () => {
  for (const [name, key, value] of [["update_channel", "pg", "Dodo Payments"], ["update_client", "categories", "정원"]]) {
    const schema = tools.find(tool => tool.name === name)!.input_schema.properties as any;
    const fields = schema.data.properties;
    assert.equal(fields[key].type, "array");
    assert.equal(fields[key].items.type, "string");
    assert.ok(fields[key].items.enum.includes(value));
    assert.equal(fields[key].enum, undefined);
    assert.equal(fields.memo.type, "string");
    assert.equal(fields.memo.description, "기존 메모에 덧붙일 내용");
  }
});

test("슬랙 청구 자유문자에도 비밀번호 문맥과 스킴 없는 링크의 전체 가림을 적용한다",async()=>{
  const id="00000000-0000-4000-8000-000000000001";
  const row={id,billNo:"ERP-1",contentVersion:1,itemName:"현관 1234",customerNames:["simda.kr","문의 a@b.co"],
    writtenOn:"2026-11-30",supplyAmount:1,taxAmount:0,totalAmount:1,taxType:"TAX_FREE",workflowStatus:"issued",status:"발행 완료",
    lineItems:[{name:"참고 //evil.example/x",supplyAmount:1}],lastApprovalState:null,hasApprovalNumber:true};
  const exec=createToolExecutor(user,async()=>Response.json({items:[row],hasMore:false}),{baseUrl:"https://erp.example",token:"fixture"});
  const r=await exec({id:"read",name:"find_bills",input:{}});
  const bill=JSON.parse(String(r.content)).청구[0];assert.equal(bill.품목,"가림");
  assert.deepEqual(bill.거래처명,["simda.kr","문의 [이메일 가림]"]);assert.deepEqual(bill.품목목록,[{name:"가림",supplyAmount:1}]);
});

test("청구 확인 요약과 슬랙 입금 조회에서 도메인형 대상 이름을 읽고 이메일은 가린다", async () => {
  const name = "simda.kr info@simda.kr";
  const summary = summaryText({
    clientName: name, recipient: null, itemName: null, supplyMonth: null, writtenOn: null,
    taxType: null, supplyAmount: null, taxAmount: null, totalAmount: null,
  });
  assert.match(summary, /거래처 · simda\.kr \[이메일 가림\]/);
  assert.ok(!summary.includes("info@"));
  const id = "00000000-0000-4000-8000-000000000002";
  const fetchErp = async () => Response.json({
    items: [{ id, tradedOn: "2026-12-01", tradedTime: null, partyLabel: name, amount: 1,
      bankVersion: 1, remaining: 1, state: "미연결" }],
    count: 1, total: 1, hasMore: false, lastTradedOn: "2026-12-01", hasStatement: true,
  });
  const execute = createToolExecutor(user, fetchErp, { baseUrl: "https://erp.example", token: "fixture" });
  const result = await execute({ id: "read", name: "find_deposits", input: {} });
  assert.equal(JSON.parse(String(result.content)).items[0].partyLabel, "simda.kr [이메일 가림]");
});
