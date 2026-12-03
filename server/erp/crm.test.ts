import assert from "node:assert/strict";
import test from "node:test";
import { readTool } from "./tool-reads";
import { DrizzleErpStore } from "./store";
import { createToolExecutor } from "../slack/erp-tools";
import { randomUUID } from "node:crypto";
import { newOpportunity, newTask, tasksFilter } from "../../shared/erp-crm";
import {
  erpActivity,
  erpClients,
  erpCrmIntake,
  erpOpportunities,
  erpSites,
  erpStaff,
  erpTasks,
} from "../../shared/erp-schema";
import { b2bProposals, bookings } from "../../shared/schema";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { acknowledgeIntake, CrmService, csvCell } from "./crm";

function setup() {
  const f = fixtureDatabase(), owner = randomUUID(), member = randomUUID(), crm = new CrmService(f.db);
  f.rows(erpStaff).push({ id: owner, active: true, role: "owner", name: "대표" }, {
    id: member,
    active: true,
    role: "member",
    name: "박근수",
  });
  const create = (title = "정원 상담") =>
    crm.create(owner, newOpportunity.parse({ title, requestKey: randomUUID() }));
  return { ...f, crm, owner, member, create };
}
test("기회 저장은 재시도 가능하며 동시 전이 한 건만 성공하고 실패·재개 사유가 남는다", async () => {
  const s = setup();
  const input = newOpportunity.parse({
    title: "  정원 상담  ",
    source: "referral",
    requestKey: randomUUID(),
  });
  const { id } = await s.crm.create(s.member, input);
  assert.deepEqual(await s.crm.create(s.member, input), { id });
  await assert.rejects(s.crm.create(s.member, { ...input, title: "다른 제목" }), { status: 409 });
  assert.equal((await s.crm.detail(id)).title, "정원 상담");
  const colleague = randomUUID();
  s.rows(erpStaff).push({ id: colleague, active: true, role: "member", name: "직원" });
  await assert.rejects(s.crm.move(id, colleague, { expectedVersion: 1, stage: "consult" }), { status: 403 });
  for (const stage of ["sent", "signed"] as const) {
    await assert.rejects(s.crm.move(id, s.member, { stage, expectedVersion: 1 }), { status: 409 });
  }
  const race = await Promise.allSettled(
    [1, 2].map(() => s.crm.move(id, s.member, { stage: "consult", expectedVersion: 1 })),
  );
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(race.find((r) => r.status === "rejected")?.reason.status, 409);
  await assert.rejects(s.crm.move(id, s.owner, { stage: "lost", expectedVersion: 2 }), { status: 400 });
  await s.crm.move(id, s.owner, { stage: "lost", reason: "예산 변경", expectedVersion: 2 });
  assert.equal((await s.crm.detail(id)).lostReason, "예산 변경");
  await assert.rejects(s.crm.move(id, s.owner, { stage: "consult", expectedVersion: 3 }), { status: 400 });
  await s.crm.move(id, s.owner, { stage: "consult", reason: "예산 확보", expectedVersion: 3 });
  await s.crm.archive(id, s.owner, 4, true);
  assert.deepEqual(await s.crm.cards(), []);
  assert.equal((await s.crm.cards({ archived: "true" }))[0].id, id);
  await assert.rejects(s.crm.update(id, s.member, { title: "저장", expectedVersion: 5 }), { status: 409 });
  await s.crm.archive(id, s.member, 5, false);
  assert.equal((await s.crm.detail(id)).version, 6);
  assert.ok(s.rows(erpActivity).some((a) => a.note?.includes("예산 확보")));
});
test("동명 거래처는 직원이 선택하며 보관 후보와 타 거래처의 현장은 연결하지 않는다", async () => {
  const s = setup(),
    { id } = await s.create(),
    a = randomUUID(),
    b = randomUUID(),
    gone = randomUUID(),
    site = randomUUID();
  s.rows(erpClients).push(
    ...[a, b, gone].map((key) => ({ id: key, name: "심다", archivedAt: key === gone ? "2026-01-01" : null })),
  );
  s.rows(erpSites).push({ id: site, name: "본관", clientId: a });
  const result = await s.crm.quickClient(id, s.owner, 1, "심다");
  assert.deepEqual(new Set(result.candidates.map((r) => r.id)), new Set([a, b]));
  assert.equal((await s.crm.detail(id)).clientId, null);
  await assert.rejects(s.crm.update(id, s.member, { clientId: b, siteId: site, expectedVersion: 1 }), {
    status: 409,
  });
  await s.crm.update(id, s.owner, {
    clientId: a,
    siteId: site,
    assignedTo: s.member,
    expectedWon: 0,
    expectedVersion: 1,
  });
  assert.equal((await s.crm.detail(id)).expectedWon, 0);
  s.rows(erpStaff).find((r) => r.id === s.member)!.active = false;
  assert.deepEqual(await s.crm.reassignments(), [{ id, title: "정원 상담" }]);
  const added = await s.crm.quickClient(id, s.owner, 2, "새 거래처");
  assert.equal((await s.crm.detail(id)).clientId, added.id);
  assert.equal((await s.crm.detail(id)).siteId, null);
});
test("서울 자정 기준 담당별 기한 지남·오늘, 기한 변경·후속 예약은 완료와 함께 반영된다", async () => {
  const s = setup(), { id } = await s.create(), now = new Date("2026-12-03T15:01:00Z");
  const plan = (dueOn: string, assignedTo = s.owner) =>
    newTask.parse({
      entity: "opportunity",
      entityId: id,
      body: "현장 실측",
      dueOn,
      assignedTo,
      requestKey: randomUUID(),
    });
  const in1 = plan("2026-12-03"), overdue = await s.crm.schedule(s.owner, in1);
  assert.deepEqual(await s.crm.schedule(s.owner, in1), overdue);
  const today = await s.crm.schedule(s.owner, plan("2026-12-04", s.member)),
    future = await s.crm.schedule(s.member, plan("2026-12-05"));
  assert.deepEqual((await s.crm.today(s.owner, now)).overdue.map((r) => r.id), [overdue.id]);
  assert.deepEqual((await s.crm.today(undefined, now)).today.map((r) => r.id), [today.id]);
  assert.equal((await s.crm.cards())[0].nextTask?.dueOn, "2026-12-03");
  await s.crm.changeTask(overdue.id, s.owner, {
    expectedVersion: 1,
    dueOn: "2026-12-04",
    assignedTo: s.member,
  }, false);
  assert.deepEqual((await s.crm.today(s.owner, now)).today, []);
  assert.equal((await s.crm.today(s.member, now)).today.length, 2);
  await assert.rejects(
    s.crm.changeTask(overdue.id, s.member, {
      expectedVersion: 2,
      followUp: { body: "후속", dueOn: "2026-12-07", assignedTo: randomUUID(), requestKey: randomUUID() },
    }, true),
    { status: 403 },
  );
  assert.equal(s.rows(erpTasks).find((r) => r.id === overdue.id)?.completedAt, null);
  await s.crm.changeTask(overdue.id, s.member, {
    expectedVersion: 2,
    followUp: { body: "후속", dueOn: "2026-12-07", requestKey: randomUUID() },
  }, true);
  await assert.rejects(s.crm.changeTask(overdue.id, s.member, { expectedVersion: 2 }, true), { status: 409 });
  assert.equal(s.rows(erpTasks).filter((r) => r.body === "후속").length, 1);
  assert.deepEqual((await s.crm.tasks({ status: "done" })).map((r) => r.id), [overdue.id]);
  assert.ok(s.rows(erpActivity).some((r) => r.entityId === id && r.note === "할 일 완료"));
  assert.deepEqual(
    (await s.crm.tasks({ status: "open", from: "2026-12-05", to: "2026-12-06" })).map((r) => r.id),
    [future.id],
  );
  assert.equal(tasksFilter.safeParse({ from: "2026-12-07", to: "2026-12-05" }).success, false);
  await s.crm.archive(id, s.owner, 1, true);
  assert.deepEqual((await s.crm.today(undefined, now)).today, []);
  await assert.rejects(s.crm.changeTask(future.id, s.owner, { expectedVersion: 1 }, true), { status: 409 });
});
test("두 공개 폼은 접수 원본과 두 메일을 유지하고 활성화 이후의 누락만 한 건씩 복구한다", async (t) => {
  const s = setup(),
    cut = "2026-12-03T00:00:00Z",
    forms = [["booking", bookings], ["b2b", b2bProposals]] as const;
  const calls: string[] = [];
  t.mock.method(console, "warn", () => {});
  s.rows(erpCrmIntake).push({ id: 1, activeFrom: cut });
  for (const [source, table] of forms) {
    const record = {
      id: "new",
      createdAt: new Date(cut),
      companyName: "",
      name: "",
      contactName: "",
      phone: "010-0000-0000",
      email: "test@example.invalid",
      message: "자유 본문 비공개",
      attachment: "첨부파일",
    };
    s.rows(table).push(record, { ...record, id: "old", createdAt: new Date("2026-12-02T23:59:59Z") });
    const returned = await acknowledgeIntake(
      source,
      record,
      async (row) => calls.push("담당" + row.id),
      async (row) => calls.push("확인" + row.id),
      async (kind, id) => {
        assert.deepEqual([kind, id], [source, record.id]);
        throw Error("일시 실패");
      },
    );
    assert.equal(returned, record);
    assert.ok(!("opportunityId" in returned));
  }
  assert.deepEqual(calls, ["담당new", "확인new", "담당new", "확인new"]);
  await s.crm.reconcile();
  await s.crm.reconcile();
  assert.equal(s.rows(erpOpportunities).length, 2);
  assert.equal(s.rows(erpClients).length, 0);
  for (const row of s.rows(erpOpportunities)) {
    assert.ok(row.title);
    assert.equal(row.sourceId, "new");
    assert.equal(row.createdAt, new Date(cut).toISOString());
    assert.equal(row.assignedTo, s.owner);
    assert.doesNotMatch(JSON.stringify(row), /자유 본문 비공개|첨부파일/);
    await s.crm.archive(row.id, s.owner, 1, true);
    await s.crm.intake(row.source, "new");
  }
  assert.equal(s.rows(erpActivity).filter((a) => a.action === "import").length, 2);
  assert.equal((await s.crm.cards()).length, 0);
});
test("CSV는 조회 조건·권한을 다시 적용하고 수식, 인용부호와 줄바꿈을 처리한다", async () => {
  const s = setup();
  const a = await s.create("=계산"), b = await s.create("다른 상담"), c = await s.create("보관 상담");
  await s.crm.update(b.id, s.owner, { expectedVersion: 1, assignedTo: s.member });
  await s.crm.archive(c.id, s.owner, 1, true);
  const chunks: string[] = [];
  await s.crm.export(s.owner, "opportunities", { q: "계산", assignedTo: s.owner }, (str) => chunks.push(str));
  const csv = chunks.join("");
  assert.match(csv, /^\uFEFF/);
  assert.match(csv, /"'=계산"/);
  assert.doesNotMatch(csv, /다른 상담|보관 상담/);
  assert.equal(csvCell('두 줄\n"인용",'), '"두 줄\r\n""인용"","');
  for (const c of ["=", "-", "+", "@"]) assert.ok(csvCell(" \t" + c + "1").startsWith("\"'"));
  await assert.rejects(s.crm.export(randomUUID(), "tasks", { status: "open" }, () => assert.fail()), {
    status: 403,
  });
  assert.ok(s.rows(erpActivity).some((r) => r.staffId === s.owner && r.action === "read"));
  assert.equal((await s.crm.detail(a.id)).expectedWon, null);
});
test("슬랙과 MCP용 조회는 20건·hasMore로 나뉘고 원문 연락처·메모 비밀을 가린다", async () => {
  const s = setup();
  for (let i = 0; i < 21; i++) {
    const { id } = await s.create("상담");
    const row = s.rows(erpOpportunities).find((r) => r.id === id)!;
    row.title = "담당 secret@example.invalid";
    row.contactEmail = "private@example.invalid";
    await s.crm.schedule(
      s.owner,
      newTask.parse({
        entity: "opportunity",
        entityId: id,
        body: "일정 확인",
        dueOn: "2026-12-04",
        requestKey: randomUUID(),
      }),
    );
    s.rows(erpTasks).at(-1)!.body = "password: unsafe";
  }
  for (const tool of ["find_opportunities", "find_tasks"] as const) {
    const first = await s.crm.toolRows(tool, undefined, 0, 20),
      last = await s.crm.toolRows(tool, undefined, 20, 20);
    assert.deepEqual([first.items.length, first.hasMore, last.items.length, last.hasMore], [
      20,
      true,
      1,
      false,
    ]);
    assert.doesNotMatch(JSON.stringify(first), /secret@example|private@example|unsafe/);
    assert.match(JSON.stringify(first), /가림/);
  }
});

