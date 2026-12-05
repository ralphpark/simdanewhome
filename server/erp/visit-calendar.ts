import { getHolidayNames, isHoliday } from "@hyunbinseo/holidays-kr";
import { plusDays } from "../../shared/erp-subscriptions";
export async function holidays(from: string, to: string) {
  const days: Record<string, string[] | null> = {};
  for (let day = from; day < to; day = plusDays(day, 1)) {
    try {
      if (await isHoliday(day)) days[day] = Array.from(await getHolidayNames(day) ?? []);
    } catch (e) {
      if (!(e instanceof RangeError) || !e.message.startsWith("No preset for year ")) throw e;
      days[day] = null;
    }
  }
  return days;
}
