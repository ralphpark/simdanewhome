import { randomUUID } from "node:crypto";
import { isMultiSelect, selectionValues } from "../../shared/erp-options";
import { z } from "zod";
import { channelInput, clientInput, siteInput, type ChannelInput, type ClientInput, type SiteInput } from "../../shared/erp-validation";
import type { ActivityChanges, ErpChannel, ErpClient, ErpSite } from "../../shared/erp-schema";
import type { createNotionRequest } from "./notion-client";
import { BILL, extraBillTypes, CUSTOMER, CUSTOMER_DATA_SOURCE_ID } from "./notion-schema";
import { activityDiff } from "./store";

const sourceUuid = z.string().uuid();
const textParts = z.array(z.object({ plain_text: z.string() }));
type Request = ReturnType<typeof createNotionRequest>;
export type SourcePage = { id: string; last_edited_time?: string; properties: Record<string, unknown> };
type Source = "client" | "channel";
type Entity = Source | "site";

export class ImportProblem extends Error {}
async function* notionList(request: Request, path: string, body: object) {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const response = await request("POST", path, {
      ...body, page_size: 100, ...(cursor && { start_cursor: cursor }),
    });
    if (!response.ok) throw new ImportProblem(`노션 목록 조회 실패 (HTTP ${response.status})`);
    const list = z.object({
      results: z.array(z.unknown()), has_more: z.boolean(), next_cursor: z.string().nullable(),
    }).safeParse(await response.json());
    if (!list.success) throw new ImportProblem("노션 목록 응답 형식을 확인해 주세요.");
    yield* list.data.results;
    if (!list.data.has_more) return;
    cursor = list.data.next_cursor;
    if (!cursor || seen.has(cursor)) throw new ImportProblem("노션 목록 커서가 반복되거나 누락됐습니다.");
    seen.add(cursor);
  } while (cursor);
}

const notionObject = z.object({
  id: sourceUuid, archived: z.boolean().optional(), in_trash: z.boolean().optional(),
});
export async function discoverChannels(request: Request) {
  const ids = new Set<string>();
  const schema = notionObject.extend({ title: textParts, object: z.literal("data_source") });
  for await (const item of notionList(request, "/search", { query: "채널·결제", filter: { property: "object", value: "data_source" } })) {
    const result = schema.safeParse(item);
    if (!result.success) continue;
    const row = result.data;
    const title = row.title.map(part => part.plain_text).join("").trim();
    if (!row.archived && !row.in_trash && title === "채널·결제") ids.add(row.id);
  }
  if (ids.size !== 1) throw new ImportProblem("‘채널·결제’ 데이터 소스를 특정할 수 없습니다. --channels-source UUID로 지정해 주세요.");
  return Array.from(ids)[0];
}

export async function readSource(request: Request, sourceId: string, entity: Source | "bill") {
  if (!sourceUuid.safeParse(sourceId).success) throw new ImportProblem("데이터 소스 ID는 UUID여야 합니다.");
  // Property names come from the data source itself, even when it contains no pages.
  const sourcePath = `/data_sources/${sourceId}`;
  const response = await request("GET", sourcePath);
  if (!response.ok) throw new ImportProblem(`노션 데이터 소스 속성 조회 실패 (HTTP ${response.status})`);
  const meta = z.object({ properties: z.record(z.unknown()) }).safeParse(await response.json());
  if (!meta.success) throw new ImportProblem("노션 데이터 소스 속성 목록을 읽을 수 없습니다.");
  const fieldNames = Object.keys(meta.data.properties);
  const issues = entity === "bill" ? billMappingIssues(sourceId, meta.data.properties) : missingMappings(entity, sourceId, fieldNames);
  const pages = new Map<string, SourcePage>();
  const schema = notionObject.extend({ last_edited_time: z.string().datetime({ offset: true }).optional(), properties: z.record(z.unknown()) });
  for await (const item of notionList(request, `${sourcePath}/query`, {})) {
    const page = schema.safeParse(item);
    if (!page.success) throw new ImportProblem("노션 페이지 ID 또는 속성을 읽을 수 없습니다.");
    if (page.data.archived || page.data.in_trash) continue;
    const key = entity === "bill" ? page.data.id.toLowerCase() : page.data.id;
    if (entity === "bill" && pages.has(key)) throw new ImportProblem(`청구 ${key} · 원본이 조회 중 중복되었습니다. 동결 상태에서 다시 조회해 주세요.`);
    pages.set(key, page.data);
  }
  return { pages: Array.from(pages.values()), issues };
}

