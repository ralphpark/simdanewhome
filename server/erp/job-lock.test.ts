import assert from "node:assert/strict";
import test from "node:test";
import { withErpJobLock } from "./job-lock";
import { fixtureDatabase } from "./test-helpers/billing-fixture";

const ttl = 15 * 60_000;
function leaseFixture() {
  let now = 0, failDelete = false;
  const leases = new Map<string, { holder: string; expires: number }>();
  const { db } = fixtureDatabase((statement, params) => {
    const query = statement.replace(/\s+/g, " ");
    assert.equal(params.length, 2);
    const [key, holder] = params.map(String);
    assert.match(holder, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
    const current = leases.get(key);
    if (query.startsWith("INSERT")) {
      assert.equal(query, "INSERT INTO public.erp_job_leases (key, holder, expires_at) " +
        "VALUES ($1, $2, now() + interval '15 minutes') " +
        "ON CONFLICT (key) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at " +
        "WHERE erp_job_leases.expires_at < now() RETURNING holder");
      if (current && current.expires >= now) return [];
      leases.set(key, { holder, expires: now + ttl });
      return [{ holder }];
    }
    assert.equal(query, "DELETE FROM public.erp_job_leases WHERE key = $1 AND holder = $2");
    if (failDelete) {
      failDelete = false;
      throw Error("해제 실패");
    }
    if (current?.holder === holder) leases.delete(key);
    return [];
  });
  return { db, leases, advance: (ms: number) => now += ms, failNextDelete: () => failDelete = true };
}

test("동시 실행은 한 번만 획득하고 다른 작업 키는 일반 풀에서 바로 실행한다", async () => {
  const { db, leases } = leaseFixture();
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let runs = 0;
  const work = () => withErpJobLock(db, "A", false, async (pool) => {
    assert.equal(pool, db);
    runs++;
    entered.resolve();
    await finish.promise;
    return true;
  });
  const first = work();
  await entered.promise;
  try {
    assert.equal(await work(), false);
    assert.equal(await withErpJobLock(db, "B", false, async () => true), true);
    assert.equal(runs, 1);
  } finally {
    finish.resolve();
    assert.equal(await first, true);
  }
  assert.equal(leases.size, 0);
});

test("만료된 행은 새 실행이 이어받고 이전 실행이 끝나도 새 보유자의 잠금이 유지된다", async () => {
  const f = leaseFixture();
  const oldEntered = Promise.withResolvers<void>(), oldEnd = Promise.withResolvers<void>();
  const newEntered = Promise.withResolvers<void>(), newEnd = Promise.withResolvers<void>();
  const first = withErpJobLock(f.db, "A", false, async () => {
    oldEntered.resolve();
    await oldEnd.promise;
    return true;
  });
  await oldEntered.promise;
  const previous = f.leases.get("A")!.holder;
  f.advance(ttl + 1);
  const second = withErpJobLock(f.db, "A", false, async () => {
    newEntered.resolve();
    await newEnd.promise;
    return true;
  });
  await newEntered.promise;
  try {
    const current = f.leases.get("A")!.holder;
    assert.notEqual(current, previous);
    oldEnd.resolve();
    assert.equal(await first, true);
    assert.equal(f.leases.get("A")?.holder, current);
    assert.equal(await withErpJobLock(f.db, "A", false, async () => true), false);
  } finally {
    oldEnd.resolve();
    newEnd.resolve();
    assert.equal(await second, true);
  }
  assert.equal(f.leases.size, 0);
});

test("작업 예외를 그대로 전달하고 잠금을 해제해 다음 실행이 즉시 획득한다", async () => {
  const { db, leases } = leaseFixture(), error = Error("작업 실패");
  await assert.rejects(withErpJobLock(db, "A", false, async () => { throw error; }), (e) => e === error);
  assert.equal(leases.size, 0);
  assert.equal(await withErpJobLock(db, "A", false, async () => true), true);
});

test("해제 오류는 작업 결과를 바꾸지 않고 DB 만료 시각이 지난 다음 실행에서 회복한다", async (t) => {
  const log = t.mock.method(console, "warn", () => {});
  const f = leaseFixture(), work = () => withErpJobLock(f.db, "A", false, async () => true);
  f.failNextDelete();
  assert.equal(await work(), true);
  assert.equal(log.mock.callCount(), 1);
  f.advance(ttl);
  assert.equal(await work(), false);
  f.advance(1);
  assert.equal(await work(), true);
  assert.equal(f.leases.size, 0);
});

test("잠금 획득 중 권한이나 연결 오류는 호출자에게 전달한다", async () => {
  const error = Object.assign(Error("연결 실패"), { code: "08006" });
  const { db } = fixtureDatabase(() => { throw error; });
  await assert.rejects(withErpJobLock(db, "A", false, async () => assert.fail()), (e) => e === error);
});