test("슬랙과 MCP 전송은 같은 직원용 영업 조회를 사용하고 기존 MCP 동의만 있는 연결은 거절한다", async () => {
  const s = setup(), store = new DrizzleErpStore(s.db), { id } = await s.create(), user = "U12345678";
  s.rows(erpOpportunities)[0].title = "담당 test@example.invalid";
  await s.crm.schedule(
    s.member,
    newTask.parse({
      entity: "opportunity",
      entityId: id,
      body: "통화 확인",
      dueOn: "2026-12-08",
      requestKey: randomUUID(),
    }),
  );
  const auth = {
    staffId: s.member,
    connectionId: randomUUID(),
    clientId: "fixture",
    role: "member" as const,
    scopes: ["erp:read"],
    expiresAt: 2e9,
  };
  const tools = ["find_opportunities", "find_tasks"] as const;
  const slack = createToolExecutor(user, async (url, init) => {
    const tool = tools.find((t) => new URL(String(url)).pathname === "/api/erp/bot/crm/" + t);
    assert.ok(tool);
    assert.equal(new Headers(init?.headers).get("X-ERP-Slack-User-Id"), user);
    return Response.json(await store.crm.toolRows(tool, undefined, 0, 20));
  }, { baseUrl: "https://erp.invalid", token: "fixture", team: "T1" });
  for (const name of tools) {
    await assert.rejects(readTool(store, auth, name, {}, "test-key"), { reason: "denied" });
    const mcp = await readTool(
      store,
      { ...auth, scopes: [...auth.scopes, "erp:crm:read"] },
      name,
      {},
      "test-key",
    );
    const bot = await slack({ id: "fixture", name, input: {} });
    assert.ok(!bot.is_error);
    const page = JSON.parse(String(bot.content));
    assert.deepEqual(
      page.items.map((r: { id: string }) => r.id),
      (mcp.structuredContent.items as { id: string }[]).map((r) => r.id),
    );
    assert.equal(page.hasMore, mcp.structuredContent.hasMore);
    assert.doesNotMatch(JSON.stringify([mcp, bot]), /test@example/);
    assert.match(JSON.stringify(bot), /가림/);
  }
});