const clientFields = {
  name: [CUSTOMER.title], status: ["상태"], categories: ["구분"], billingMethod: ["청구 방식"], monthlyFee: ["월 관리비"],
  payerNames: ["입금자명"], legalName: [CUSTOMER.company, "상호"], businessNumber: [CUSTOMER.businessNumber, "사업자등록번호"],
  representative: [CUSTOMER.representative], businessType: [CUSTOMER.businessType], businessItem: [CUSTOMER.businessItem],
  invoiceEmail: [CUSTOMER.email], email: ["이메일"], contactPerson: ["고객 담당자"], phone: ["연락처"], address: ["주소"], memo: ["메모"],
};
const siteFields = {
  address: ["현장 주소", "주소"], visitCycle: ["방문 주기"], preContact: ["사전 연락"],
  accessNotes: ["주차·출입 요령", "주차/출입 요령", "주차·출입"], careNotes: ["관리 유의사항"],
  contactPerson: ["현장 담당자", "고객 담당자"], phone: ["현장 연락처", "연락처"],
};
const channelFields = {
  site: ["사이트", "사이트명"], url: ["주소", "사이트 주소", "주소(URL)", "홈페이지 주소", "URL"], purpose: ["용도"], platform: ["운영 플랫폼", "플랫폼", "운영"],
  pg: ["결제사(PG)", "결제사", "PG사", "PG"], paymentMethods: ["결제 수단", "결제 방식"], fee: ["수수료"], settlementCycle: ["정산 주기"],
  settlementBank: ["정산 은행"], settlementAccountAlias: ["정산 계좌(별칭)", "정산 계좌(별칭만)", "정산 계좌 별칭", "정산 계좌"],
  refundMethod: ["환불 방법", "환불 위치·방법", "환불"], pgSupport: ["결제사 고객센터", "PG 고객센터"],
  pgAdminUrl: ["결제사 관리자 URL", "PG 관리자 URL", "PG 관리자", "결제사 관리자 링크", "결제사 관리자"],
  siteAdminUrl: ["사이트 관리자 URL", "사이트 관리자 링크", "사이트 관리자"], memo: ["메모"],
};
const property = z.object({
  title: textParts.optional(), rich_text: textParts.optional(), number: z.number().nullable().optional(),
  url: z.string().nullable().optional(), email: z.string().nullable().optional(), phone_number: z.string().nullable().optional(),
  select: z.object({ name: z.string() }).nullable().optional(), status: z.object({ name: z.string() }).nullable().optional(),
  multi_select: z.array(z.object({ name: z.string() })).optional(), checkbox: z.boolean().optional(),
  has_more: z.boolean().optional(),
});

function readValue(input: unknown, key: string): unknown {
  const result = property.safeParse(input);
  if (!result.success || result.data.has_more) throw new Error("unsupported property");
  const p = result.data;
  if (p.multi_select) {
    const names = p.multi_select.map(item => item.name);
    return isMultiSelect(key) ? names : names.join(", ") || null;
  }
  const choice = p.select ?? p.status;
  if (isMultiSelect(key)) {
    if (choice) return [choice.name];
    if (p.select === null || p.status === null) return [];
    const parts = p.title ?? p.rich_text;
    if (key === "pg" && parts) return selectionValues(parts.map(part => part.plain_text).join("").trim() || null);
    throw new Error("unsupported selection");
  }
  if (choice) return choice.name;
  if (p.select === null || p.status === null) return null;
  if (p.checkbox !== undefined) return p.checkbox ? "필요" : "불필요";
  if (p.number !== undefined) return key === "monthlyFee" || p.number === null ? p.number : String(p.number);
  const parts = p.title ?? p.rich_text;
  if (parts) return parts.map(part => part.plain_text).join("").trim() || null;
  for (const value of [p.url, p.email, p.phone_number]) if (value !== undefined) return value;
  throw new Error("unsupported property");
}

