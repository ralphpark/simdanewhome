import { visitHandoff } from "../../shared/erp-visits";
import {period,slackVisitLookup,visitToolRow,visitToolProperties} from "../../shared/erp-visits";
import {subscriptionRow} from "../../shared/erp-subscriptions";
import {quoteCommand,quoteCommandProperties,quoteReadRow,quoteTotalLabels} from "../../shared/erp-quotes";
import {activityCommand,crmCommand,manualSources,opportunitiesFilter} from "../../shared/erp-crm";
import {opportunitySourceLabels,opportunityStages} from "../../shared/erp-options";
import { billReadRow, customerName, jsonFields, statuses } from "../../shared/erp-tool-contracts";
import { depositSource, type DepositSource } from "../../shared/erp-slack-bank";
import { financeQuery } from "../../shared/erp-payments";
import { invoiceToolProperties, prepareInvoiceInput, paymentNotice } from "./invoice-draft";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, isMultiSelect, multiSelectOptions, selectionValues, settlementBanks, staffRoles, visitCycles } from "../../shared/erp-options";
import type { BotChannel, BotClient, BotSite } from "../../shared/erp-schema";
import { randomUUID } from "node:crypto";
import { createErpRequest, checkedJson, ToolError, type ErpConfig } from "./erp-api";
export { ToolError } from "./erp-api";
import { billPreview, draftFields, summaryText } from "../../shared/erp-slack-billing";
import { billIndustries } from "../../shared/erp-billing";
import { billStatuses, billStatusLabels, taxTypes, taxTypeLabels, approvalStateLabels } from "../../shared/erp-options";

import { publicLabel, publicText, activityNoteInput, channelPatch, clientInput, clientPatch, siteInput, sitePatch, storedNote } from "../../shared/erp-validation";
import { channelWrites, clientWrites, type RecordWrite } from "./roles";

const customersInput = z.object({ name: customerName(2) }).strict();
const emptyInput = z.object({}).strict();
const billsInput = z.object({
  status: z.enum(statuses).optional(), workflowStatus:z.enum(billStatuses).optional(), unissued:z.boolean().optional(),
  customer: customerName(1).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  limit: z.number().int().min(1).max(50).default(20),
}).strict().refine(({ from, to }) => !from || !to || from <= to);

