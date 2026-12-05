import { z } from "zod";
import { cleanErpText, publicLabel, safeNote } from "./erp-validation";
import { plusDays } from "./erp-subscriptions";

export const visitStates = ["scheduled", "postponed", "done", "cancelled", "missed"] as const;
export const visitLabels = {
  scheduled: "예정",
  postponed: "연기",
  done: "완료",
  cancelled: "취소",
  missed: "미방문",
};
export const assetKinds = { plant: "식물", pot: "화분", equipment: "설비" };
export const assetStates = { normal: "정상", watch: "관찰", replace: "교체 필요", retired: "사용 종료" };
const id = z.string().uuid(),
  day = z.string().date(),
  clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "시각을 확인해 주세요.");
const words = (max: number) =>
  z.string().max(2000).transform((v) => cleanErpText(v).trim()).pipe(
    z.string().min(1, "내용을 입력해 주세요.").max(max),
  ).pipe(safeNote);
const version = z.number().int().positive(), reason = words(500);
export const whenFields = {
  dueOn: day,
  startsAt: clock.nullable().default(null),
  endsAt: clock.nullable().default(null),
};
export const visitCommandObject = z.object({
  requestKey: id,
  siteId: id,
  ...whenFields,
  purpose: words(300).optional(),
}).strict();
const validTimes = (v: { startsAt: string | null; endsAt: string | null; dueOn: string | null }) =>
  v.startsAt === null && v.endsAt === null || !!(v.startsAt && v.endsAt && v.dueOn && v.startsAt < v.endsAt);
const timesMessage = "시작과 종료 시각을 모두 입력하고 순서를 확인해 주세요.";
export const visitCommand = visitCommandObject.refine(validTimes, timesMessage);
export const slackVisitLookup = visitCommandObject.extend({
  siteId: id.optional(),
  siteName: words(200).optional(),
})
  .refine((v) => !!v.siteId !== !!v.siteName, "현장명 또는 현장 번호 하나를 입력해 주세요.").refine(
    validTimes,
    timesMessage,
  );
const overlapFields = {
  overlapKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  overlapReason: reason.optional(),
};
export const createVisit = visitCommandObject.extend({
  assignedTo: id.optional(),
  followsVisitId: id.optional(),
  contractId: id.optional(),
  siteConfirmReason: reason.optional(),
  ...overlapFields,
}).refine(validTimes, timesMessage);
export const editVisit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("assign"), expectedVersion: version, assignedTo: id, ...overlapFields })
    .strict(),
  z.object({
    action: z.literal("postpone"),
    expectedVersion: version,
    ...whenFields,
    dueOn: day.nullable(),
    reason: reason.optional(),
    ...overlapFields,
  }).strict(),
  z.object({ action: z.enum(["cancel", "miss"]), expectedVersion: version, reason }).strict(),
  z.object({ action: z.literal("complete"), expectedVersion: version, actualOn: day }).strict(),
]).refine((v) => v.action !== "postpone" || validTimes(v), timesMessage);
export const assetValues = z.object({
  name: words(120),
  kind: z.enum(["plant", "pot", "equipment"]),
  quantity: z.number().int().min(1).max(1_000_000),
  location: words(200).nullable().default(null),
  installedOn: day.nullable().default(null),
  state: z.enum(["normal", "watch", "replace"]).default("normal"),
}).strict();
export const newAsset = assetValues.extend({ requestKey: id });
export const patchAsset = assetValues.extend({ expectedVersion: version });
export const replaceAsset = z.object({
  expectedVersion: version,
  requestKey: id,
  quantity: assetValues.shape.quantity,
  name: words(120),
  workedOn: day,
  reason,
  visitId: id.optional(),
}).strict();
export const visitFilter = z.object({
  from: day,
  to: day,
  siteId: id.optional(),
  assignedTo: id.optional(),
  state: z.enum(visitStates).optional(),
  bucket: z.enum(["range", "undated", "overdue"]).default("range"),
}).strict().refine(
  (f) => f.from < f.to && f.to <= plusDays(f.from, 62),
  "한 번에 두 달 이내의 기간을 선택해 주세요.",
);
export type VisitFilter = z.infer<typeof visitFilter>;
export const assetFilter = z.object({ state: z.enum(["normal", "watch", "replace", "retired"]).optional() })
  .strict();
export const period = z.enum(["today", "week"]);
export function weekStart(day: string) {
  return plusDays(day, -((new Date(day + "T00:00:00Z").getUTCDay() + 6) % 7));
}
export function visitRange(today: string, span: "today" | "week") {
  const from = span === "week" ? weekStart(today) : today;
  return { from, to: plusDays(from, span === "week" ? 7 : 1) };
}
export function mapLinks(address: string | null) {
  const a = address?.trim();
  return a
    ? [["카카오맵", "https://map.kakao.com/link/search/" + encodeURIComponent(a)], [
      "네이버 지도",
      "https://map.naver.com/p/search/" + encodeURIComponent(a),
    ]]
    : [];
}
export const visitToolRow = z.object({
  id,
  siteId: id,
  site: z.string().transform(publicLabel),
  state: z.enum(visitStates),
  dueOn: day,
  startsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  link: z.string().regex(/^https:\/\/simda\.kr\/erp\/visits\/[a-f0-9-]{36}$/),
});
export const visitToolProperties = {
  siteId: { type: "string", format: "uuid" },
  dueOn: { type: "string", format: "date" },
  startsAt: { type: "string", description: "시작 HH:MM, 시간 미정이면 생략" },
  endsAt: { type: "string", description: "종료 HH:MM" },
  purpose: { type: "string", maxLength: 300 },
};

export const visitHandoff = "일정이 겹치거나 시간이 미정입니다. ERP에서 확정해 주세요. https://simda.kr/erp/visits/new";
