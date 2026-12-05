import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  closedDayInput,
  occurrences,
  type RuleInput,
  ruleInput,
  ruleSuggestion,
} from "../../shared/erp-visit-rules";
import { VisitGeneration } from "./visit-generation";
import { holidayNotice, holidays } from "./visit-calendar";
import { fixtureDatabase } from "./test-helpers/billing-fixture";
import { erpStaff } from "../../shared/erp-schema";
const rule: RuleInput = {
  cadence: "weekly",
  assignedTo: randomUUID(),
  validFrom: "2026-01-01",
  weekday: 1,
  anchorWeek: null,
  firstN: null,
  secondN: null,
  secondWeekday: null,
  startsAt: null,
  endsAt: null,
};
test("방문 규칙은 서명·현장 일치만 제안하고 수동·요일·월 두 슬롯·시간대를 검증한다", () => {
  assert.equal(ruleSuggestion("격주 수요일", "월 2회"), null);
  assert.equal(ruleSuggestion("필요시 방문", null), null);
  assert.deepEqual(ruleSuggestion("월 2회", "월 2회"), { cadence: "monthly-nth", firstN: 1, secondN: 3 });
  assert.deepEqual(ruleSuggestion("월 1회", null), { cadence: "monthly-nth" });
  assert.deepEqual(ruleSuggestion("비정기", "비정기"), { cadence: "manual" });
  for (
    const change of [
      { weekday: null },
      { startsAt: "10:00" },
      { startsAt: "11:00", endsAt: "10:00" },
      { cadence: "biweekly", anchorWeek: "2027-01-05" },
      { cadence: "monthly-nth", firstN: 4, secondN: -1, secondWeekday: 1 },
      { cadence: "monthly-nth", firstN: 1, secondN: 1, secondWeekday: 1 },
    ]
  ) {
    assert.equal(ruleInput.safeParse({ ...rule, ...change }).success, false);
  }
  assert.ok(
    ruleInput.safeParse({ ...rule, cadence: "monthly-nth", firstN: 4, secondN: -1, secondWeekday: 2 })
      .success,
  );
  assert.deepEqual(
    occurrences({ ...rule, cadence: "manual", weekday: null }, "2027-01-01", "2027-03-01"),
    [],
  );
});
test("주1·격주 기준 월요일과 ISO 연말·월1·월2·마지막 요일·윤년은 서울 달력 날짜와 안정된 회차 키를 쓴다", () => {
  assert.deepEqual(occurrences({ ...rule, weekday: 5 }, "2027-01-01", "2027-01-09"), [
    { day: "2027-01-01", key: "W/2026-12-28" },
    { day: "2027-01-08", key: "W/2027-01-04" },
  ]);
  assert.deepEqual(
    occurrences({ ...rule, cadence: "biweekly", anchorWeek: "2027-01-04" }, "2026-12-14", "2027-01-18"),
    [
      { day: "2026-12-21", key: "B/2026-12-21" },
      { day: "2027-01-04", key: "B/2027-01-04" },
    ],
  );
  const monthly = { ...rule, cadence: "monthly-nth" as const, firstN: 1, weekday: 2 };
  assert.deepEqual(occurrences(monthly, "2027-01-01", "2027-02-01"), [{
    day: "2027-01-05",
    key: "M/2027-01/1",
  }]);
  assert.deepEqual(occurrences({ ...monthly, secondN: 3, secondWeekday: 4 }, "2027-01-01", "2027-02-01"), [{
    day: "2027-01-05",
    key: "M/2027-01/1",
  }, { day: "2027-01-21", key: "M/2027-01/2" }]);
  assert.deepEqual(occurrences({ ...monthly, firstN: -1 }, "2028-02-01", "2028-03-01"), [{
    day: "2028-02-29",
    key: "M/2028-02/1",
  }]);
});
test("법정·대체 공휴일과 회사 휴무는 약속 날짜를 유지하고 확인된 앞 영업일만 제안한다", async () => {
  const f = fixtureDatabase(), srv = new VisitGeneration(f.db), owner = randomUUID(), member = randomUUID();
  f.rows(erpStaff).push({ id: owner, role: "owner", active: true }, {
    id: member,
    role: "member",
    active: true,
  });
  await assert.rejects(srv.changeClosed(member, "2026-04-30", "회사 휴무"), { status: 403 });
  await srv.changeClosed(
    owner,
    "2026-04-30",
    closedDayInput.parse({ day: "2026-04-30", name: " 회사 휴무 " }).name,
  );
  let days = await srv.calendar("2026-04-27", "2026-05-02");
  assert.deepEqual(holidayNotice("2026-05-01", days, "2026-04-27"), {
    closed: true,
    unknown: false,
    names: ["노동절"],
    previous: "2026-04-29",
  });
  await srv.changeClosed(owner, "2026-04-30", null);
  days = await srv.calendar("2026-04-27", "2026-05-02");
  assert.equal(holidayNotice("2026-05-01", days, "2026-04-27").previous, "2026-04-30");
  days = await srv.calendar("2026-10-01", "2026-10-06");
  assert.ok(days["2026-10-05"]?.includes("대체공휴일(개천절)"));
  assert.equal(holidayNotice("2026-10-05", days, "2026-10-01").previous, "2026-10-02");
  assert.equal((await srv.calendar("2028-02-29", "2028-03-01"))["2028-02-29"], null);
  await srv.changeClosed(owner, "2028-02-29", "임시 휴무");
  days = await srv.calendar("2028-02-26", "2028-03-01");
  assert.deepEqual(holidayNotice("2028-02-29", days, "2028-02-26"), {
    unknown: true,
    closed: true,
    names: ["공휴일 미확인", "임시 휴무"],
    previous: "2028-02-28",
  });
  assert.equal(holidayNotice("2028-02-29", days, "2028-02-29").previous, null);
  await srv.changeClosed(owner, "2028-02-28", "연휴");
  const later = new VisitGeneration(f.db, () => new Date("2028-02-24T15:00:00Z"));
  const next = await later.calendar("2028-02-29", "2028-03-01");
  assert.equal(holidayNotice("2028-02-29", next, "2028-02-25").previous, "2028-02-25");
});

