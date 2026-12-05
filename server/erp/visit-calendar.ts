import { getHolidayNames, isHoliday } from "@hyunbinseo/holidays-kr";
import { plusDays } from "../../shared/erp-subscriptions";
import { and, gte, isNull, lt } from "drizzle-orm";
import { erpClosedDays } from "../../shared/erp-schema";
import type { BillingDb } from "./billing-records";
import { intakeError } from "./intake-log";
type CalendarDb = Pick<BillingDb, "transaction">;
export const holidaySource = "@hyunbinseo/holidays-kr 5.2027.2";
type Holidays = Record<string, string[] | null>;
function closedDay(day: string, days: Holidays) {
  return [0, 6].includes(new Date(day + "T00:00:00Z").getUTCDay()) || !!days[day]?.length;
}
export async function holidays(from: string, to: string, db?: CalendarDb, today?: string): Promise<Holidays> {
  const days: Record<string, string[] | null> = {};
  for (let day = from; day < to; day = plusDays(day, 1)) {
    try {
      if (await isHoliday(day)) days[day] = Array.from(await getHolidayNames(day) ?? []);
    } catch (e) {
      if (!(e instanceof RangeError) || !e.message.startsWith("No preset for year ")) throw e;
      days[day] = null;
    }
  }
  if (db) {
    // 규칙 확정 거래에서도 선택 표가 없으면 이 조회만 되돌린다.
    const company = await db.transaction((tx) =>
      tx.select().from(erpClosedDays).where(
        and(
          gte(erpClosedDays.closedOn, from),
          lt(erpClosedDays.closedOn, to),
          isNull(erpClosedDays.archivedAt),
        ),
      )
    ).catch((error) => {
      if (intakeError(error).code === "42P01") return [];
      throw error;
    });
    for (const row of company) {
      days[row.closedOn] = [
        ...(days[row.closedOn] === null ? ["공휴일 미확인"] : days[row.closedOn] ?? []),
        row.name,
      ];
    }
  }
  if (today && closedDay(from, days)) {
    let start = from;
    while (start > today) {
      const end = start;
      start = [today, plusDays(end, -7)].sort().at(-1)!;
      Object.assign(days, await holidays(start, end, db));
      if (holidayNotice(end, days, start).previous) break;
    }
  }
  return days;
}

export function holidayNotice(day: string, days: Holidays, today: string) {
  const unknown = days[day] === null;
  const closed = closedDay(day, days);
  let previous: string | null = null;
  if (closed) {
    for (let d = plusDays(day, -1); d >= today; d = plusDays(d, -1)) {
      if (!closedDay(d, days)) {
        previous = d;
        break;
      }
    }
  }
  return {
    closed,
    unknown: unknown || !!days[day]?.includes("공휴일 미확인"),
    names: days[day] ?? [],
    previous,
  };
}
