import assert from "node:assert/strict";
import test from "node:test";
import { createConfirmations } from "./confirmations";
import { createBotWriteApi, prepareWrite, type TargetRecords } from "./erp-tools";

const user = "U12345678", id = "00000000-0000-4000-8000-000000000001";
const target = { channel: "C1", thread_ts: "1.01" };
const targets: TargetRecords = new Map([["site/" + id, { name: "정원 / 본관", fields: {} }]]);
const tool = { name: "note_site", input: { id, note: "후문으로 방문" } };
function fixture(linked = true, fail = false) {
  let time = 0, button = "", acks = 0;
  const messages: string[] = [], edits: string[] = [], privateReplies: string[] = [];
  const requests: { method: string | undefined; path: string; body: unknown }[] = [];
  const api = createBotWriteApi(async (url, init) => {
    const path = new URL(String(url)).pathname;
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    requests.push({ method: init?.method, path, body: init?.body && JSON.parse(String(init.body)) });
    if (init?.method === "GET") return linked ? Response.json({ name: "김담당", role: "member" }) : new Response(null, { status: 404 });
    return fail ? Response.json({ message: "입력 오류", fields: { note: "계좌번호는 적지 않습니다." } }, { status: 400 }) : Response.json({ success: true });
  }, { baseUrl: "https://erp.example", token: "fixture" });
  const chat: Parameters<typeof createConfirmations>[0] = {
    async postMessage(args) {
      assert.equal(args.thread_ts, target.thread_ts);
      const blocks = args.blocks as any[];
      messages.push(blocks[0].text.text);
      button = blocks.at(-1).elements[0].value;
      assert.deepEqual(blocks.at(-1).elements.map((b: any) => b.text.text), ["등록", "취소"]);
      return { ok: true, ts: "2.03" };
    },
    async update(args) {
      assert.deepEqual([args.channel, args.ts, args.blocks], [target.channel, "2.03", []]);
      edits.push(String(args.text)); return { ok: true };
    },
    async postEphemeral(args) { privateReplies.push(args.user); return { ok: true }; },
  };
  const app = () => createConfirmations(chat, api, () => time);
  let running = app();
  const propose = (input: { name: string; input: unknown } = tool, records = targets) => running.propose(user, target, input, records);
  const click = (action = "erp_register", who = user) => running.interact({
    ack: async () => { acks++; }, body: { type: "block_actions", user: { id: who }, channel: { id: target.channel },
      message: { ts: "2.03" }, actions: [{ action_id: action, value: button }] },
  });
  return { propose, click, requests, messages, edits, privateReplies, acks: () => acks,
    expire() { time += 600000; }, restart() { running = app(); } };
}

test("제안은 GET만 호출하고 다른 사람은 거부하며 두 등록 클릭은 ERP에 한 번만 쓴다", async () => {
  const f = fixture();
  await f.propose();
  assert.deepEqual(f.requests.map(r => r.path), ["/api/erp/bot/staff/by-slack/" + user]);
  assert.match(f.messages[0], /김담당[\s\S]*현장 메모[\s\S]*정원 \/ 본관[\s\S]*후문으로 방문/);
  await f.click("erp_cancel", "U99999999");
  assert.deepEqual(f.privateReplies, ["U99999999"]);
  assert.equal(f.edits.length, 0);
  await Promise.all([f.click(), f.click()]);
  assert.equal(f.acks(), 3);
  assert.deepEqual(f.requests.slice(1), [{ method: "POST", path: "/api/erp/bot/activity/note", body: { id, entity: "site", note: "후문으로 방문", slackUserId: user } }]);
  assert.deepEqual(f.edits, ["저장됨", "저장됨"]);
});

test("취소·10분 만료·재시작 후 등록은 쓰지 않고 원래 메시지의 버튼을 없앤다", async () => {
  for (const state of ["cancel", "expire", "restart"]) {
    const f = fixture();
    await f.propose();
    if (state === "expire") f.expire();
    if (state === "restart") f.restart();
    await f.click(state === "cancel" ? "erp_cancel" : "erp_register");
    await f.click();
    assert.ok(f.edits.every(text => state === "cancel" ? text === "취소됨" : text.includes("만료")));
    assert.equal(f.requests.length, 1);
  }
});

