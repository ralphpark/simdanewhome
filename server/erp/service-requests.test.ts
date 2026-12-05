import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { b2bProposals, bookings } from "../../shared/schema";
import {
  erpClients,
  erpOpportunities,
  erpSites,
  erpStaff,
  erpTasks,
  erpVisits,
  fieldPhotos,
  requestVisits,
  serviceRequests,
} from "../../shared/erp-schema";
import { assignFieldFollowups } from "./field-followups";
import { ServiceRequests } from "./service-requests";
import { FieldPhotos } from "./field-photos";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
function setup() {
  const f = fixtureDatabase(),
    staff = randomUUID(),
    other = randomUUID(),
    owner = randomUUID(),
    site = randomUUID(),
    client = randomUUID();
  f.rows(erpStaff).push(
    ...[staff, other, owner].map((id) => ({
      id,
      name: id,
      active: true,
      role: id === owner ? "owner" : "member",
    })),
  );
  f.rows(erpSites).push({ id: site, clientId: client, name: "본관" });
  f.rows(erpClients).push({ id: client, name: "사업장" });
  const svc = new ServiceRequests(f.db, () => new Date("2026-12-04T05:00:00Z"));
  const input = () => ({
    key: randomUUID(),
    siteId: site,
    clientId: client,
    assignedTo: staff,
    body: "잎이 노래요",
    channel: "phone",
    priority: "normal",
  });
  return { f, svc, staff, other, owner, site, client, input };
}
test("전화·메일·카톡·홈페이지 재시도와 원 문의 중복은 같은 접수, 긴급 할 일은 한 건", async () => {
  const { f, svc, staff, input } = setup();
  for (const channel of ["phone", "email", "kakao"]) {
    const data = { ...input(), channel, priority: channel === "phone" ? "urgent" : "normal" };
    const ids = await Promise.all([svc.create(staff, data), svc.create(staff, data)]);
    assert.deepEqual(ids[0], ids[1]);
    await assert.rejects(svc.create(staff, { ...data, body: "다른 내용" }));
  }
  for (const [kind, table] of [["booking", bookings], ["b2b", b2bProposals]] as const) {
    const id = randomUUID();
    f.rows(table).push({ id });
    f.rows(erpOpportunities).push({ id: randomUUID(), source: kind, sourceId: id, assignedTo: staff });
    const data = { ...input(), channel: "web", sourceKind: kind, sourceId: id };
    assert.deepEqual(await svc.create(staff, data), await svc.create(staff, { ...data, key: randomUUID() }));
  }
  assert.equal(f.rows(serviceRequests).length, 5);
  assert.equal(f.rows(erpTasks).length, 1);
  assert.equal((await svc.list({ id: staff, role: "member" }, undefined, true)).length, 1);
});
test("한 요청의 동시 방문 생성·다수 요청 연결·연기·취소 뒤 다른 방문 재접수", async () => {
  const { svc, f, staff, input } = setup(),
    { id } = await svc.create(staff, input()),
    another = await svc.create(staff, input());
  const c = {
    action: "schedule",
    key: randomUUID(),
    date: "2026-12-05",
    startsAt: "09:00",
    endsAt: "10:00",
    version: 1,
  };
  await Promise.all([svc.change(id, staff, c), svc.change(id, staff, c)]);
  const visit = f.rows(erpVisits)[0].id;
  assert.equal(f.rows(erpVisits).length, 1);
  assert.equal(f.rows(requestVisits).length, 1);
  await svc.change(another.id, staff, { action: "link", version: 1, visitId: visit });
  await f.db.update(erpVisits).set({ state: "postponed" }).where(eq(erpVisits.id, visit));
  assert.equal(f.rows(requestVisits).filter((r) => !r.releasedAt).length, 2);
  await f.db.update(erpVisits).set({ state: "missed" }).where(eq(erpVisits.id, visit));
  assert.ok(f.rows(requestVisits).every((r) => r.releasedAt));
  assert.ok(f.rows(serviceRequests).every((r) => r.state === "received"));
  await svc.change(id, staff, { ...c, key: randomUUID(), version: 3 });
  assert.equal(f.rows(requestVisits).length, 3);
  assert.equal(f.rows(erpVisits).length, 2);
});
test("비방문 해결은 사유, 종결은 원 채널 회신이 필요하고 철회는 대표만 가능", async () => {
  const { svc, staff, owner, input } = setup(), { id } = await svc.create(staff, input());
  await assert.rejects(svc.change(id, staff, { action: "resolve", version: 1, result: "전화 안내" }));
  await svc.change(id, staff, {
    action: "resolve",
    version: 1,
    result: "전화 안내",
    remoteReason: "방문 불필요",
  });
  for (
    const p of [{ action: "exception", reason: "철회" }, {
      action: "close",
      replyVia: "email",
      replySummary: "회신",
    }, { action: "close", replyVia: "phone" }]
  ) await assert.rejects(async () => svc.change(id, staff, { ...p, version: 2 }));
  await svc.change(id, staff, { action: "close", version: 2, replyVia: "phone", replySummary: "안내 완료" });
  const d = await svc.detail(id, staff);
  assert.equal(d.r.state, "closed");
  assert.equal(d.r.repliedBy, staff);
  const next = await svc.create(staff, { ...input(), previousId: id });
  assert.equal((await svc.detail(next.id, staff)).r.previousId, id);
  await svc.change(next.id, owner, { action: "exception", version: 1, reason: "고객 철회" });
});
test("요청·봇·사진 열람은 담당 범위와 부모를 검사하고 원문을 봇에 반환하지 않는다", async () => {
  const { svc, staff, other, site, f, input } = setup(),
    { id } = await svc.create(staff, input()),
    p = randomUUID();
  const photos = new FieldPhotos(f.db, undefined, () => undefined);
  f.rows(fieldPhotos).push({ id: p, siteId: site, requestId: id, state: "ready" });
  assert.equal((await photos.inspect({ kind: "request", id }, staff)).photos.length, 1);
  await assert.rejects(photos.inspect({ kind: "request", id }, other));
  const second = await svc.create(staff, input());
  await assert.rejects(photos.stream({ kind: "request", id: second.id }, staff, p, true));
  const rows = await svc.toolRows({ id: staff, role: "member" }, 0, 20);
  assert.equal(rows.items.length, 2);
  assert.ok(!JSON.stringify(rows).includes("노래요"));
  assert.equal((await svc.toolRows({ id: other, role: "member" }, 0, 20)).items.length, 0);
});