test("과거 영업 활동의 이메일은 상세에서도 가리고 보관 후 이력을 보존한다", async () => {
  const s = setup(), { id } = await s.create(), store = new DrizzleErpStore(s.db);
  await store.note("opportunity", id, "담당 secret@example.invalid", s.owner);
  await s.crm.archive(id, s.owner, 1, true);
  const history = await store.activity("opportunity", id);
  assert.ok(history.some((r) => r.action === "archive"));
  assert.doesNotMatch(JSON.stringify(history), /secret@example/);
  assert.ok(history.some((r) => r.note?.includes("가림")));
});

test("CRM 저장이 지연되어도 홈페이지는 두 확인 메일 처리 후 저장된 접수를 응답한다", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
      release = resolve;
    }),
    saved = { id: "새 예약" },
    events: string[] = [];
  try {
    const result = await Promise.race([
      acknowledgeIntake(
        "booking",
        saved,
        async () => events.push("담당"),
        async () => events.push("고객"),
        async () => {
          events.push("시도");
          await waiting;
        },
      ),
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);
    assert.equal(result, saved);
    assert.deepEqual(new Set(events), new Set(["시도", "담당", "고객"]));
  } finally {
    release();
  }
});

test("담당 변경과 보관·복원은 대표 또는 현재 담당자만 하고 담당 전후 ID를 보존한다", async () => {
  const s = setup(), { id } = await s.create();
  await assert.rejects(s.crm.update(id, s.member, { assignedTo: s.member, expectedVersion: 1 }), {status:403});
  await assert.rejects(s.crm.archive(id, s.member, 1, true), {status:403});
  assert.equal((await s.crm.detail(id)).version, 1);
  await s.crm.update(id, s.member, { title:"상담 정리", expectedVersion:1 });
  await s.crm.archive(id, s.owner, 2, true);
  await assert.rejects(s.crm.archive(id, s.member, 3, false), {status:403});
  await s.crm.archive(id, s.owner, 3, false);
  await s.crm.update(id, s.owner, { assignedTo:s.member, expectedVersion:4 });
  await s.crm.update(id, s.member, { assignedTo:s.owner, expectedVersion:5 });
  assert.deepEqual(s.rows(erpActivity).filter(a => a.changes).map(a => a.changes.assignedTo),
    [[s.owner,s.member],[s.member,s.owner]]);
  await assert.rejects(s.crm.move(id, s.member, {stage:"lost",reason:"의사 변경",expectedVersion:6}), {status:403});
});