test("미연결·계좌번호는 확인 버튼을 올리지 않고 저장 오류는 원문 요약으로 표시한다", async () => {
  const unlinked = fixture(false);
  assert.match(await unlinked.propose(), /ERP 직원 연결.*설정 › 직원/);
  assert.equal(unlinked.messages.length, 0);
  const failed = fixture(true, true);
  assert.match(await failed.propose({ ...tool, input: { id, note: "계좌 123456789012" } }), /계좌번호/);
  assert.equal(failed.messages.length, 0);
  await failed.propose();
  await failed.click();
  assert.match(failed.edits[0], /HTTP 400.*계좌번호/);
});

test("등록 제안에는 조회한 대상과 웹 검사를 거친 필드만 포함한다", () => {
  assert.throws(() => prepareWrite("archive_client", { id }, targets), /거래처를 먼저 조회/);
  assert.throws(() => prepareWrite("update_site", { id, data: { clientId: id } }, targets));
  assert.throws(() => prepareWrite("archive_site", { id, slackUserId: user }, targets));
  const names: TargetRecords = new Map([["client/" + id, { name: "정원", fields: { monthlyFee: null } }]]);
  const site = prepareWrite("create_site", { data: { clientId: id, name: " 본관 " } }, names);
  assert.equal(site.path, "sites");
  assert.equal(site.body.name, "본관");
  assert.match(site.summary, /정원/);
  assert.equal(prepareWrite("archive_client", { id }, names).path, "clients/" + id + "/archive");
  assert.equal(prepareWrite("update_client", { id, data: { monthlyFee: 0 } }, names).method, "PATCH");
});

test("채널 수정 확인에는 전후 값과 덧붙일 내용만 보이고 등록하면 기존 결제사와 메모를 보존한다", async () => {
  const f = fixture();
  const records: TargetRecords = new Map([["channel/" + id, { name: "운세서비스", fields: {
    memo: "기존 메모 첫 줄\n둘째 줄", pg: ["페이플"], fee: null,
  } }]]);
  const data = { memo: "해외 정산 확인", pg: ["Dodo Payments"], fee: "3%" };
  await f.propose({ name: "update_channel", input: { id, data } }, records);
  assert.match(f.messages[0], /결제사 · 페이플 → 페이플, Dodo Payments/);
  assert.match(f.messages[0], /수수료 · 비움 → 3%/);
  assert.match(f.messages[0], /메모 덧붙임 · 해외 정산 확인/);
  assert.doesNotMatch(f.messages[0], /기존 메모|둘째 줄/);
  assert.equal(f.requests.length, 1);
  await f.click();
  assert.deepEqual(f.requests[1].body, { ...data, memo: "기존 메모 첫 줄\n둘째 줄\n해외 정산 확인",
    pg: ["페이플", "Dodo Payments"], expected: records.get("channel/" + id)!.fields, slackUserId: user });
});

test("미등록 선택지와 결제 없음 혼합은 확인 제안 전에 거부하고 명시적인 교체는 허용한다", async () => {
  const f = fixture();
  const records: TargetRecords = new Map([["channel/" + id, { name: "운세서비스", fields: { pg: ["페이플"] } }]]);
  const propose = (pg: string[]) => f.propose({ name: "update_channel", input: { id, data: { pg } } }, records);
  assert.match(await propose(["미등록 결제사"]), /선택지가 없습니다. ERP 관리자에게 선택지 추가를 요청해 주세요/);
  assert.match(await propose(["결제 없음"]), /함께 선택할 수 없습니다/);
  assert.equal(f.messages.length, 0);
  const change = prepareWrite("update_channel", { id, replaceSelections: true, data: { pg: ["결제 없음"] } }, records);
  assert.match(change.summary, /결제사 · 페이플 → 결제 없음/);
  assert.deepEqual(change.body.pg, ["결제 없음"]);
});