test("긴급 요청은 대표 로그인 잠금·비활성 중에도 접수하고 종결할 때 할 일 버전을 올린다", async () => {
  for (const active of [true, false]) {
    const s = setup(), owner = () => s.f.rows(erpStaff).find(r => r.id === s.owner)!;
    Object.assign(owner(), {active, lockedUntil: "2099-01-01T00:00:00Z"});
    const { id } = await s.svc.create(s.staff, { ...s.input(), priority: "urgent" });
    assert.equal(s.f.rows(serviceRequests)[0].state, "received");
    assert.equal(s.f.rows(erpTasks).length, active ? 1 : 0);
    owner().active = true;
    await s.f.db.transaction(tx => assignFieldFollowups(tx));
    await s.svc.change(id, s.staff, { action: "resolve", version: 1, result: "처리", remoteReason: "전화" });
    await s.svc.change(id, s.staff, { action: "close", version: 2, replyVia: "phone", replySummary: "안내" });
    await s.f.db.transaction(tx => assignFieldFollowups(tx));
    assert.equal(s.f.rows(erpTasks).length, 1);
    const [task] = s.f.rows(erpTasks);
    assert.equal(task.assignedTo, s.owner);
    assert.ok(task.completedAt);
    assert.equal(task.version, 2);
  }
});