import {requestToolRow} from "../../shared/erp-requests";
const readTools: Anthropic.Tool[] = [
  {name:"find_service_requests",description:"담당 고객 요청의 현장과 처리 상태를 확인합니다.",input_schema:{type:"object",properties:{page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_visits",description:"오늘 또는 이번 주 현장 방문을 조회합니다.",input_schema:{type:"object",properties:{period:{type:"string",enum:["today","week"]},assignedTo:{type:"string",format:"uuid"},page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_subscriptions",description:"정기관리 구독의 월 합계·방문 주기·기간·상태를 조회합니다.",input_schema:{type:"object",properties:{q:{type:"string"},page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_quotes",description:"견적 번호·판·월 합계 또는 단건 총액·서명 진행 상태를 최대 20건 조회합니다.",input_schema:{type:"object",properties:{q:{type:"string"},page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_opportunities",description:"기회와 다음 기한을 최대 20건 조회합니다.",input_schema:{type:"object",properties:{q:{type:"string"},page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_tasks",description:"예정된 할 일을 기한순으로 최대 20건 조회합니다.",input_schema:{type:"object",properties:{page:{type:"integer",minimum:1}},additionalProperties:false}},
  {name:"find_deposits",description:"확정 원장 입금 조회. 오늘이면 today=true. 금액과 조회 기간을 지정한다. 추가 결과는 page로 조회한다.",input_schema:{type:"object",additionalProperties:false,properties:{page:{type:"integer",minimum:1},amount:{type:"integer",minimum:1},today:{type:"boolean"},from:jsonFields.from,to:jsonFields.to}}},
  {name:"find_receivables",description:"공급월별 거래처 미수 조회",input_schema:{type:"object",additionalProperties:false,properties:{month:jsonFields.month,clientId:jsonFields.clientId}}},
  { name: "find_bills", description: "ERP 청구 조회. from/to는 작성일 양 끝을 포함한다. 거래처명 배열의 null은 이름을 확인하지 못한 관계다.",
    input_schema: { type: "object", additionalProperties: false, properties: {
      status: jsonFields.status, workflowStatus:jsonFields.workflowStatus, unissued:jsonFields.unissued,
      customer: { type: "string", minLength: 1, maxLength: 100, description: "거래처명의 일부" },
      from: jsonFields.from, to: jsonFields.to,
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
    } } },
  { name: "find_customers", description: "ERP에서 거래처명 일부로 보관되지 않은 거래처를 최대 20곳 검색한다. 상태·구분·청구 방식·월 관리비·입금자명·사업자 정보·담당자·연락처·주소·메모와 현장별 방문 주기·사전 연락·주차·출입·관리 유의사항을 확인한다.",
    input_schema: { type: "object", properties: { name: jsonFields.name },
      required: ["name"], additionalProperties: false } },
  { name: "find_channels", description: "ERP에서 사이트별 용도·결제사·정산·환불 방법을 조회한다.",
    input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "client_summary", description: "ERP에서 보관되지 않은 전체 거래처 수와 상태별·구분별·방문 주기별 거래처 수를 조회한다. 한 거래처는 같은 구분이나 주기에서 한 번만 센다.",
    input_schema: { type: "object", properties: {}, additionalProperties: false } },
];



export function parseToolInput(name: string, input: unknown) {
  if(name==="find_opportunities" || name==="find_quotes" || name==="find_subscriptions") return {name,args:z.object({page:z.number().int().min(1).max(50000).optional(),q:opportunitiesFilter.shape.q}).strict().parse(input)} as const;
  if(name==="find_visits")return {name,args:z.object({period:period.default("today"),assignedTo:uuid.optional(),page:z.number().int().min(1).max(50000).optional()}).strict().parse(input)} as const;
  if(name==="find_tasks"||name==="find_service_requests") return {name,args:z.object({page:z.number().int().min(1).max(50000).optional()}).strict().parse(input)} as const;
  if (name==="find_deposits") return {name,args:z.object({page:z.number().int().min(1).max(100000).optional(),from:z.string().date().optional(),to:z.string().date().optional(),today:z.boolean().optional(),amount:z.number().int().safe().positive().optional()}).strict().parse(input)} as const;
  if (name==="find_receivables") return {name,args:financeQuery.parse(input)} as const;
  if (name === "find_customers") {
    const parsed = customersInput.safeParse(input);
    if (parsed.success) return { name, args: parsed.data } as const;
    throw new ToolError("거래처명 name은 2~100자 문자열이어야 합니다.");
  }
  if (name === "find_channels" || name === "client_summary") {
    const parsed = emptyInput.safeParse(input);
    if (parsed.success) return { name, args: parsed.data } as const;
    throw new ToolError(name === "find_channels" ? "채널 조회에는 조건을 입력하지 않습니다." : "거래처 집계에는 조건을 입력하지 않습니다.");
  }
  if (name === "find_bills") {
    const parsed = billsInput.safeParse(input);
    if (parsed.success) return { name, args: parsed.data } as const;
    throw new ToolError("청구 조회 조건을 확인하세요. 상태는 지정된 값, 거래처명은 1~100자, 날짜는 YYYY-MM-DD 순서 범위, limit은 1~50 정수입니다.");
  }
  throw new ToolError("지원하지 않는 도구입니다.");
}

type TextLabels<T> = { [K in keyof T]: string };
const customerLabels = {
  name: "거래처명", legalName: "상호", businessNumber: "사업자번호", representative: "대표자명",
  businessType: "업태", businessItem: "종목", invoiceEmail: "계산서 이메일",
  status: "상태", billingMethod: "청구 방식", payerNames: "입금자명", contactPerson: "고객 담당자",
  phone: "연락처", email: "이메일", address: "주소", ownerStaffName: "우리 담당", memo: "메모",
} satisfies TextLabels<Omit<BotClient, "id" | "monthlyFee" | "categories" | "sites" | "ownerStaffId">>;
const siteLabels = {
  name: "현장 이름", address: "주소", visitCycle: "방문 주기", preContact: "사전 연락", accessNotes: "주차·출입 요령",
  careNotes: "관리 유의사항", contactPerson: "현장 담당자", phone: "연락처",
} satisfies TextLabels<Omit<BotSite, "id">>;
const channelLabels = {
  site: "사이트", purpose: "용도", platform: "운영 플랫폼",
  paymentMethods: "결제 수단", fee: "수수료", settlementCycle: "정산 주기", settlementBank: "정산 은행",
  settlementAccountAlias: "정산 계좌 별칭", refundMethod: "환불 방법", pgSupport: "결제사 고객센터",
} satisfies TextLabels<Omit<BotChannel, "id" | "pg" | "memo" | "ownerStaffId" | "url" | "pgAdminUrl" | "siteAdminUrl">>;

type Entity = "client" | "site" | "channel";
type Action = "create" | "update" | "archive" | "note";
const entityNames = { client: "거래처", site: "현장", channel: "채널" };
const actionNames = { create: "추가", update: "수정", archive: "보관", note: "메모" };
const labels: Record<Entity, Record<string, string>> = {
  client: { ...customerLabels, categories: "구분", monthlyFee: "월 관리비", ownerStaffId: "담당 직원 번호" },
  site: { ...siteLabels, clientId: "거래처 번호" },
  channel: { ...channelLabels, url: "주소", pgAdminUrl: "결제사 관리자", siteAdminUrl: "사이트 관리자", pg: "결제사", memo: "메모", ownerStaffId: "담당 직원 번호" },
};
const choices: Record<string, readonly string[]> = { status: clientStatuses, billingMethod: billingMethods,
  visitCycle: visitCycles, purpose: channelPurposes, platform: channelPlatforms, settlementBank: settlementBanks };
const uuid = z.string().uuid("ERP 항목 번호를 확인해 주세요.");
const appendMemo = { memo: activityNoteInput.optional() };
const botChannelPatch = channelPatch.extend(appendMemo);
const botClientPatch = clientPatch.extend(appendMemo);
function operation(name: RecordWrite) {
  const [action, entity] = name.split("_") as [Action, Entity];
  const schema = entity === "channel" ? botChannelPatch : entity === "site"
    ? (action === "create" ? siteInput : sitePatch) : (action === "create" ? clientInput : botClientPatch);
  const multiUpdate = action === "update" && Object.keys(schema.shape).some(isMultiSelect);
  return { action, entity, schema, multiUpdate, title: entityNames[entity] + " " + actionNames[action] };
}
function writeTool(name: RecordWrite): Anthropic.Tool {
  const { action, entity, schema, multiUpdate, title } = operation(name);
  const properties: Record<string, unknown> = {};
  if (action !== "create") properties.id = { type: "string", format: "uuid", description: "이번 ERP 조회 결과의 항목 번호" };
  if (action === "note") properties.note = { type: "string", description: "활동 기록에 남길 메모" };
  if (action === "create" || action === "update") {
    const fields: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(schema.shape)) {
      const type = isMultiSelect(key) ? "array" : key === "monthlyFee" ? "integer" : "string";
      const description = action === "update" && key === "memo" ? "기존 메모에 덧붙일 내용" : labels[entity][key];
      fields[key] = { type: field.isNullable() ? [type, "null"] : type, description,
        ...(isMultiSelect(key) && { items: { type: "string", enum: multiSelectOptions[key] } }),
        ...(choices[key] && { enum: field.isNullable() ? [...choices[key], null] : choices[key] }) };
    }
    properties.data = { type: "object", properties: fields, additionalProperties: false,
      required: Object.entries(schema.shape).filter(([, field]) => !field.isOptional()).map(([key]) => key) };
  }
  const required = Object.keys(properties);
  if (multiUpdate) properties.replaceSelections = { type: "boolean", description: "구분·결제사를 명시적으로 교체하거나 삭제할 때만 true. 기본 동작은 기존 선택에 추가." };
  return { name, description: title + " 내용을 제안한다. 기존 항목과 상위 거래처는 현재 조회한 번호를 사용한다. 요청자가 버튼으로 확인해야 저장된다.",
    input_schema: { type: "object", properties, required, additionalProperties: false } };
}
export const tools: Anthropic.Tool[] = [...readTools, ...[...clientWrites, ...channelWrites].map(writeTool),
  {name:"create_quote_draft",description:"조회한 기회의 견적 초안 작성을 제안합니다. 공급 단가와 줄 할인을 확인하세요.",input_schema:{type:"object",properties:quoteCommandProperties,required:Object.keys(quoteCommandProperties),additionalProperties:false}},
  {name:"create_visit",description:"내 현장 방문 일정 등록을 제안합니다. 현장명(동명이면 거래처명 · 현장명) 또는 현장 ID와 날짜가 필요합니다.",input_schema:{type:"object",properties:{...visitToolProperties,siteName:{type:"string",maxLength:200}},required:["dueOn"],additionalProperties:false}},
  {name:"create_opportunity",description:"내 담당 기회 생성을 제안합니다.",input_schema:{type:"object",required:["title"],properties:{title:{type:"string"},source:{type:"string",enum:[...manualSources]},expectedWon:{type:"integer",minimum:0}},additionalProperties:false}},
  {name:"schedule_activity",description:"이번에 조회한 기회에 내 할 일을 예약하도록 제안합니다.",input_schema:{type:"object",required:["entityId","dueOn","body"],properties:{entityId:{type:"string",format:"uuid"},dueOn:{type:"string",format:"date"},body:{type:"string"}},additionalProperties:false}},
  { name:"create_bill_from_deposit",description:"이번에 조회한 입금으로 품목별 청구 초안·연결·대표 승인 요청을 한 번에 제안한다.",input_schema:{
    type:"object",additionalProperties:false,required:["bankId","items","taxType"],properties:{bankId:{type:"string",format:"uuid"},items:invoiceToolProperties.items,
    taxType:{type:"string",enum:[...taxTypes,"MIXED"]},customer:{type:"string"},supplyMonth:{type:"string"},writtenOn:{type:"string",format:"date"},title:{type:"string"}}}},
  { name:"create_bill_draft",description:"ERP 거래처명과 청구 내용을 확인해 초안 등록을 제안한다. 과세유형은 요청자에게 확인한다.",
    input_schema:{type:"object",additionalProperties:false,properties:{
      ...invoiceToolProperties,
      clientId:{type:"string",format:"uuid",description:"이번 ERP 거래처 조회 결과의 번호. 거래처명과 번호 중 하나를 지정한다."},
      customer:{type:"string",description:"ERP에 등록된 정확한 거래처명"},title:{type:"string"},itemName:{type:"string"},
      supplyMonth:{type:"string",description:"공급월 첫날 YYYY-MM-01"},writtenOn:{type:"string",format:"date"},
      taxType:{type:"string",enum:[...taxTypes,"MIXED"]},industry:{type:"string",enum:billIndustries},supplyAmount:{type:"integer",minimum:1},
    }}},
  {name:"request_bill_approval",description:"이번 find_bills 조회에서 확인한 초안의 발행 승인 요청을 제안한다.",
    input_schema:{type:"object",additionalProperties:false,required:["id"],properties:{id:{type:"string",format:"uuid"}}}},
];

export type WriteProposal = { path: string; method: "POST" | "PATCH"; body: Record<string, unknown>; expected?: Record<string, unknown>; summary: string };
type TargetRecord = { name: string; fields: Record<string, unknown> };
export type TargetRecords = Map<string, TargetRecord>;
function displayValue(value: unknown) {
  if (Array.isArray(value)) return value.join(", ") || "비움";
  return value === null || value === "" ? "비움" : String(value);
}
export function prepareWrite(name: RecordWrite, input: unknown, targets: TargetRecords): WriteProposal {
  const { action, entity, schema, multiUpdate, title } = operation(name);
  const args = action === "note" ? z.object({ id: uuid, note: activityNoteInput }).strict().parse(input)
    : action === "archive" ? z.object({ id: uuid }).strict().parse(input)
    : action === "create" ? z.object({ data: schema }).strict().parse(input)
    : z.object({ id: uuid, data: schema, ...(multiUpdate && { replaceSelections: z.boolean().optional() }) }).strict().parse(input);
  const id = "id" in args ? args.id : undefined;
  let path = entity + "s" + (id ? "/" + id : "");
  const body: Record<string, unknown> = "data" in args ? { ...args.data } : {};
  const lines = [title];
  function target(kind: Entity, key: string) {
    const record = targets.get(kind + "/" + key);
    if (!record) throw new ToolError(entityNames[kind] + "를 먼저 조회해 대상을 확인해 주세요.");
    return record;
  }
  const previous = id ? target(entity, id) : undefined;
  const expected: Record<string, unknown> = {};
  if (previous) lines.push("대상 · " + previous.name + " (" + id + ")");
  if ("note" in args) {
    path = "activity/note";
    Object.assign(body, { entity, id, note: args.note });
    lines.push("메모 · " + args.note);
  } else if (action === "archive") {
    path += "/archive";
  } else {
    if (action === "update" && !Object.keys(body).length) throw new ToolError("변경할 내용을 입력해 주세요.");
    for (const [key, value] of Object.entries(body)) {
      if (action === "update" && previous) {
        const old = previous.fields[key];
        if (old === undefined) throw new ToolError(labels[entity][key] + "의 기존 값을 확인할 수 없습니다. 다시 조회해 주세요.");
        expected[key] = old;
        if (key === "memo") {
          if (old === "가림" || (old !== null && typeof old !== "string")) throw new ToolError("기존 메모를 확인할 수 없어 덧붙일 수 없습니다.");
          body.memo = storedNote.parse(old ? old + "\n" + value : value);
          lines.push("메모 덧붙임 · " + value);
          continue;
        }
        if (isMultiSelect(key) && Array.isArray(old) && Array.isArray(value) && !("replaceSelections" in args && args.replaceSelections)) {
          body[key] = Array.from(new Set([...old, ...value]));
        }
        const previousValue = readField(key, old);
        lines.push(labels[entity][key] + " · " + displayValue(previousValue) + " → " + displayValue(readField(key, body[key])));
      } else {
        const display = key === "clientId" ? target("client", String(value)).name + " (" + value + ")" : displayValue(readField(key, value));
        lines.push(labels[entity][key] + " · " + display);
      }
    }
    if (action === "update") schema.parse(body);
  }
  return { path, method: action === "update" ? "PATCH" : "POST", body, ...(action === "update" && { expected }), summary: lines.join("\n") };
}

const erpRow = z.record(z.unknown());
const erpList = z.object({ items: z.array(erpRow), hasMore: z.boolean() });
const countValue = z.number().int().nonnegative();
const clientFields = z.object({
  monthlyFee: countValue.nullable(), categories: z.array(z.enum(clientCategories)), sites: z.array(erpRow),
});
const clientSummary = z.object({
  total: countValue, byStatus: z.record(z.enum(clientStatuses), countValue),
  byCategory: z.record(z.enum(clientCategories), countValue), byVisitCycle: z.record(z.enum(visitCycles), countValue),
});
// Project only the fields the assistant may see, including when the API adds new fields.
const labelFields = new Set(["name","site","legalName","representative","payerNames","contactPerson","ownerStaffName","settlementAccountAlias"]);
const freeReadFields = new Set(["memo","careNotes","accessNotes","preContact","fee","refundMethod","paymentMethods","settlementCycle"]);
function readField(key: string, value: unknown) {
  if (typeof value !== "string") return value;
  if (labelFields.has(key)) return publicLabel(value);
  return freeReadFields.has(key) ? publicText(value) : value;
}
function textFields(item: Record<string, unknown>, labels: Record<string, string>) {
  return Object.fromEntries(Object.entries(labels).map(([key, label]) => {
    const value = item[key];
    if (value !== null && typeof value !== "string") throw new ToolError("ERP 응답 형식을 확인해 주세요.");
    if (key === "businessNumber" && typeof value === "string") {
      return [label, value.replace(/^(\d{3})(\d{2})(\d{5})$/, "$1-$2-$3")];
    }
    return [label, readField(key, value)];
  }));
}
function targetNumber(entity: Entity, item: Record<string, unknown>, targets: TargetRecords, parent?: string) {
  if (typeof item.id !== "string" || !uuid.safeParse(item.id).success) return {};
  const name = publicLabel(String(entity === "channel" ? item.site : item.name));
  const fields = Object.fromEntries(Object.entries(item).filter(([key]) => Object.hasOwn(labels[entity], key)));
  targets.set(entity + "/" + item.id, { name: parent ? publicLabel(parent) + " / " + name : name, fields });
  return { 번호: item.id };
}
function customerRow(item: Record<string, unknown>, targets: TargetRecords) {
  const { monthlyFee, categories, sites } = clientFields.parse(item);
  return { ...textFields(item, customerLabels), ...targetNumber("client", item, targets), 구분: categories, "월 관리비": monthlyFee,
    현장: sites.map(site => ({ ...textFields(site, siteLabels), ...targetNumber("site", site, targets, String(item.name)) })) };
}

export function crmProposal(name:"create_opportunity"|"schedule_activity",input:unknown,targets:TargetRecords):WriteProposal {
  const path="crm/"+name, requestKey=randomUUID();
  if(name==="create_opportunity") {
    const data=crmCommand.omit({requestKey:true}).parse(input);
    return {path,method:"POST",body:{...data,requestKey},summary:["영업 기회 등록",publicText(data.title),opportunitySourceLabels[data.source],data.expectedWon==null?"예상 금액 미정":data.expectedWon.toLocaleString("ko-KR")+"원"].join("\n")};
  }
  const data=activityCommand.omit({requestKey:true,entity:true,expectedVersion:true}).parse(input);
  const record=targets.get("opportunity/"+data.entityId);
  if(!record) throw new ToolError("이번 대화에서 기회를 조회해 대상을 확인해 주세요.");
  return {path,method:"POST",body:{...data,entity:"opportunity",requestKey,expectedVersion:record.fields.version},summary:["할 일 예약",record.name,publicText(data.body),data.dueOn].join("\n")};
}
export function createBotWriteApi(fetchImpl: typeof fetch = fetch, erp?: ErpConfig) {
  const request = createErpRequest(fetchImpl, erp);
  return {
    async visitProposal(user:string,input:unknown,staffId?:string):Promise<WriteProposal>{
      const {siteName,...cmd}=slackVisitLookup.parse({...z.record(z.unknown()).parse(input),requestKey:randomUUID()});
      const p=z.object({staffId:uuid,siteId:uuid,site:z.string(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).parse(await checkedJson(await request("crm/visit-preview","POST",{...cmd,siteName,slackUserId:user})));
      if(p.staffId!==staffId)throw new ToolError("직원 연결이 바뀌었습니다.");
      return {path:"crm/create_visit",method:"POST",body:{...cmd,siteId:p.siteId,fingerprint:p.fingerprint},summary:["내 방문 일정 등록",publicLabel(p.site),cmd.dueOn,cmd.startsAt?cmd.startsAt+"~"+cmd.endsAt:"시간 미정",publicText(cmd.purpose??"")].join("\n")};
    },
    async quoteProposal(user:string,raw:unknown,targets:TargetRecords,staffId?:string):Promise<WriteProposal>{
      const cmd=quoteCommand.parse({...z.record(z.unknown()).parse(raw),requestKey:randomUUID()});
      if(!targets.has("opportunity/"+cmd.opportunityId))throw new ToolError("먼저 같은 대화에서 견적을 만들 기회를 조회해 주세요.");
      const preview=z.object({staffId:uuid,fingerprint:z.string().regex(/^[a-f0-9]{64}$/),target:z.string(),client:z.string(),title:z.string(),total:z.number().int().safe(),tax:z.number().nullable(),validUntil:z.string().date()}).parse(await checkedJson(await request("crm/quote-preview","POST",{...cmd,slackUserId:user})));
      if(preview.staffId!==staffId)throw new ToolError("직원 연결이 바뀌었습니다. 다시 요청해 주세요.");
      const summary=["견적 초안 작성",publicLabel(preview.target)+" · "+publicLabel(preview.client),publicText(preview.title),...cmd.lines.map(l=>publicText(l.name)+" "+l.quantity+l.unit+" × "+l.unitSupply+"원 − "+l.discount+"원"),quoteTotalLabels[cmd.serviceKind]+" "+preview.total+"원 · "+(preview.tax===null?"면세":"세액 "+preview.tax+"원"),"유효일 "+preview.validUntil].join("\n");
      return {path:"crm/create_quote_draft",method:"POST",body:{...cmd,fingerprint:preview.fingerprint},summary};
    },
    async billProposal(user:string,name:"create_bill_draft"|"request_bill_approval"|"create_bill_from_deposit",input:unknown,targets:TargetRecords): Promise<WriteProposal> {
      const requestKey = randomUUID();
      let body:Record<string,unknown>, path:string, heading:string, preview:z.infer<typeof billPreview>;
      let deposit:DepositSource|undefined, depositLabel="";
      if (name !== "request_bill_approval") {
        const today=new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Seoul",dateStyle:"short"}).format(new Date());
        if (name === "create_bill_from_deposit") {
          const { bankId, ...fields } = z.object({
            bankId: uuid,
            items: z.array(z.unknown()),
            taxType: z.string(),
            customer: customerName(1).optional(),
            supplyMonth: z.string().optional(),
            writtenOn: z.string().optional(),
            title: z.string().optional(),
          }).strict().parse(input);
          const target = targets.get("deposit/" + bankId);
          if (!target || !target.fields.selected) {
            throw new ToolError("입금을 조회하고, 동액이 여러 건이면 입금자명이나 시각을 선택해 주세요.");
          }
          const payers = z.object({
            bankVersion: z.number(),
            remaining: z.number(),
            clients: z.array(z.object({ name: z.string(), id: uuid })),
            existing: z.array(z.string()),
          }).parse(
            await checkedJson(await request("deposits/" + bankId + "/payers", "GET", undefined, undefined, user)),
          );
          deposit = depositSource.parse({
            bankId,
            bankVersion: target.fields.bankVersion,
            amount: target.fields.remaining,
          });
          if (payers.bankVersion !== deposit.bankVersion || payers.remaining !== deposit.amount) {
            throw new ToolError("입금이 바뀌었습니다. 다시 조회해 주세요.");
          }
          const userQuestion = String(target.fields.question ?? "");
          if (payers.existing.length && !/새(?:로운)?\s*(?:청구|계산서|세금계산서)|별도\s*발행/.test(userQuestion)) {
            throw new ToolError(
              "같은 금액의 기존 청구가 있습니다. ERP 입금 앱에서 먼저 연결을 확인해 주세요. " +
                payers.existing.join(", "),
            );
          }
          if (
            fields.customer && !(payers.clients.length === 1 && payers.clients[0].name === fields.customer) &&
            !userQuestion.includes(fields.customer)
          ) {
            throw new ToolError("받는 거래처의 정확한 이름을 선택해 주세요.");
          }
          const customer = fields.customer ?? (payers.clients.length === 1 ? payers.clients[0].name : undefined);
          if (!customer) {
            throw new ToolError(
              payers.clients.length
                ? "거래처를 선택해 주세요. " + payers.clients.map((c) => publicLabel(c.name)).join(", ")
                : "등록된 입금자명과 일치하는 거래처가 없습니다. 거래처명을 알려 주세요.",
            );
          }
          const alias = payers.clients.filter((c) => c.name === customer);
          const recipient = alias.length === 1 ? { clientId: alias[0].id } : { customer };
          if (alias.length === 1) targets.set("client/" + alias[0].id, { name: publicLabel(customer), fields: {} });
          const { customer: _selected, ...details } = fields;
          input = {
            ...details,
            ...recipient,
            amountBasis: "inclusive",
            targetGross: deposit.amount,
            requestApproval: true,
            supplyMonth: fields.supplyMonth ?? today.slice(0, 7) + "-01",
          };
          depositLabel = target.name + " · " + deposit.amount.toLocaleString("ko-KR") + "원 연결";
        }
        const prepared=prepareInvoiceInput(input,today);
        const {customer,clientId,...fields} = draftFields.extend({customer:customerName(1).optional(),clientId:uuid.optional()}).parse(prepared.draft);
        if (!!clientId === !!customer) throw new ToolError("조회한 거래처 번호 또는 정확한 거래처명 하나를 입력해 주세요.");
        if (clientId && !targets.has("client/"+clientId)) throw new ToolError("이번 요청에서 거래처를 먼저 조회해 주세요.");
        const targetId = clientId ?? z.object({id:uuid}).parse(await checkedJson(
          await request("billing/customer","GET",undefined,{name:customer!},user))).id;
        const draft = {...fields,clientId:targetId,requestKey};
        const result = billPreview.extend({fingerprint:z.string().regex(/^[0-9a-f]{64}$/)}).parse(
          await checkedJson(await request("bills/draft-preview","POST",{...draft,requestApproval:prepared.requestApproval,...(deposit && {deposit}),slackUserId:user})));
        preview = result;
        heading = "청구 초안 등록 · " + draft.title + "\n계산서 업종 · " + (draft.industry ?? "정기 식물관리");
        if(deposit) heading=depositLabel+"\n"+heading;
        if (prepared.paymentMentioned) heading = paymentNotice+"\n"+heading;
        if (prepared.requestApproval) heading+="\n등록하면 승인자에게 승인 요청이 갑니다.";
        path = prepared.requestApproval ? "bills/create-and-request" : "bills";
        body = {...draft,...(deposit && {deposit}),expectedStaffId:result.staffId,fingerprint:result.fingerprint,
          ...(prepared.requestApproval && {duplicateIds:result.duplicates.map(v=>v.id)})};
      } else {
        const {id} = z.object({id:uuid}).strict().parse(input);
        const record = targets.get("bill/"+id);
        if (!record || record.fields.workflowStatus !== "draft") throw new ToolError("이번 요청에서 청구 초안을 먼저 조회해 주세요.");
        const result = billPreview.extend({version:z.number().int().positive()}).parse(
          await checkedJson(await request("bills/"+id+"/approval-preview","GET",undefined,undefined,user)));
        if (record.fields.contentVersion !== result.version) throw new ToolError("내용이 변경됐습니다. 청구를 다시 조회해 주세요.");
        preview = result;
        heading = "발행 승인 요청 · " + record.name;
        path = "bills/"+id+"/request-approval";
        body = {requestKey,expectedStaffId:result.staffId,expectedVersion:result.version,duplicateIds:result.duplicates.map(v=>v.id)};
      }
      const matches = preview.duplicates.slice(0,10).map(v=>v.billNo ?? "번호 미상");
      const warning = matches.length ? `중복 경고 · 같은 거래처·공급월·금액의 발행 완료 ${preview.duplicates.length}건 · ${matches.join(", ")}` : "중복 확인 · 일치하는 발행 완료 건 없음";
      return {method:"POST",path,body,summary:[heading,summaryText(preview.summary),warning].join("\n")};
    },
    async linkedStaff(user: string, identity=false) {
      const response = await request("staff/by-slack/" + encodeURIComponent(user), "GET",undefined,identity?{identity:"1"}:undefined);
      if (response.status === 404) return null;
      if (!response.ok) throw new ToolError(`ERP 직원 조회 실패 (HTTP ${response.status})`);
      return z.object({ id:uuid.optional(),name: z.string(), role: z.enum(staffRoles) }).parse(await response.json());
    },
    async save(user: string, proposal: WriteProposal) {
      const response = await request(proposal.path, proposal.method, { ...proposal.body, ...(proposal.expected && { expected: proposal.expected }), slackUserId: user });
      if (!response.ok) {
        const error = z.object({ message: z.string(), fields: z.record(z.string()).optional() })
          .safeParse(await response.json().catch(() => null));
        if (error.success && error.data.fields?.visitHandoff === "true") throw new ToolError(visitHandoff);
        const detail = error.success ? [error.data.message, ...Object.values(error.data.fields ?? {})].join(" ") : "";
        throw new ToolError(`ERP 저장 오류 (HTTP ${response.status}) ${detail}`.trim().slice(0, 500));
      }
      z.object({ success: z.literal(true) }).parse(await response.json());
    },
  };
}

export function createToolExecutor(user: string, fetchImpl: typeof fetch = fetch,
  erp?: ErpConfig, targets?: TargetRecords, question="", financeOnly=false, hidePayers=false) {
  const erpRequest = createErpRequest(fetchImpl, erp);
  async function readErp(entity: "clients" | "channels" | "clients/summary", name?: string) {
    const response = await erpRequest(entity, "GET", undefined, name ? {q:name} : undefined, user);
    if (!response.ok) throw new ToolError(`ERP 조회 실패 (HTTP ${response.status})`);
    const payload: unknown = await response.json();
    if (entity === "clients/summary") {
      const { total, byStatus, byCategory, byVisitCycle } = clientSummary.parse(payload);
      return { "전체 거래처 수": total, 상태별: byStatus, 구분별: byCategory, "방문 주기별": byVisitCycle };
    }
    const { items, hasMore } = erpList.parse(payload);
    if (financeOnly && entity==="clients") return {거래처:items.map(item=>({번호:uuid.parse(item.id),거래처명:publicLabel(z.string().parse(item.name))})),추가결과:hasMore};
    const found: TargetRecords = new Map();
    const rows = entity === "clients" ? { 거래처: items.map(item => customerRow(item, found)) } : { 채널: items.map(item => {
      const pg = selectionValues(z.union([z.array(z.string()), z.string(), z.null()]).parse(item.pg));
      return { ...textFields(item, channelLabels), 결제사: pg, ...targetNumber("channel", { ...item, pg }, found) };
    }) };
    if(hidePayers && "거래처" in rows) rows.거래처?.forEach(row=>{Reflect.deleteProperty(row,"입금자명");});
    found.forEach((record, key) => targets?.set(key, record));
    return { ...rows, 추가결과: hasMore };
  }

  async function findBills(args: z.infer<typeof billsInput>) {
    const response = await erpRequest("bills","GET",undefined,args,user);
    if (response.status === 403) throw new ToolError("연결된 활성 ERP 직원만 청구를 조회할 수 있습니다. (HTTP 403)");
    if (!response.ok) throw new ToolError(`ERP 청구 조회 실패 (HTTP ${response.status})`);
    const {items,hasMore} = z.object({items:z.array(billReadRow),hasMore:z.boolean()}).parse(await response.json());
    return {청구:items.map(r=>{
      targets?.set("bill/"+r.id,{name:r.billNo ?? "번호 미상",fields:{contentVersion:r.contentVersion,workflowStatus:r.workflowStatus}});
      return {번호:r.id,"청구 번호":r.billNo,거래처명:r.customerNames?.map(name => name === null ? null : publicLabel(name))??null,품목:r.itemName === null ? null : publicText(r.itemName),공급가액:r.supplyAmount,
        품목목록:r.lineItems?.map(i=>({...i,name:publicText(i.name)}))??null,작성일:r.writtenOn,과세유형:r.taxType && taxTypeLabels[r.taxType],세액:r.taxAmount,합계:r.totalAmount,
        "발행 상태":r.status,"업무 상태":billStatusLabels[r.workflowStatus],"최근 결재":r.lastApprovalState && approvalStateLabels[r.lastApprovalState],
        "승인번호 있음":r.hasApprovalNumber};
    }),추가결과:hasMore};
  }

  return async (tool: Pick<Anthropic.ToolUseBlock, "id" | "name" | "input">): Promise<Anthropic.ToolResultBlockParam> => {
    const result = { type: "tool_result" as const, tool_use_id: tool.id };
    try {
      const parsed = parseToolInput(tool.name, tool.input);
      let rows;
      switch (parsed.name) {
        case "find_service_requests": {
          const response=await checkedJson(await erpRequest("crm/find_service_requests","GET",undefined,parsed.args,user));
          rows=z.object({items:z.array(requestToolRow).max(20),hasMore:z.boolean()}).parse(response);break;
        }
        case "find_visits": {
          const response=await checkedJson(await erpRequest("crm/find_visits","GET",undefined,parsed.args,user));
          rows=z.object({items:z.array(visitToolRow).max(20),hasMore:z.boolean()}).parse(response);break;
        }
        case "find_subscriptions": {
          const response=await checkedJson(await erpRequest("crm/find_subscriptions","GET",undefined,parsed.args,user));
          rows=z.object({items:z.array(subscriptionRow).max(20),hasMore:z.boolean()}).parse(response);break;
        }
        case "find_quotes": {
          const response = await checkedJson(await erpRequest("crm/find_quotes", "GET", undefined, parsed.args, user));
          rows = z.object({ items: z.array(quoteReadRow).max(20), hasMore: z.boolean() }).parse(response);
          break;
        }
        case "find_opportunities":
        case "find_tasks": {
          const response=await checkedJson(await erpRequest("crm/"+parsed.name,"GET",undefined,parsed.args,user));
          const safe=z.string().transform(publicText), label=z.string().transform(publicLabel);
          if(parsed.name==="find_opportunities") {
            const page=z.object({hasMore:z.boolean(),items:z.array(z.object({id:uuid,title:safe,stage:z.enum(opportunityStages),version:z.number().int(),client:label.nullable(),staff:label,expectedWon:z.number().nullable(),nextDue:z.string().date().nullable()})).max(20)}).parse(response);
            for(const row of page.items) targets?.set("opportunity/"+row.id,{name:row.title,fields:{version:row.version}});
            rows=page;
          } else rows=z.object({hasMore:z.boolean(),items:z.array(z.object({id:uuid,entityId:uuid,target:label,body:safe,staff:label,dueOn:z.string().date()})).max(20)}).parse(response);
          break;
        }
        case "find_deposits": {
          const { today, ...params } = parsed.args;
          const day = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", dateStyle: "short" }).format(
            new Date(),
          );
          const report = z.object({
            items: z.array(
              z.object({
                id: uuid,
                tradedOn: z.string(),
                tradedTime: z.string().nullable(),
                partyLabel: z.string().transform(publicLabel).nullable(),
                amount: countValue,
                bankVersion: countValue,
                remaining: countValue,
                state: z.string(),
              }),
            ),
            count: countValue,
            total: countValue,
            hasMore: z.boolean(),
            lastTradedOn: z.string().nullable(),
            hasStatement: z.boolean(),
          }).parse(
            await checkedJson(
              await erpRequest("deposits", "POST", {
                ...params,
                ...(today && { from: day, to: day }),
                direction: "in",
                limit: 20,
              }, undefined, user),
            ),
          );
          const chosen = report.items.filter((r) =>
            [r.id, r.partyLabel, r.tradedTime].some((v) => v && question.includes(v))
          );
          for (const key of Array.from(targets?.keys() ?? [])) if (key.startsWith("deposit/")) targets!.delete(key);
          for (const r of report.items) {
            targets?.set("deposit/" + r.id, {
              name: [r.tradedOn, r.tradedTime, r.partyLabel].filter(Boolean).join(" · "),
              fields: {
                question,
                bankVersion: r.bankVersion,
                remaining: r.remaining,
                selected: r.remaining > 0 && r.state !== "청구 아님" &&
                  (question.includes(r.id) || report.count === 1 || report.count<=20 && chosen.length === 1 && chosen[0].id === r.id),
              },
            });
          }
          rows = {
            ...report,
            ...(!report.count && {
              안내: report.hasStatement
                ? "가져온 내역에서 일치하는 입금 0건"
                : "이 기간에 가져온 은행 자료가 없습니다.",
            }),
          };
          break;
        }
        case "find_receivables":
          rows = z.object({
            month: z.string(),
            total: countValue.nullable(),
            startOn: z.string().nullable(),
            lastTradedOn: z.string().nullable(),
            clients: z.array(z.object({ id: uuid, name: z.string().transform(publicLabel), total: countValue, count: countValue })),
            hasMore: z.boolean(),
            unknown: countValue,
          }).parse(await checkedJson(await erpRequest("receivables", "GET", undefined, parsed.args, user)));
          break;
        case "find_bills": rows = await findBills(parsed.args); break;
        case "find_customers": rows = await readErp("clients", parsed.args.name); break;
        case "find_channels": rows = await readErp("channels"); break;
        case "client_summary": rows = await readErp("clients/summary"); break;
      }
      return { ...result, content: JSON.stringify(rows) };
    } catch (error) {
      // 임의의 응답 본문이나 fetch 예외에는 비밀값이 있을 수 있다.
      const fallback = "ERP 조회에 실패했습니다.";
      return { ...result, is_error: true, content: error instanceof ToolError ? error.message : fallback };
    }
  };
}