test("빈 메모에는 새 내용만 저장하고 빈 덧붙임·누락된 스냅숏·합산 길이 초과는 거부한다", () => {
  function append(old: Record<string, unknown>, memo: unknown) {
    return prepareWrite("update_client", { id, data: { memo } }, new Map([["client/" + id, { name: "정원", fields: old }]]));
  }
  for (const memo of [null, ""]) assert.deepEqual(append({ memo }, "새 내용").body, { memo: "새 내용" });
  for (const value of [null, "", " \n "]) assert.throws(() => append({ memo: "원문" }, value));
  assert.throws(() => append({}, "새 내용"), /기존 값/);
  assert.throws(() => append({ memo: "가".repeat(5000) }, "나"), /5,000자/);
});

test("청구 등록·승인 요청은 ERP에서 읽은 수신처·세 금액·유형·중복 건을 제시하고 같은 등록 키로 한 번만 쓴다",async()=>{
  const staffId="00000000-0000-4000-8000-000000000002", duplicateId="00000000-0000-4000-8000-000000000003";
  const draft={customer:"정원",title:"관리 청구",itemName:"관리",supplyMonth:"2026-11-01",supplyAmount:10005,taxType:"TAXABLE",amountBasis:"supply"};
  const snapshot={clientName:"정원",recipient:"billing@example.invalid",itemName:"관리",supplyMonth:draft.supplyMonth,writtenOn:"2026-11-30",
    taxType:"TAXABLE",supplyAmount:10005,taxAmount:1001,totalAmount:11006};
  for(const name of ["create_bill_draft","request_bill_approval"]) {
    const posts:any[]=[],saves:any[]=[],edits:any[]=[];
    const api=createBotWriteApi(async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if(path.includes("by-slack")) return Response.json({name:"직원",role:"member"});
      if(path.endsWith("/customer")) {
        assert.equal(new Headers(init?.headers).get("X-ERP-Slack-User-Id"),user);
        return Response.json({id,name:"정원"});
      }
      if(path.endsWith("preview")) return Response.json({staffId,version:3,fingerprint:"a".repeat(64),summary:snapshot,duplicates:[{id:duplicateId,billNo:"ERP-9"}]});
      saves.push(JSON.parse(String(init?.body)));
      return Response.json({success:true});
    },{baseUrl:"https://erp.invalid",token:"fixture"});
    const app=createConfirmations({async postMessage(p){posts.push(p);return {ok:true};},async update(p){edits.push(p);return {ok:true};},
      async postEphemeral(){return {ok:true};}},api);
    const rows:TargetRecords=new Map([["bill/"+id,{name:"ERP-11",fields:{workflowStatus:"draft",contentVersion:3}}]]);
    const input=name==="create_bill_draft"?draft:{id};
    if(name==="request_bill_approval") {
      assert.match(await app.propose(user,target,{name,input},new Map()),/먼저 조회/);
      assert.match(await app.propose(user,target,{name,input},new Map([["bill/"+id,{name:"ERP-11",fields:{workflowStatus:"draft",contentVersion:2}}]])),/다시 조회/);
    }
    await app.propose(user,target,{name,input},rows);
    assert.equal(posts.length,1);
    const blocks=posts[0].blocks;
    assert.equal(blocks[0].text.type,"plain_text");
    for(const value of ["정원","관리","2026-11-30","과세","10,005원","1,001원","11,006원","billing@example.invalid","중복 경고","ERP-9"]) assert.ok(blocks[0].text.text.includes(value));
    assert.equal(saves.length,0);
    const click=()=>app.interact({async ack(){},body:{type:"block_actions",user:{id:user},channel:{id:target.channel},message:{ts:"2.01"},
      actions:[{action_id:"erp_register",value:blocks.at(-1).elements[0].value}]}});
    await Promise.all([click(),click()]);
    assert.equal(saves.length,1);assert.equal(edits.length,2);
    assert.equal(saves[0].expectedStaffId,staffId);assert.equal(saves[0].slackUserId,user);assert.match(saves[0].requestKey,/^[a-f0-9-]{36}$/);
    if(name==="request_bill_approval"){assert.equal(saves[0].expectedVersion,3);assert.deepEqual(saves[0].duplicateIds,[duplicateId]);}
    else assert.equal(saves[0].clientId,id);
  }
});

