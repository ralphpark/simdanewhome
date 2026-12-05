import { z } from "zod";
import {
  addDays,
  differenceInCalendarWeeks,
  format,
  getDaysInMonth,
  getISODay,
  parseISO,
  startOfWeek,
} from "date-fns";
import { cleanErpText, safeNote } from "./erp-validation";

const weekday = z.number().int().min(1).max(7);
const nth = z.union([z.literal(-1), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const ruleInput = z.object({
  cadence: z.enum(["manual", "weekly", "biweekly", "monthly-nth"]),
  weekday: weekday.nullable(),
  anchorWeek: z.string().date().nullable(),
  firstN: nth.nullable(),
  secondN: nth.nullable(),
  secondWeekday: weekday.nullable(),
  startsAt: time.nullable(),
  endsAt: time.nullable(),
  assignedTo: z.string().uuid(),
  validFrom: z.string().date(),
}).strict().superRefine((r, c) => {
  function issue(message: string) {
    c.addIssue({ code: "custom", message });
  }
  if ((r.cadence === "manual") !== (r.weekday === null)) issue("방문 요일을 확인해 주세요.");
  if ((r.startsAt === null) !== (r.endsAt === null) || r.startsAt && r.endsAt && r.startsAt >= r.endsAt) {
    issue("시작·종료 시각을 확인해 주세요.");
  }
  if (
    (r.cadence === "biweekly") !== (r.anchorWeek !== null) ||
    r.anchorWeek && getISODay(parseISO(r.anchorWeek)) !== 1
  ) issue("격주 기준 주의 월요일을 선택해 주세요.");
  if (
    (r.cadence === "monthly-nth") !== (r.firstN !== null) ||
    r.cadence !== "monthly-nth" && r.secondN !== null || (r.secondN === null) !== (r.secondWeekday === null)
  ) issue("월 방문 주차와 요일을 확인해 주세요.");
  if (
    r.secondN !== null && r.weekday === r.secondWeekday &&
    (r.firstN === r.secondN || [r.firstN, r.secondN].includes(-1) && [r.firstN, r.secondN].includes(4))
  ) issue("같은 날짜가 되는 월 방문 조합입니다.");
});
export type RuleInput = z.infer<typeof ruleInput>;
export const closedDayInput = z.object({
  day: z.string().date(),
  name: z.string().max(200).transform((s) => cleanErpText(s).trim()).pipe(z.string().min(1).max(100)).pipe(
    safeNote,
  ),
}).strict();
export const reviewToken = z.string().regex(/^[a-f0-9]{64}$/);
export const ruleConfirmation = z.object({ rule: ruleInput, preview: reviewToken }).strict();
export function ruleSuggestion(
  signed: string,
  site: string | null,
): (Pick<RuleInput, "cadence"> & Partial<Pick<RuleInput, "firstN" | "secondN">>) | null {
  const s = signed.trim();
  if (site && site !== s) return null;
  if (s === "비정기") return { cadence: "manual" as const };
  if (s === "주 1회") return { cadence: "weekly" as const };
  if (s === "격주") return { cadence: "biweekly" as const };
  if (s === "월 1회" || s === "월 2회") {
    return {
      cadence: "monthly-nth" as const,
      ...(s === "월 2회" ? { firstN: 1 as const, secondN: 3 as const } : {}),
    };
  }
  return null;
}
type Pattern = Pick<RuleInput, "cadence" | "anchorWeek" | "startsAt" | "endsAt"> & {
  weekday: number | null;
  firstN: number | null;
  secondN: number | null;
  secondWeekday: number | null;
};
export function occurrences(rule: Pattern, from: string, to: string, limit = Infinity) {
  const result: { key: string; day: string }[] = [];
  if (rule.cadence === "manual" || from >= to) return result;
  const end = parseISO(to);
  for (let d = parseISO(from); d < end && result.length < limit; d = addDays(d, 1)) {
    const day = format(d, "yyyy-MM-dd"), w = getISODay(d);
    if (rule.cadence === "monthly-nth") {
      const n = Math.ceil(d.getDate() / 7), last = d.getDate() + 7 > getDaysInMonth(d);
      const slots = [[rule.firstN, rule.weekday], [rule.secondN, rule.secondWeekday]];
      for (let index = 0; index < slots.length; index++) {
        const [ordinal, wd] = slots[index];
        if (w === wd && (ordinal === n || ordinal === -1 && last)) {
          result.push({ day, key: "M/" + day.slice(0, 7) + "/" + (index + 1) });
        }
      }
    } else if (
      w === rule.weekday &&
      (rule.cadence === "weekly" ||
        rule.anchorWeek &&
          differenceInCalendarWeeks(d, parseISO(rule.anchorWeek), { weekStartsOn: 1 }) % 2 === 0)
    ) {
      result.push({
        day,
        key: (rule.cadence === "weekly" ? "W/" : "B/") +
          format(startOfWeek(d, { weekStartsOn: 1 }), "yyyy-MM-dd"),
      });
    }
  }
  return result;
}
