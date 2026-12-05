import test from "node:test";
import express from "express";
import { once } from "node:events";
import { visitBotRoutes, visitRoutes } from "./visit-routes";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { overlaps, VisitService } from "./visits";
import { holidays } from "./visit-calendar";
import { reminderWindow, VisitReminders } from "./visit-reminders";
import {
  erpActivity,
  erpAssetReplacements,
  erpClients,
  erpSiteAssets,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisitReminders,
  erpVisits,
  signContracts,
} from "../../shared/erp-schema";
import {
  createVisit,
  editVisit,
  mapLinks,
  newAsset,
  patchAsset,
  replaceAsset,
  visitRange,
} from "../../shared/erp-visits";
import { csvLine } from "./crm";
import { readTool } from "./tool-reads";
import { DrizzleErpStore } from "./store";
import { type Authority, visitScope } from "./mcp/oauth";
function fixture() {
  const f = fixtureDatabase(),
    me = { id: randomUUID(), role: "member" as const },
    owner = { id: randomUUID(), role: "owner" as const },
    client = randomUUID(),
    site = randomUUID(),
    other = randomUUID();
  f.rows(erpStaff).push({ ...me, active: true, name: "직원" }, { ...owner, active: true, name: "대표" });
  f.rows(erpClients).push({ id: client, name: "시험 회사", ownerStaffId: me.id });
  f.rows(erpSites).push({ id: site, clientId: client, name: "본관", address: "시험로 2" }, {
    id: other,
    clientId: client,
    name: "별관",
  });
  const v = new VisitService(f.db, () => new Date("2026-12-05T09:00:00Z"));
  const command = (o: object = {}) =>
    createVisit.parse({
      requestKey: randomUUID(),
      siteId: site,
      dueOn: "2026-12-06",
      startsAt: "10:00",
      endsAt: "11:00",
      ...o,
    });
  return { ...f, me, owner, site, other, client, v, command };
}
test("공휴일 비동기 조회와 서울 월요일 범위·지도 주소 인코딩", async () => {
  for (
    const [d, title] of [["2026-05-01", "노동절"], ["2026-07-17", "제헌절"], [
      "2026-10-05",
      "대체공휴일(개천절)",
    ]]
  ) {
    assert.deepEqual((await holidays(d, d.slice(0, 8) + String(+d.slice(8) + 1).padStart(2, "0")))[d], [
      title,
    ]);
  }
  assert.deepEqual(await holidays("2028-01-01", "2028-01-03"), { "2028-01-01": null, "2028-01-02": null });
  assert.deepEqual(visitRange("2027-01-03", "week"), { from: "2026-12-28", to: "2027-01-04" });
  const addr = "서울 숲길 & #5/2";
  assert.deepEqual(
    mapLinks(addr).map((r) => r[1]),
    ["https://map.kakao.com/link/search/", "https://map.naver.com/p/search/"].map((x) =>
      x + encodeURIComponent(addr)
    ),
  );
  assert.deepEqual(mapLinks(null), []);
});
test("날짜와 시간대 경계·양끝 검증·사유·미정 충돌", () => {
  const s = { dueOn: "2026-12-05", startsAt: "10:00", endsAt: "11:00" };
  assert.equal(overlaps(s, { ...s, startsAt: "11:00", endsAt: "12:00" }), false);
  assert.ok(overlaps(s, { ...s, startsAt: null, endsAt: null }));
  assert.ok(!overlaps(s, { ...s, dueOn: null }));
  assert.ok(!editVisit.safeParse({ action: "cancel", expectedVersion: 1, reason: "  " }).success);
  assert.ok(
    !editVisit.safeParse({ action: "postpone", expectedVersion: 1, ...s, endsAt: "09:00", reason: "변경" })
      .success,
  );
});
test("직원 겹침 확인은 충돌 판에만 유효하고 재시도·알림 예약은 한 번", async () => {
  const s = fixture(), input = s.command();
  const [a, b] = await Promise.all([s.v.create(s.me.id, input), s.v.create(s.me.id, input)]);
  assert.equal(a.id, b.id);
  assert.equal(s.rows(erpVisitReminders).length, 1);
  const second = s.command();
  let key = "";
  await assert.rejects(s.v.create(s.me.id, second), (e: any) => {
    key = e.fields.overlapKey;
    return e.status === 409 && !e.message.includes("본관");
  });
  await s.v.create(s.me.id, { ...second, overlapKey: key, overlapReason: "함께 수행" });
  await assert.rejects(
    s.v.create(s.me.id, { ...s.command(), overlapKey: key, overlapReason: "오래된 경고" }),
    { status: 409 },
  );
  await s.v.create(s.me.id, s.command({ startsAt: "11:00", endsAt: "12:00" }));
  assert.equal(s.rows(erpVisits).length, 3);
  assert.ok(s.rows(erpActivity).some((r) => r.staffId === s.me.id && r.note.includes("함께 수행")));
  await assert.rejects(s.v.create(s.me.id, { ...input, purpose: "다른 내용" }), { status: 409 });
});
test("재배정 동시 버전·타 직원 상세/목록·종료 상태 보호", async () => {
  const s = fixture(), { id } = await s.v.create(s.me.id, s.command());
  await assert.rejects(
    s.v.change(s.me.id, id, { action: "assign", assignedTo: s.owner.id, expectedVersion: 1 }),
    { status: 403 },
  );
  const results = await Promise.allSettled([
    s.v.change(s.owner.id, id, { action: "assign", assignedTo: s.owner.id, expectedVersion: 1 }),
    s.v.change(s.me.id, id, { action: "cancel", expectedVersion: 1, reason: "고객 요청" }),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  await assert.rejects(s.v.detail(s.me, id), { status: 404 });
  assert.deepEqual(
    await s.v.list(s.me, { ...visitRange("2026-12-06", "today"), bucket: "range", assignedTo: s.owner.id }),
    [],
  );
  await s.v.change(s.owner.id, id, { action: "complete", expectedVersion: 2, actualOn: "2026-12-05" });
  assert.equal((await s.v.detail(s.owner, id)).completedAt, "2026-12-05T09:00:00.000Z");
  await assert.rejects(
    s.v.change(s.owner.id, id, { action: "cancel", expectedVersion: 3, reason: "닫힌 방문" }),
    { status: 409 },
  );
});
test("미정 연기·재조정 할 일과 실제 방문일, 지난 미완료·사유별 전이", async () => {
  const s = fixture(), { id } = await s.v.create(s.me.id, s.command({ dueOn: "2026-12-03" }));
  const filter = { ...visitRange("2026-12-05", "week"), bucket: "overdue" as const };
  assert.equal((await s.v.list(s.me, filter)).length, 1);
  await s.v.change(s.me.id, id, {
    action: "postpone",
    dueOn: null,
    startsAt: null,
    endsAt: null,
    expectedVersion: 1,
    reason: "현장 휴무",
  });
  assert.equal((await s.v.list(s.me, { ...filter, bucket: "undated" })).length, 1);
  assert.equal(s.rows(erpTasks).length, 1);
  await s.v.change(s.me.id, id, {
    action: "postpone",
    dueOn: "2026-12-05",
    startsAt: null,
    endsAt: null,
    expectedVersion: 2,
    reason: "담당 확인",
  });
  assert.ok(s.rows(erpTasks)[0].completedAt);
  await s.v.change(s.me.id, id, { action: "miss", expectedVersion: 3, reason: "출입 불가" });
  const next = await s.v.create(s.me.id, s.command({ followsVisitId: id }));
  await s.v.change(s.me.id, next.id, { action: "cancel", expectedVersion: 1, reason: "고객 취소" });
  assert.equal(s.rows(erpVisits)[1].reason, "고객 취소");
});
test("다른 현장 계약 차단·무현장 단건의 대표 근거 확인", async () => {
  const s = fixture(), id = randomUUID();
  s.rows(signContracts).push({
    id,
    clientId: s.client,
    siteId: s.other,
    serviceKind: "once",
    assignedTo: s.me.id,
  });
  await assert.rejects(s.v.create(s.me.id, s.command({ contractId: id })), { status: 409 });
  s.rows(signContracts)[0].siteId = null;
  await assert.rejects(s.v.create(s.me.id, s.command({ contractId: id, siteConfirmReason: "확인" })), {
    status: 409,
  });
  await s.v.create(s.owner.id, s.command({ contractId: id, siteConfirmReason: "대표 현장 확인" }));
  assert.equal(s.rows(erpVisits)[0].siteConfirmedBy, s.owner.id);
});
test("부분·전체 교체와 키 재사용 및 실패 시 이력·수량 원복", async () => {
  const s = fixture(),
    input = newAsset.parse({ requestKey: randomUUID(), name: "화분", kind: "pot", quantity: 3 }),
    a = await s.v.addAsset(s.me, s.site, input);
  await s.v.addAsset(s.me, s.site, input);
  await assert.rejects(s.v.addAsset(s.me, s.other, input), { status: 409 });
  const one = replaceAsset.parse({
    requestKey: randomUUID(),
    expectedVersion: 1,
    quantity: 1,
    name: "새 화분",
    workedOn: "2026-12-05",
    reason: "파손",
  });
  const [x, y] = await Promise.all([
    s.v.replace(s.me, s.site, a.id, one),
    s.v.replace(s.me, s.site, a.id, one),
  ]);
  assert.equal(x.id, y.id);
  await assert.rejects(s.v.replace(s.me, s.site, a.id, { ...one, reason: "다른 이유" }), { status: 409 });
  await assert.rejects(
    s.v.replace(s.me, s.site, a.id, { ...one, expectedVersion: 2, requestKey: randomUUID(), quantity: 3 }),
    { status: 409 },
  );
  assert.equal(s.rows(erpSiteAssets)[0].quantity, 2);
  assert.equal(s.rows(erpAssetReplacements).length, 1);
  await s.v.replace(s.me, s.site, a.id, {
    ...one,
    expectedVersion: 2,
    quantity: 2,
    requestKey: randomUUID(),
  });
  assert.equal(s.rows(erpSiteAssets)[0].state, "retired");
  assert.equal(s.rows(erpSiteAssets)[0].quantity, 0);
  assert.equal((await s.v.assets(s.me, s.other, {})).items.length, 0);
  assert.equal((await s.v.assets(s.me, s.site, {})).history.length, 2);
});
test("MCP 방문 읽기는 재동의 범위·행 권한·공개 필드만, CSV는 수식 보호", async () => {
  const s = fixture(),
    store = new DrizzleErpStore(s.db),
    auth = { staffId: s.me.id, role: "member", scopes: ["erp:read"] } as Authority;
  await s.v.create(s.me.id, s.command({ purpose: "숨길 메모" }));
  await s.v.create(s.owner.id, s.command());
  await assert.rejects(readTool(store, auth, "find_visits", {}, "test"), { reason: "denied" });
  auth.scopes.push(visitScope);
  const result = await readTool(
    store,
    auth,
    "find_visits",
    { period: "today" },
    "secret",
    new Date("2026-12-05T15:00Z"),
  );
  const rows = result.structuredContent.items as any[];
  assert.equal(rows.length, 1);
  assert.match(rows[0].link, /\/erp\/visits\//);
  assert.ok(!JSON.stringify(rows).includes("숨길 메모") && !JSON.stringify(rows).includes("시험로"));
  assert.match(csvLine([" =1+1", '식물 "본관"']), /^"' =1\+1","식물 ""본관"""\r\n$/);
});
test("저녁 DM 서울 경계와 운영 SQL의 권한·키·기존 행 보존", () => {
  for (
    const [h, open, closed] of [["08:59", false, false], ["09:00", true, false], ["11:59", true, false], [
      "12:00",
      false,
      true,
    ]] as const
  ) {
    assert.deepEqual(reminderWindow(new Date("2026-12-05T" + h + ":00Z")), {
      open,
      closed,
      tomorrow: "2026-12-06",
    });
  }
  const sql = readFileSync("docs/erp/PHASE2B-01.sql", "utf8");
  for (
    const s of [
      "BEGIN;",
      "COMMIT;",
      "visit_site_check",
      "UNIQUE(staff_id,visit_on)",
      "simda_app",
      "ENABLE ROW LEVEL SECURITY",
      "has_any_column_privilege",
      "EXCEPT ALL",
      "create_visit",
      "erp:visits:read",
    ]
  ) assert.ok(sql.includes(s), s);
});

test("교체 당시 명칭을 유지하고 사용 종료한 대상은 수정할 수 없다", async () => {
  const s = fixture();
  const a = await s.v.addAsset(
    s.me,
    s.site,
    newAsset.parse({ name: "로비 화분", kind: "pot", quantity: 2, requestKey: randomUUID() }),
  );
  const b = await s.v.replace(
    s.me,
    s.site,
    a.id,
    replaceAsset.parse({
      expectedVersion: 1,
      requestKey: randomUUID(),
      name: "분갈이 화분",
      workedOn: s.v.today(),
      quantity: 1,
      reason: "분갈이",
    }),
  );
  const patch = patchAsset.parse({ expectedVersion: 1, kind: "pot", name: "이동한 화분", quantity: 1 });
  await s.v.changeAsset(s.me, s.site, b.id, patch);
  assert.equal((await s.v.assets(s.me, s.site, {})).history[0].newName, "분갈이 화분");
  await s.v.changeAsset(s.me, s.site, b.id, { expectedVersion: 2 });
  await assert.rejects(s.v.changeAsset(s.me, s.site, b.id, { ...patch, expectedVersion: 3 }), {
    status: 409,
  });
  const retired = await s.v.assets(s.me, s.site, { state: "retired" });
  assert.deepEqual(retired.items.map((x) => x.name), ["이동한 화분"]);
});

test("웹 CSV는 현재 필터와 직원 범위, BOM과 수식 이스케이프를 두 목록에 적용한다", async (t) => {
  const s = fixture(), app = express();
  s.rows(erpSites)[0].name = '=본관 "식물"';
  const mine = await s.v.create(s.me.id, s.command({ purpose: "비공개 메모" }));
  const other = await s.v.create(s.owner.id, s.command());
  await s.v.create(s.me.id, s.command({ siteId: s.other, startsAt: "13:00", endsAt: "14:00" }));
  const asset = await s.v.addAsset(
    s.me,
    s.site,
    newAsset.parse({
      requestKey: randomUUID(),
      name: "@화분",
      kind: "pot",
      quantity: 1,
      location: "출입 메모",
    }),
  );
  await s.v.addAsset(
    s.me,
    s.site,
    newAsset.parse({
      requestKey: randomUUID(),
      name: "별도 설비",
      kind: "equipment",
      quantity: 2,
      state: "watch",
    }),
  );
  app.use((_, res, next) => {
    res.locals.erpStaff = s.me;
    next();
  }, visitRoutes(new DrizzleErpStore(s.db)));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  for (
    const [path, expected, escaped] of [
      ["/visits/export.csv?from=2026-12-06&to=2026-12-07&siteId=" + s.site, mine.id, '"\'=본관 ""식물"""'],
      ["/sites/" + s.site + "/assets/export.csv?state=normal", asset.id, '"\'@화분"'],
    ]
  ) {
    const response = await fetch("http://127.0.0.1:" + addr.port + path);
    assert.equal(response.status, 200);
    const buf = Buffer.from(await response.arrayBuffer());
    assert.deepEqual([...buf.subarray(0, 3)], [239, 187, 191]);
    const content = buf.toString("utf8");
    assert.equal(content.trim().split("\r\n").length, 2);
    assert.ok(content.includes(expected) && content.includes(escaped));
    for (const hidden of [other.id, "별도 설비", "비공개 메모", "시험로", "출입 메모"]) {
      assert.ok(!content.includes(hidden));
    }
  }
});

test("봇 중단 후 늦은 DM을 누락 처리하고 송신 중 응답이 끊긴 건은 재전송하지 않는다", async () => {
  const statements: string[] = [];
  const mem = fixtureDatabase((q, args) => {
    statements.push(q);
    if (q.includes("THEN 'missed' ELSE 'off'")) assert.deepEqual(args, ["2026-12-07", "2026-12-07", false]);
    return [];
  });
  const dm = new VisitReminders(mem.db, () => new Date("2026-12-06T01:00Z"));
  assert.equal(await dm.claim(), null);
  assert.ok(statements.some((q) => q.includes("state='review'") && q.includes("state='sending'")));
  assert.ok(statements.some((q) => q.includes("THEN 'missed' ELSE 'off'") && q.includes("visit_on<")));
  assert.ok(!statements.some((q) => q.includes("SKIP LOCKED")));
  assert.equal(await dm.ready(randomUUID(), 1, "U12345678"), null);
});

test("같은 거래처에서도 다른 직원만 배정된 현장은 후보와 관리 대상에서 숨긴다", async () => {
  const s = fixture();
  await s.v.create(s.owner.id, s.command({ siteId: s.other }));
  assert.ok(!(await s.v.options(s.me)).sites.some((p) => p.id === s.other));
  await assert.rejects(s.v.assets(s.me, s.other, {}), { status: 403 });
  await assert.rejects(s.v.create(s.me.id, s.command({ siteId: s.other })), { status: 403 });
});

test("슬랙의 현장명은 담당자가 볼 수 있는 정확한 한 곳으로만 확정한다", async (t) => {
  const s = fixture(), app = express();
  s.rows(erpSites)[1].name = "본관";
  app.use(express.json(), visitBotRoutes(new DrizzleErpStore(s.db), async () => s.me as any));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.status(error.status ?? 400).json({ message: error.message })
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const preview = () =>
    fetch("http://127.0.0.1:" + addr.port + "/visit-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slackUserId: "U12345678",
        dueOn: "2027-01-03",
        siteName: "본관",
        requestKey: randomUUID(),
      }),
    });
  assert.equal((await preview()).status, 409);
  await s.v.create(s.owner.id, s.command({ siteId: s.other }));
  const result = await preview();
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).siteId, s.site);
});