export type ImportIssue = { entity: Entity | "bill"; sourceId: string; field: string; reason: string };
function billMappingIssues(sourceId: string, properties: Record<string, unknown>): ImportIssue[] {
  const fields = Object.keys(properties);
  const known: readonly string[] = [...Object.values(BILL), ...Object.keys(extraBillTypes)];
  const missing = known.filter(field => !fields.includes(field));
  const extra = fields.filter(field => !known.includes(field));
  const issues: ImportIssue[] = [...missing, ...extra].map(field => ({ entity: "bill", sourceId, field,
    reason: missing.includes(field) ? "필수 원본 칸이 없습니다." : "추가 원본 칸의 대응을 확인해 주세요." }));
  const types: Record<typeof BILL[keyof typeof BILL], string[]> = {
    [BILL.title]: ["title"], [BILL.customer]: ["relation"], [BILL.item]: ["rich_text"], [BILL.supplyCost]: ["number"],
    [BILL.date]: ["date"], [BILL.requested]: ["checkbox"], [BILL.status]: ["select","status"], [BILL.approval]: ["rich_text"],
    [BILL.error]: ["rich_text"], [BILL.key]: ["rich_text"], [BILL.reference]: ["rich_text"], [BILL.industry]: ["select"],
    [BILL.invoiced]: ["checkbox"], [BILL.number]: ["unique_id","number","formula","rich_text"],
  };
  for (const [field, allowed] of Object.entries({ ...types, ...Object.fromEntries(Object.entries(extraBillTypes).map(([name, type]) => [name, [type]])) })) {
    if (!Object.hasOwn(properties, field)) continue;
    const type = z.object({ type: z.string() }).safeParse(properties[field]);
    if (!type.success || !allowed.includes(type.data.type)) issues.push({ entity: "bill", sourceId, field, reason: "원본 칸의 자료형을 확인해 주세요." });
  }
  return issues;
}
const normalize = (label: string) => label.replace(/\s+/g, "").toLowerCase();
function missingMappings(entity: Source, sourceId: string, fieldNames: string[]): ImportIssue[] {
  const known = new Set(fieldNames.map(normalize));
  const issues: ImportIssue[] = [];
  const check = (target: Entity, fields: Record<string, string[]>) => {
    for (const aliases of Object.values(fields)) {
      if (!aliases.some(label => known.has(normalize(label)))) {
        issues.push({ entity: target, sourceId, field: aliases[0], reason: "데이터 소스에서 매핑할 칸 이름을 찾지 못했습니다." });
      }
    }
  };
  if (entity === "client") {
    check("client", clientFields);
    check("site", siteFields);
  } else {
    check("channel", channelFields);
  }
  return issues;
}
function mapped(page: SourcePage, fields: Record<string, string[]>, entity: Entity, issues: ImportIssue[]) {
  const props = new Map(Object.entries(page.properties).map(([label, value]) => [normalize(label), value]));
  const data: Record<string, unknown> = {};
  for (const [key, aliases] of Object.entries(fields)) {
    const label = aliases.find(name => props.has(normalize(name)));
    if (!label) continue;
    try {
      const value = readValue(props.get(normalize(label)), key);
      if (key === "status") data[key] = value ?? "진행중";
      else data[key] = value;
    } catch {
      issues.push({ entity, sourceId: page.id, field: aliases[0], reason: "지원되지 않거나 잘린 노션 속성" });
    }
  }
  return data;
}

function validated<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, page: SourcePage, entity: Entity,
  fields: Record<string, string[]>, issues: ImportIssue[]) {
  const data = mapped(page, fields, entity, issues);
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    const key = String(issue.path[0]);
    const reason = key === "businessNumber" ? "사업자번호 형식·검증 숫자 확인"
      : issue.message.startsWith("계좌번호") ? "계좌번호처럼 보이는 값"
      : issue.message.startsWith("비밀번호는 적지") ? "비밀번호처럼 보이는 값" : "형식 또는 선택지 확인";
    issues.push({ entity, sourceId: page.id, field: fields[key]?.[0] ?? key, reason });
  }
  return null;
}