test("영업 기회·할 일은 원래 DM·팀·요청자가 누른 버튼만 한 번 저장한다",async()=>{
  const posts:any[]=[], writes:any[]=[], edits:any[]=[];
  const api=createBotWriteApi(async (url,init)=>{
    if(init?.method==="GET") {
      assert.equal(new URL(String(url)).searchParams.get("identity"),"1");
      return Response.json({name:"직원",role:"member",id});
    }
    writes.push({path:new URL(String(url)).pathname,body:JSON.parse(String(init?.body))});return Response.json({success:true});
  },{baseUrl:"https://fixture.invalid",token:"fixture",team:"T1"});
  const panel=createConfirmations({async postMessage(args){posts.push(args);return {ok:true,ts:"2"};},async update(args){edits.push(args);return {ok:true};},async postEphemeral(){return {ok:true};}},api,()=>0,"T1");
  const records:TargetRecords=new Map([["opportunity/"+id,{name:"정원 상담",fields:{version:2}}]]);
  for(const [name,input] of [["create_opportunity",{title:"정원 문의"}],["schedule_activity",{entityId:id,body:"현장 확인",dueOn:"2026-12-07"}]] as const){
    const previous=writes.length;
    await panel.propose(user,{channel:"D1",thread_ts:"1"},{name,input},records);
    assert.equal(writes.length,previous);
    const value=posts.at(-1).blocks.at(-1).elements[0].value;
    const click=(who=user,team="T1",ch="D1",ts="2")=>panel.interact({ack:async()=>{},body:{type:"block_actions",user:{id:who},team:{id:team},channel:{id:ch},message:{ts},actions:[{action_id:"erp_register",value}]}});
    await click("U87654321");await click(user,"T2");await click(user,"T1","D2");await click(user,"T1","D1","9");
    assert.equal(writes.length,previous);await Promise.all([click(),click()]);assert.equal(writes.length,previous+1);
    assert.equal(writes.at(-1).path,"/api/erp/bot/crm/"+name);
    assert.equal(writes.at(-1).body.expectedStaffId,id);assert.equal(writes.at(-1).body.slackUserId,user);
    if(name==="schedule_activity") assert.equal(writes.at(-1).body.expectedVersion,2);
    assert.match(edits.at(-1).blocks[0].block_id,/^crm_reply:/);
  }
});

