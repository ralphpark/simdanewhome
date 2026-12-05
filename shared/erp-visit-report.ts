import { z } from "zod";
import { cleanErpText } from "./erp-validation";
export const checks = {
  water: "물주기",
  leaf: "잎 상태",
  pest: "해충",
  prune: "가지치기",
  replace: "교체 필요",
} as const;
export const results = {
  unchecked: "미점검",
  normal: "양호·실시",
  watch: "관찰 필요",
  replace: "교체 필요",
  na: "해당 없음",
} as const;
export const reportText = (n: number) =>
  z.string().max(n * 3).transform((s) => cleanErpText(s, true).trim()).pipe(z.string().max(n));
const answer = z.object({
  result: z.enum(["unchecked", "normal", "watch", "replace", "na"]),
  reason: reportText(200),
}).strict();
const answers = z.object({ water: answer, leaf: answer, pest: answer, prune: answer, replace: answer })
  .strict();
export const itemInput = z.object({ id: z.string().uuid().nullable(), answers }).strict();
export type CheckItem = z.infer<typeof itemInput> & {
  name: string;
  location: string | null;
  quantity: number;
};
export function initialItem(
  asset: { id: string | null; name: string; location: string | null; quantity: number },
): CheckItem {
  const empty = () => ({ result: "unchecked" as const, reason: "" });
  return {
    ...asset,
    answers: { water: empty(), leaf: empty(), pest: empty(), prune: empty(), replace: empty() },
  };
}
export const checkInput = z.object({
  key: z.string().uuid(),
  version: z.number().int().positive(),
  items: z.array(itemInput).max(1000),
  internalNote: reportText(2000),
  customerNote: reportText(1500),
  nextAdvice: reportText(1000),
  generalReason: reportText(300),
  noPhotoReason: reportText(300),
  included: z.array(z.string().uuid()).max(8),
  excluded: z.array(
    z.object({ key: z.string().uuid(), reason: reportText(200).pipe(z.string().min(1)) }).strict(),
  ).max(32),
}).strict();
export type CheckInput = z.infer<typeof checkInput>;
export const photoMeta = z.object({
  key: z.string().uuid(),
  itemId: z.string().uuid().nullable(),
  stage: z.enum(["before", "after"]),
  caption: reportText(150),
  include: z.boolean().default(false),
}).strict();
export type PhotoMeta = z.infer<typeof photoMeta>;
export type PublicReport = {
  client: string;
  site: string;
  staff: string;
  actualOn: string;
  completedAt: string;
  next: string | null;
  items: CheckItem[];
  customerNote: string;
  excludedReasons?: string[];
  nextAdvice: string;
  photos: { id: string; caption: string; stage: "before" | "after"; hash: string; target: string }[];
};
export const dateInput = z.string().date();
export const finishInput = z.object({
  key: z.string().uuid(),
  version: z.number().int().positive(),
  actualOn: dateInput,
  reason: reportText(300),
  connectionId: z.string().uuid().nullable(),
}).strict();