test("실패 전이와 열린 할 일 보관은 함께 확정되고 재개 후에도 자동 복원되지 않는다", async () => {
  const s = setup(), {id} = await s.create(), other = await s.create("다른 기회");
  const schedule = (entityId: string, dueOn: string) => s.crm.schedule(s.member,newTask.parse({
    entity:"opportunity",entityId,body:"방문 확인",dueOn,requestKey:randomUUID(),
  }));
  const done = await schedule(id,"2026-12-01");
  await s.crm.changeTask(done.id, s.owner, {expectedVersion:1},true);
  const past=await schedule(id,"2026-12-01"), today=await schedule(id,"2026-12-03");
  const unrelated=await schedule(other.id,"2026-12-03");
  s.failCommitWhen(rows => rows.erp_opportunities.some(r => r.stage==="lost"));
  const lost={stage:"lost" as const,reason:"진행 중단",expectedVersion:1};
  await assert.rejects(s.crm.move(id,s.owner,lost));
  assert.equal(s.rows(erpTasks).filter(r=>r.archivedAt).length,0);
  await s.crm.move(id,s.owner,lost);
  assert.deepEqual(s.rows(erpTasks).filter(r=>r.archivedAt).map(r=>r.id).sort(),[past.id,today.id].sort());
  assert.ok(s.rows(erpActivity).some(a=>a.entityId===id && a.note?.includes("열린 할 일 2건 보관")));
  const day=await s.crm.today(undefined,new Date("2026-12-03T03:00:00Z"));
  assert.equal(day.overdue.length,0);assert.deepEqual(day.today.map(v=>v.id),[unrelated.id]);
  await assert.rejects(schedule(id,"2026-12-03"),{status:409});
  // 이전 버전에서 이미 실패 처리한 기회에 남은 할 일도 재개 전에 닫는다.
  s.rows(erpTasks).find(r=>r.id===past.id)!.archivedAt=null;
  assert.equal((await s.crm.today(undefined,new Date("2026-12-03T03:00:00Z"))).overdue.length,0);
  await s.crm.move(id,s.owner,{stage:"consult",expectedVersion:2,reason:"다시 상담"});
  assert.deepEqual((await s.crm.tasks({entityId:id,status:"all"})).map(v=>v.id),[done.id]);
});