test("견적 초안은 조회한 기회·직원 DM에서 품목과 세액을 보여 주고 본인 버튼으로 한 번만 저장한다",async()=>{
  const team="T1",posts:any[]=[],calls:{path:string;body:any}[]=[];
  const api=createBotWriteApi(async(url,init)=>{
    const path=new URL(String(url)).pathname,body=init?.body&&JSON.parse(String(init.body));calls.push({path,body});
    if(init?.method==="GET")return Response.json({id,name:"직원",role:"member"});
    if(path.endsWith("/quote-preview"))return Response.json({staffId:id,fingerprint:"a".repeat(64),title:"정원 관리",target:"상담",client:"거래처",total:11006,tax:1001,validUntil:"2026-12-31"});
    return Response.json({success:true});
  },{team,token:"fixture",baseUrl:"https://erp.invalid"});
  const c=createConfirmations({async postMessage(v){posts.push(v);return {ok:true,ts:"3"};},async update(){return {ok:true};},async postEphemeral(){return {ok:true};}},api,()=>0,team);
  const command={name:"create_quote_draft",input:{opportunityId:id,title:"정원 관리",industry:"정기 식물관리",taxType:"TAXABLE",serviceKind:"monthly",lines:[{name:"방문",quantity:1,unit:"월",unitSupply:10005}]}};
  const records:TargetRecords=new Map([["opportunity/"+id,{name:"상담",fields:{version:1}}]]);
  const dm={channel:"D1",thread_ts:"1"};assert.match(await c.propose(user,dm,command,new Map()),/기회를 조회/);
  await c.propose(user,dm,command,records);assert.equal(posts.length,1);assert.match(posts[0].blocks[0].text.text,/방문.*10005원[\s\S]*세액 1001원/);
  const value=posts[0].blocks.at(-1).elements[0].value;
  const click=(who:string)=>c.interact({ack:async()=>{},body:{type:"block_actions",team:{id:team},user:{id:who},channel:{id:"D1"},message:{ts:"3"},actions:[{action_id:"erp_register",value}]}});
  await click("U87654321");assert.ok(!calls.some(x=>x.path.endsWith("/create_quote_draft")));
  await Promise.all([click(user),click(user)]);const writes=calls.filter(x=>x.path.endsWith("/create_quote_draft"));
  assert.equal(writes.length,1);assert.equal(writes[0].body.expectedStaffId,id);assert.equal(writes[0].body.fingerprint,"a".repeat(64));
});

test("내 수동 방문은 DM 본인 확인과 유효 시간 안에서만 한 번 등록한다", async () => {
  const team = "T1", posts: any[] = [], writes: any[] = [];
  let now = 0, conflict = false;
  const edits: string[] = [];
  const api = createBotWriteApi(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "GET") return Response.json({ id, name: "직원", role: "member" });
    if (conflict) return Response.json({message:"추가 현장 정보",fields:{visitHandoff:"true"}},{status:422});
    if (path.endsWith("/visit-preview")) {
      assert.equal(JSON.parse(String(init?.body)).siteName,"정원");
      return Response.json({staffId:id,siteId:id,site:"정원",fingerprint:"a".repeat(64)});
    }
    assert.match(path, /\/crm\/create_visit$/);
    writes.push(JSON.parse(String(init?.body)));
    return Response.json({ success: true });
  }, { team, token: "fixture", baseUrl: "https://erp.invalid" });
  const c = createConfirmations({
    async postMessage(v) { posts.push(v); return { ok: true, ts: "3" }; },
    async update(v) { edits.push(JSON.stringify(v)); return { ok: true }; },
    async postEphemeral() { return { ok: true }; },
  }, api, () => now, team);
  const command = { name: "create_visit", input: { siteName: "정원", dueOn: "2027-01-03" } };
  const propose = () => c.propose(user, { channel: "D1", thread_ts: "1" }, command, new Map());
  const click = (who: string) => c.interact({ ack: async () => {}, body: { type: "block_actions", team: {id: team}, user: {id: who}, channel:{id:"D1"}, message:{ts:"3"}, actions:[{action_id:"erp_register",value:posts.at(-1).blocks.at(-1).elements[0].value}] } });
  assert.match(await c.propose(user,{channel:"C1",thread_ts:"1"},command,new Map()), /DM/);
  await propose();
  assert.match(posts[0].blocks[0].text.text, /정원[\s\S]*2027-01-03/);
  await click("U87654321");
  now = 600000;
  await click(user);
  assert.equal(writes.length, 0);
  await propose();
  await Promise.all([click(user), click(user)]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].expectedStaffId, id);
  assert.equal(writes[0].siteId,id);
  assert.equal(writes[0].fingerprint, "a".repeat(64));
  conflict = true;
  const instruction = await propose();
  assert.match(instruction, /ERP에서 확정해 주세요.*https:\/\/simda.kr\/erp\/visits\/new/);
  assert.ok(!instruction.includes("추가 현장 정보"));
  conflict = false;
  await propose();
  conflict = true;
  await click(user);
  assert.match(edits.at(-1)!, /ERP에서 확정해 주세요/);
  assert.equal(writes.length, 1);
});