test("회사 휴무 표가 준비되지 않으면 패키지 공휴일을 반환하고 열 또는 다른 오류는 전달한다", async () => {
  const missing = (code: string) => ({
    transaction: async () => {
      throw Object.assign(Error("준비 중"), { cause: { code,message:'relation "public.erp_closed_days" does not exist' } });
    },
  });
  const days = await holidays("2026-05-01", "2026-05-02", missing("42P01") as any, "2026-04-30");
  assert.deepEqual(days["2026-05-01"], ["노동절"]);
  assert.equal(holidayNotice("2026-05-01", days, "2026-05-01").previous, null);
  await assert.rejects(holidays("2026-05-01", "2026-05-02", missing("42703") as any));
});
test("운영 SQL은 방문·활동 원본을 양방향 비교하고 회차·연결·규칙·소유자 및 접근 권한을 검사한다", () => {
  const sql = readFileSync("docs/erp/PHASE2B-02.sql", "utf8");
  for (
    const value of [
      "BEGIN;",
      "COMMIT;",
      "EXCEPT ALL",
      "has_any_column_privilege",
      "has_table_privilege",
      "pg_policy",
      "simda_app",
      "erp_visit_once_per_slot",
      "erp_visit_rule_contract",
      "visit_rule_fixed",
      "visit_origin_fixed",
      "visit_link_fixed",
      "ENABLE ROW LEVEL SECURITY",
      "FROM PUBLIC,anon,authenticated",
      "erp_visit_generation_queue",
    ]
  ) assert.ok(sql.includes(value), value);
  assert.doesNotMatch(sql, /DELETE FROM|TRUNCATE TABLE|DROP TABLE/i);
});
