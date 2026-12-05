import { z } from "zod";
import { reportText } from "./erp-visit-report";
import { publicLabel } from "./erp-validation";
export const requestStates = ["received", "scheduled", "resolved", "closed"] as const;
export const requestLabels = {
  received: "접수",
  scheduled: "방문 예정",
  resolved: "처리 완료",
  closed: "종결",
};
export const channelLabels = { phone: "전화", email: "메일", kakao: "카톡", web: "홈페이지" };
const id = z.string().uuid(),
  required = (n: number) => reportText(n).pipe(z.string().min(1, "내용을 입력해 주세요."));
export const newRequest = z.object({
  key: id,
  siteId: id,
  clientId: id,
  assignedTo: id,
  body: required(2000),
  channel: z.enum(["phone", "email", "kakao", "web"]),
  priority: z.enum(["normal", "urgent"]),
  sourceKind: z.enum(["booking", "b2b"]).optional(),
  sourceId: z.string().uuid().optional(),
  previousId: id.optional(),
}).strict().refine(
  (i) => i.channel === "web" && !i.previousId ? !!i.sourceKind && !!i.sourceId : !i.sourceKind && !i.sourceId,
  "홈페이지 원 문의를 확인해 주세요.",
);
const version = z.number().int().positive();
export const requestChange = z.discriminatedUnion("action", [
  z.object({ action: z.literal("link"), version, visitId: id }).strict(),
  z.object({
    action: z.literal("schedule"),
    version,
    key: id,
    date: z.string().date(),
    startsAt: z.string().nullable(),
    endsAt: z.string().nullable(),
    overlapKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    overlapReason: required(500).optional(),
  }).strict(),
  z.object({
    action: z.literal("resolve"),
    version,
    result: required(1500),
    remoteReason: required(500).optional(),
  }).strict(),
  z.object({
    action: z.literal("close"),
    version,
    replyVia: z.enum(["phone", "email", "kakao", "web"]),
    replySummary: required(500),
  }).strict(),
  z.object({ action: z.literal("exception"), version, reason: required(500) }).strict(),
]);
export const requestToolRow = z.object({
  id,
  site: z.string().transform(publicLabel),
  state: z.enum(requestStates),
  priority: z.enum(["normal", "urgent"]),
  receivedAt: z.string(),
  link: z.string().regex(/^https:\/\/simda\.kr\/erp\/service-requests\/[0-9a-f-]{36}$/),
}).strict();
export const surveyAnswer = z.object({
  score: z.number().int().min(1).max(5),
  comment: reportText(200).pipe(z.string().refine((s) => !/[\r\n]/.test(s), "한 줄로 입력해 주세요.")).default(
    "",
  ),
}).strict();