test("재개 사유 원문은 안전한 메모로 저장하고 활동 조회에서만 연락처를 가린다", async () => {
  const s=setup(), {id}=await s.create(), store=new DrizzleErpStore(s.db);
  await s.crm.move(id,s.owner,{stage:"lost",expectedVersion:1,reason:"대기"});
  await s.crm.move(id,s.owner,{stage:"consult",expectedVersion:2,reason:"담당 contact@example.invalid 회신"});
  assert.ok(s.rows(erpActivity).some(a=>a.note?.includes("contact@example.invalid 회신")));
  const history=await store.activity("opportunity",id);
  assert.doesNotMatch(JSON.stringify(history),/contact@example/);
  assert.ok(history.some(a=>a.note?.includes("가림")));
});

test("동명 후보를 확인한 뒤 같은 이름의 별도 거래처를 한 번만 연결한다", async () => {
  const s=setup(), {id}=await s.create();
  const prior=randomUUID();s.rows(erpClients).push({id:prior,name:"도시정원"});
  assert.equal((await s.crm.quickClient(id,s.owner,1,"도시정원")).candidates[0].id, prior);
  const created=await s.crm.quickClient(id,s.owner,1,"도시정원",true);
  assert.ok(created.id && created.id!==prior);
  assert.equal((await s.crm.detail(id)).clientId,created.id);
  await assert.rejects(s.crm.quickClient(id,s.owner,1,"도시정원",true),{status:409});
  assert.equal(s.rows(erpClients).filter(c=>c.name==="도시정원").length,2);
});

