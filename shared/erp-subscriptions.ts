import { z } from "zod";
import { monthEnd } from "./erp-billing";
import { billLinesInput, cleanErpText, publicLabel, publicText, safeNote } from "./erp-validation";

const date = z.string().date().refine((v) => !v.startsWith("0000"));
const reason = z.string().max(2000).transform((v) => cleanErpText(v).trim()).pipe(z.string().min(1).max(500))
  .pipe(
    safeNote,
  );
export const contractDraft = z.object({
  supplyDate: date,
  reason: reason.optional(),
  linkBillId: z.string().uuid().optional(),
  candidateIds: z.array(z.string().uuid()).max(100).optional(),
  lines: z.array(
    z.object({ name: z.string().transform((v) => cleanErpText(v).trim()), supplyAmount: z.number() }),
  )
    .pipe(billLinesInput).optional(),
}).strict();
export const contractStop = z.object({ stopOn: date, reason, replacementId: z.string().uuid().optional() })
  .strict();
export const subscriptionRow = z.object({
  id: z.string().uuid(),
  title: z.string().transform(publicText),
  client: z.string().transform(publicLabel),
  site: z.string().transform(publicLabel).nullable(),
  monthlyTotal: z.number().safe().positive(),
  visitCycle: z.string().transform(publicText),
  startOn: date,
  endOn: date,
  status: z.enum(["예정", "활성", "해지 예정", "해지", "만료"]),
});
export const monthOf = (day: string) => day.slice(0, 7) + "-01";
export function plusDays(day: string, count: number) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}
export function nextMonth(day: string, count = 1) {
  const d = new Date(monthOf(day) + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + count);
  return d.toISOString().slice(0, 10);
}
export function termEnd(start: string, months: number) {
  const target = nextMonth(start, months), last = monthEnd(target.slice(0, 7));
  return start.slice(8) > last.slice(8) ? last : plusDays(target.slice(0, 8) + start.slice(8), -1);
}
export function elapsedMonths(start: string, end: string) {
  return (Number(end.slice(0, 4)) - Number(start.slice(0, 4))) * 12 +
    Number(end.slice(5, 7)) - Number(start.slice(5, 7));
}
function termMonths(start: string, end: string) {
  const distance = elapsedMonths(start, end);
  return termEnd(start, distance + 1) <= end ? distance + 1 : distance;
}
export function alignedTerm(start: string, end: string) {
  const months = termMonths(start, end);
  return months >= 1 && termEnd(start, months) === end;
}
export function renewedEnd(start: string, previous: string, interval: number) {
  return termEnd(start, termMonths(start, previous) + interval);
}
export const lastSupplyDay = (end: string, stop: string | null) =>
  stop && stop <= end ? plusDays(stop, -1) : end;
export function subscriptionState(
  start: string,
  end: string,
  stop: string | null,
  today: string,
): z.infer<typeof subscriptionRow>["status"] {
  if (stop && stop <= today) return "해지";
  if (today > end) return "만료";
  return today < start ? "예정" : stop ? "해지 예정" : "활성";
}
