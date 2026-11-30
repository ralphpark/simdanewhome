import { z } from "zod";
import { MAX_BANK_BYTES } from "./erp-bank";

export const depositsChannel = "C0CN3JYEUHX";
export const slackBankSource = z.object({
  fileId: z.string().regex(/^F[A-Z0-9]+$/),
  channel: z.literal(depositsChannel),
  team: z.string().regex(/^T[A-Z0-9]+$/),
  kind: z.enum(["csv", "xlsx", "image"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type SlackBankSource = z.infer<typeof slackBankSource>;
const money = z.number().int().safe();
export const captureRows = z.object({
  openingBalance: money.nullable(),
  uncertain: z.boolean(),
  rows: z.array(
    z.object({
      date: z.string().date(),
      time: z.string().regex(/^\d\d:\d\d(:\d\d)?$/).nullable(),
      direction: z.enum(["in", "out"]),
      amount: money.positive(),
      balance: money.nullable(),
      party: z.string().max(120).nullable(),
      memo: z.string().max(240).nullable(),
    }).strict(),
  ).min(1).max(120),
}).strict();
export const capturePeriod=z.object({from:z.string().date(),to:z.string().date()}).strict()
  .refine(p=>p.from<=p.to,"캡처 거래일 순서를 확인해 주세요.");
export type CapturePeriod=z.infer<typeof capturePeriod>;
export type CaptureEvidence={openingBalance:number|null;period?:CapturePeriod};
export const slackBankPreview = z.object({
  source: slackBankSource,
  requestKey: z.string().uuid(),
  content: z.string().min(1).max(Math.ceil(MAX_BANK_BYTES / 3) * 4).optional(),
  capture: captureRows.optional(),
  expectedPeriod:capturePeriod.optional(),
}).strict();
export const depositSource = z.object({
  bankId: z.string().uuid(),
  bankVersion: z.number().int().positive(),
  amount: money.positive(),
}).strict();
export type DepositSource = z.infer<typeof depositSource>;