test("보관된 기회 메모는 409로 거절하고 복원 후 다시 허용한다", async () => {
  const s=setup(), {id}=await s.create(), store=new DrizzleErpStore(s.db);
  await s.crm.archive(id,s.owner,1,true);
  await assert.rejects(store.note("opportunity",id,"기록",s.member),{status:409});
  assert.equal(s.rows(erpActivity).filter(a=>a.action==="note").length,0);
  await s.crm.archive(id,s.owner,2,false);
  await store.note("opportunity",id,"복원 후 메모",s.member);
  assert.equal(s.rows(erpActivity).filter(a=>a.action==="note").length,1);
});

test("두 메일 및 즉시 CRM 접수 실패 로그는 오류 이름·코드만 보존한다", async t => {
  const warnings=t.mock.method(console,"warn",()=>{});
  const fail=async()=>{ throw Object.assign(new TypeError("개인 주소 abc@example.invalid"),{code:"ETIMEDOUT",response:"비공개 본문"}); };
  const row={id:"원본",email:"abc@example.invalid"};
  assert.equal(await acknowledgeIntake("b2b",row,fail,fail,fail),row);
  assert.equal(warnings.mock.callCount(),3);
  for(const call of warnings.mock.calls) assert.deepEqual(call.arguments.at(-1),{name:"TypeError",code:"ETIMEDOUT"});
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(c=>c.arguments)),/개인 주소|@|비공개 본문/);
});

test("한 예약의 대조 실패는 다음 예약이나 B2B 접수를 막지 않고 실패 건수를 반환한다", async t => {
  const s=setup(), start=new Date("2026-12-03");
  s.rows(erpCrmIntake).push({id:1,activeFrom:start.toISOString()});
  s.rows(bookings).push({id:"a",createdAt:start},{id:"b",createdAt:start});
  s.rows(b2bProposals).push({id:"c",createdAt:start});
  const seen:string[]=[];
  t.mock.method(s.crm,"intake",async (source:string,id:string)=>{
    seen.push(source+id);
    if(id==="a") throw Object.assign(Error("내용 hidden@example.invalid"),{cause:{code:"55P03"}});
  });
  const logs=t.mock.method(console,"warn",()=>{});
  assert.deepEqual(await s.crm.reconcile(),{attempted:3,failed:1,failedSources:0,timedOut:false});
  assert.deepEqual(seen,["bookinga","b2bc","bookingb"]);
  assert.deepEqual(logs.mock.calls[0].arguments.at(-1),{name:"Error",code:"55P03"});
  assert.deepEqual(await s.crm.reconcile(Date.now()-1),{attempted:0,failed:0,failedSources:0,timedOut:true});
});