type ClientGroup = { entity: "client"; sourceId: string; client: ClientInput; site: Omit<SiteInput, "clientId"> };
type ChannelGroup = { entity: "channel"; sourceId: string; channel: ChannelInput };
export type ImportGroup = ClientGroup | ChannelGroup;
const siteFieldsInput = siteInput.omit({ clientId: true });
export function convertPages(clients: SourcePage[], channels: SourcePage[]) {
  const groups: ImportGroup[] = [];
  const issues: ImportIssue[] = [];
  for (const page of clients) {
    const before = issues.length;
    const client = validated(clientInput, page, "client", clientFields, issues);
    const site = validated(siteFieldsInput, page, "site", siteFields, issues);
    if (client && site && issues.length === before) groups.push({ entity: "client", sourceId: page.id, client, site });
  }
  for (const page of channels) {
    const before = issues.length;
    const channel = validated(channelInput, page, "channel", channelFields, issues);
    if (channel && issues.length === before) groups.push({ entity: "channel", sourceId: page.id, channel });
  }
  return { groups, issues };
}

type RowByEntity = { client: ErpClient; site: ErpSite; channel: ErpChannel };
type DataByEntity = { client: ClientInput; site: SiteInput; channel: ChannelInput };
export type ImportStep<K extends Entity = Entity> = {
  [E in K]: { entity: E; id: string; sourceId: string; data: DataByEntity[E];
    action: "create" | "update" | "unchanged" | "protected"; changes: ActivityChanges | null }
}[K];
export type Existing = { [K in Entity]: RowByEntity[K][] };

// PostgreSQL supplies epoch microseconds as decimal strings, preserving its timestamp precision.
export type ImportHistory = { entity: string; entityId: string | null; lastImport: string | null; lastEdit: string | null };
export function importDecision(previous: object | undefined, data: object, protectedRow: boolean) {
  if (!previous) return { action: "create" as const, changes: null };
  if (protectedRow) return { action: "protected" as const, changes: null };
  const changes = activityDiff(previous, data);
  if (!Object.keys(changes).length) return { action: "unchanged" as const, changes: null };
  return { action: "update" as const, changes };
}
export function planImport(groups: ImportGroup[], existing: Existing, history: ImportHistory[] = []) {
  const steps: ImportStep[] = [];
  const protectedRows = new Set(history.filter(row => row.lastEdit !== null
    && (row.lastImport === null || BigInt(row.lastEdit) >= BigInt(row.lastImport))).map(row => `${row.entity}:${row.entityId}`));
  const bySource = <T extends { sourceId: string | null }>(rows: T[]) => new Map(rows.map(row => [row.sourceId, row]));
  const clients = bySource(existing.client), sites = bySource(existing.site), channels = bySource(existing.channel);
  function decision(entity: Entity, previous: { id: string } | undefined, data: object) {
    return importDecision(previous, data, !!previous && protectedRows.has(`${entity}:${previous.id}`));
  }
  for (const group of groups) {
    const { sourceId } = group;
    if (group.entity === "client") {
      const client = clients.get(sourceId);
      const id = client?.id ?? randomUUID();
      steps.push({ entity: "client", sourceId, id, data: group.client, ...decision("client", client, group.client) });
      const site = sites.get(sourceId);
      const data = { ...group.site, clientId: id };
      steps.push({ entity: "site", sourceId, id: site?.id ?? randomUUID(), data, ...decision("site", site, data) });
    } else {
      const channel = channels.get(sourceId);
      steps.push({ entity: "channel", sourceId, id: channel?.id ?? randomUUID(), data: group.channel,
        ...decision("channel", channel, group.channel) });
    }
  }
  return steps;
}

export async function runNotionImport(request: Request, channelSource: string, dryRun: boolean,
  persist: (groups: ImportGroup[], dryRun: boolean) => Promise<ImportStep[]>, reportIssue: (issue: ImportIssue) => void) {
  const [clients, channels] = await Promise.all([
    readSource(request, CUSTOMER_DATA_SOURCE_ID, "client"), readSource(request, channelSource, "channel"),
  ]);
  const converted = convertPages(clients.pages, channels.pages);
  const issues = [...clients.issues, ...channels.issues, ...converted.issues];
  issues.forEach(reportIssue);
  if (issues.length && !dryRun) throw new ImportProblem("검증 문제가 있어 반영하지 않았습니다.");
  const steps = await persist(converted.groups, dryRun);
  return { steps, issues };
}
