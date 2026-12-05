import { getHolidayNames, isHoliday } from "@hyunbinseo/holidays-kr";
import { plusDays } from "../../shared/erp-subscriptions";
import { and, gte, isNull, lt } from "drizzle-orm";
import { erpClosedDays } from "../../shared/erp-schema";
import type { BillingDb } from "./billing-records";
type CalendarDb = Pick<BillingDb, "select">;
export async function holidays(from: string, to: string, db?: CalendarDb) {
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
    const company = await db.select().from(erpClosedDays).where(
      and(
        gte(erpClosedDays.closedOn, from),
        lt(erpClosedDays.closedOn, to),
        isNull(erpClosedDays.archivedAt),
      ),
    );
    for (const row of company) {
      days[row.closedOn] = [
        ...(days[row.closedOn] === null ? ["공휴일 미확인"] : days[row.closedOn] ?? []),
        row.name,
      ];
    }
  }
  return days;
}

export function holidayNotice(day: string, days: Awaited<ReturnType<typeof holidays>>, from: string) {
  const weekend = (d: string) => [0, 6].includes(new Date(d + "T00:00:00Z").getUTCDay());
  const unknown = days[day] === null;
  const closed = weekend(day) || !!days[day]?.length;
  let previous: string | null = null;
  if (closed) {
    for (let d = plusDays(day, -1); d >= from; d = plusDays(d, -1)) {
      if (days[d] === null) break;
      if (!days[d] && !weekend(d)) {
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
