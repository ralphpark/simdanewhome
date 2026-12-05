import {quoteCommand,quoteCommandProperties,type QuoteCommand} from "../../../shared/erp-quotes";
import {visitCommand,visitToolProperties} from "../../../shared/erp-visits";
import {visitScope,crmScope,quoteScope} from "./oauth";
import {crmCommand,activityCommand,manualSources} from "../../../shared/erp-crm";
import { z } from "zod";
import { billIndustries } from "../../../shared/erp-billing";
import { taxTypes } from "../../../shared/erp-options";
import { activityNoteInput, publicText } from "../../../shared/erp-validation";
import { draftPreviewInput } from "../../../shared/erp-slack-billing";
import { type WriteTool } from "../../../shared/erp-mcp-confirm";
import { invoiceIntent, invoiceToolProperties, prepareInvoiceInput } from "../../slack/invoice-draft";
import { ToolError } from "../../slack/erp-api";
import { createBillInput, seoulDay, version } from "../billing-domain";

const uuid = z.string().uuid(), entities = ["client", "site", "channel", "bill"] as const;
const note = z.object({
  entity: z.enum(entities),
  entityId: uuid,
  text: activityNoteInput.pipe(z.string().max(1000)),
  requestKey: uuid,
}).strict();
const approval = z.object({ billId: uuid, expectedVersion: version, requestKey: uuid }).strict();
const draft = invoiceIntent.pick({ items: true, amountBasis: true, taxType: true, targetGross: true }).extend(
  {
    items: invoiceIntent.shape.items.unwrap(),
    clientId: uuid,
    siteId: uuid.optional(),
    requestKey: uuid,
    title: invoiceIntent.shape.title,
    industry: z.enum(billIndustries).optional(),
    supplyMonth: draftPreviewInput.shape.supplyMonth,
    writtenOn: draftPreviewInput.shape.writtenOn,
  },
).strict();
const uuidField = { type: "string", format: "uuid" };
const requestKeyField = { ...uuidField, description: "작업마다 새 UUID, 재시도 때만 같은 값을 사용하세요." };
function json(properties: Record<string, object>, required: string[]) {
  return { type: "object" as const, additionalProperties: false, properties, required };
}
export const writeContracts = {
  create_visit:{description:"내 수동 방문을 미리 봅니다. 같은 직원이 ERP에서 확정하면 등록됩니다.",json:json({...visitToolProperties,requestKey:requestKeyField},["siteId","dueOn","requestKey"])},
  create_quote_draft:{description:"기회에 연결된 거래처의 견적 초안을 미리 봅니다. ERP에서 확정하면 저장됩니다.",json:json({...quoteCommandProperties,requestKey:requestKeyField},[...Object.keys(quoteCommandProperties),"requestKey"])},
  add_note: {
    description: "거래처·현장·채널·청구에 남길 메모를 미리 봅니다. ERP에서 직원이 확정하면 저장됩니다.",
    json: json({
      entity: { type: "string", enum: entities },
      entityId: uuidField,
      text: { type: "string", description: "정리한 메모 1~1,000자" },
      requestKey: requestKeyField,
    }, ["entity", "entityId", "text", "requestKey"]),
  },
  create_bill_draft: {
    description:
      "1~16개 품목의 청구 초안을 미리 봅니다. 금액 기준이 모호하면 두 해석을 비교합니다. ERP에서 확정해야 저장됩니다.",
    json: json({
      clientId: uuidField,
      siteId: uuidField,
      requestKey: requestKeyField,
      title: { type: "string" },
      industry: { type: "string", enum: billIndustries },
      supplyMonth: { type: "string", format: "date", description: "공급월 첫날" },
      writtenOn: { type: "string", format: "date" },
      items: invoiceToolProperties.items,
      amountBasis: invoiceToolProperties.amountBasis,
      targetGross: invoiceToolProperties.targetGross,
      taxType: { type: "string", enum: [...taxTypes, "MIXED"] },
    }, ["clientId", "supplyMonth", "items", "requestKey"]),
  },
  request_bill_approval: {
    description:
      "선택한 청구 초안의 대표 승인 요청을 미리 봅니다. 직원이 ERP에서 확정하면 승인 대기로 보냅니다.",
    json: json(
      { billId: uuidField, expectedVersion: { type: "integer", minimum: 1 }, requestKey: requestKeyField },
      ["billId", "expectedVersion", "requestKey"],
    ),
  },
  create_opportunity: {description:"내가 담당할 영업 기회를 미리 봅니다. ERP 확정 뒤 저장합니다.",json:json({title:{type:"string"},source:{type:"string",enum:manualSources},expectedWon:{type:"integer",minimum:0},requestKey:requestKeyField},["title","requestKey"])},
  schedule_activity: {description:"선택한 기회에 내가 수행할 할 일을 미리 봅니다. ERP 확정 뒤 저장합니다.",json:json({entity:{type:"string",enum:["opportunity"]},entityId:uuidField,body:{type:"string"},dueOn:{type:"string",format:"date"},requestKey:requestKeyField},["entity","entityId","body","dueOn","requestKey"])},
} satisfies Record<WriteTool, { description: string; json: object }>;
// The SDK may reject the JSON schema before our tool handler runs.
export function draftLimitReason(raw: unknown) {
  const parsed = draft.safeParse(raw);
  if (parsed.success) return;
  for (const issue of parsed.error.issues) {
    if (issue.code === "too_big" && issue.type === "array" && issue.path[0] === "items") {
      return "too_many_lines";
    }
    if (
      ["amount", "targetGross"].includes(String(issue.path.at(-1))) &&
      ["too_big", "too_small"].includes(issue.code)
    ) {
      return "amount_out_of_range";
    }
  }
}
export const writeScope=(name:string)=>name==="create_visit"?visitScope:name==="create_quote_draft"?quoteScope:crmWrite(name)?crmScope:undefined;
export const crmWrite = (name:string) => name==="create_opportunity" || name==="schedule_activity";
export const isWriteTool = (name: string): name is WriteTool => Object.hasOwn(writeContracts, name);
type Draft = z.infer<typeof draftPreviewInput> & { siteId?: string };
export type WriteCommand =
  | {tool:"create_visit";input:z.infer<typeof visitCommand>}
  | {tool:"create_quote_draft";input:QuoteCommand}
  | { tool:"create_opportunity";input:z.infer<typeof crmCommand> }
  | { tool:"schedule_activity";input:z.infer<typeof activityCommand> }
  | { tool: "add_note"; input: z.infer<typeof note> }
  | { tool: "create_bill_draft"; input: Draft }
  | { tool: "request_bill_approval"; input: z.infer<typeof approval> };
export function prepareCommand(tool: WriteTool, raw: unknown): WriteCommand | { clarification: string } {
  if(tool==="create_visit")return {tool,input:visitCommand.parse(raw)};
  if(tool==="create_quote_draft") return {tool,input:quoteCommand.parse(raw)};
  if(tool==="create_opportunity") return {tool,input:crmCommand.parse(raw)};
  if(tool==="schedule_activity") return {tool,input:activityCommand.parse(raw)};
  if (tool === "add_note") return { tool, input: note.parse(raw) };
  if (tool === "request_bill_approval") return { tool, input: approval.parse(raw) };
  const { siteId, requestKey, ...invoice } = draft.parse(raw);
  try {
    const calculated = prepareInvoiceInput(invoice, seoulDay(new Date()), publicText);
    const input = {
      ...draftPreviewInput.parse({ ...calculated.draft, requestKey }),
      ...(siteId && { siteId }),
    };
    createBillInput.parse(input);
    return { tool, input };
  } catch (err) {
    if (err instanceof ToolError) return { clarification: err.message };
    throw err;
  }
}
