import { z } from "zod";
import { type OpportunityStage, opportunityStages } from "./erp-options";
import { cleanErpText, recordNameInput, safeNote } from "./erp-validation";
import type { CrmTask, Opportunity } from "./erp-schema";

const id = z.string().uuid();
export const crmVersion = z.number().int().positive().safe();
const text = (max: number) =>
  z.string().transform((s) => cleanErpText(s, true).trim()).pipe(z.string().min(1).max(max)).pipe(safeNote);
const email = z.string().transform((s) => cleanErpText(s).trim()).pipe(z.string().email().max(254));
const phone = z.string().transform((s) => cleanErpText(s).trim()).pipe(
  z.string().regex(/^\+?[\d() .-]{3,30}$/),
);
export const manualSources = ["phone", "referral", "email", "other"] as const;
const details = z.object({
  title: recordNameInput.pipe(safeNote),
  source: z.enum(manualSources),
  clientId: id.nullable(),
  siteId: id.nullable(),
  assignedTo: id,
  expectedWon: z.number().int().safe().nonnegative().nullable(),
  contactName: text(100).nullable(),
  contactEmail: email.nullable(),
  contactPhone: phone.nullable(),
});
export const newOpportunity = details.partial().extend({
  title: recordNameInput.pipe(safeNote),
  source: z.enum(manualSources).default("other"),
  requestKey: id,
}).strict();
export const editOpportunity = details.partial().extend({ expectedVersion: crmVersion }).strict();
export const stageChange = z.object({
  stage: z.enum(opportunityStages),
  reason: text(500).optional(),
  expectedVersion: crmVersion,
}).strict();
export const taskTarget = z.enum(["opportunity", "client", "site"]);
const taskFields = { body: text(500), dueOn: z.string().date(), assignedTo: id.optional(), requestKey: id };
export const newTask = z.object({
  ...taskFields,
  entity: taskTarget,
  entityId: id,
  expectedVersion: crmVersion.optional(),
}).strict();
export const editTask = z.object({
  expectedVersion: crmVersion,
  dueOn: z.string().date().optional(),
  assignedTo: id.optional(),
}).strict();
export const finishTask = z.object({
  expectedVersion: crmVersion,
  followUp: z.object(taskFields).strict().optional(),
}).strict();
export const opportunitiesFilter = z.object({
  q: z.string().transform((s) => cleanErpText(s).trim()).pipe(z.string().max(100)).optional(),
  stage: z.enum(opportunityStages).optional(),
  assignedTo: id.optional(),
  archived: z.enum(["true", "false"]).optional(),
}).strict();
export const tasksFilter = z.object({
  entity: taskTarget.optional(),
  entityId: id.optional(),
  assignedTo: id.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  status: z.enum(["open", "done", "all"]).default("open"),
}).strict().refine((f) => !f.from || !f.to || f.from <= f.to, "기한의 시작일과 종료일을 확인해 주세요.");
export const crmCommand = newOpportunity.pick({
  title: true,
  source: true,
  expectedWon: true,
  requestKey: true,
});
export const activityCommand = newTask.omit({ assignedTo: true }).extend({
  entity: z.literal("opportunity"),
});
export type NewOpportunity = z.infer<typeof newOpportunity>;
export type NewTask = z.infer<typeof newTask>;
export type OpportunityCard =
  & Pick<Opportunity, "id" | "title" | "stage" | "assignedTo" | "version" | "expectedWon" | "source">
  & { staffName: string; clientName: string | null; nextTask: Pick<CrmTask, "body" | "dueOn"> | null };
export type TaskRow =
  & Pick<CrmTask, "id" | "entity" | "entityId" | "assignedTo" | "body" | "version" | "dueOn" | "completedAt">
  & { staffName: string; targetName: string; visitId?: string | null; contractId?: string | null };
export function canMoveOpportunity(assignedTo: string, staff: { id: string; role: string }) {
  return staff.role === "owner" || assignedTo === staff.id;
}
export function allowedStages(from: OpportunityStage): OpportunityStage[] {
  if (from === "inquiry") return ["consult", "lost"];
  if (from === "consult") return ["inquiry", "lost"];
  if (from === "sent") return ["consult","lost"];
  if (from === "lost") return ["consult"];
  return [];
}
