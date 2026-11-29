import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { billingMethods, channelPlatforms, channelPurposes, clientCategories, clientStatuses, isMultiSelect, multiSelectOptions, selectionValues, settlementBanks, staffRoles, visitCycles } from "../../shared/erp-options";
import type { BotChannel, BotClient, BotSite } from "../../shared/erp-schema";
import { createNotionRequest } from "../erp/notion-client";
import { BILL, BILLING_DATA_SOURCE_ID, CUSTOMER, CUSTOMER_DATA_SOURCE_ID, STATUS } from "../erp/notion-schema";

import { activityNoteInput, channelPatch, clientInput, clientPatch, siteInput, sitePatch, storedNote } from "../../shared/erp-validation";
import { channelWrites, clientWrites, type WriteTool } from "./roles";

const statuses = [STATUS.ready, STATUS.pending, STATUS.complete, STATUS.failed] as const;
function customerName(min: number) {
  return z.string().trim().refine(value => {
    const length = Array.from(value).length;
    return length >= min && length <= 100;
  });
}
const customersInput = z.object({ name: customerName(2) }).strict();
const emptyInput = z.object({}).strict();
const billsInput = z.object({
  status: z.enum(statuses).optional(),
  customer: customerName(1).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  limit: z.number().int().min(1).max(50).default(20),
}).strict().refine(({ from, to }) => !from || !to || from <= to);

const readTools: Anthropic.Tool[] = [
  { name: "find_bills", description: "노션 청구 조회. from/to는 계산서 발행일 양 끝을 포함한다. 거래처명 배열의 null은 이름을 확인하지 못한 관계다.",
    input_schema: { type: "object", additionalProperties: false, properties: {
      status: { type: "string", enum: statuses },
      customer: { type: "string", minLength: 1, maxLength: 100, description: "거래처명의 일부" },
      from: { type: "string", format: "date" }, to: { type: "string", format: "date" },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
    } } },
  { name: "find_customers", description: "ERP에서 거래처명 일부로 보관되지 않은 거래처를 최대 20곳 검색한다. 상태·구분·청구 방식·월 관리비·입금자명·사업자 정보·담당자·연락처·주소·메모와 현장별 방문 주기·사전 연락·주차·출입·관리 유의사항을 확인한다.",
    input_schema: { type: "object", properties: { name: { type: "string", minLength: 2, maxLength: 100 } },
      required: ["name"], additionalProperties: false } },
  { name: "find_channels", description: "ERP에서 사이트별 용도·결제사·정산·환불 방법을 조회한다.",
    input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "client_summary", description: "ERP에서 보관되지 않은 전체 거래처 수와 상태별·구분별·방문 주기별 거래처 수를 조회한다. 한 거래처는 같은 구분이나 주기에서 한 번만 센다.",
    input_schema: { type: "object", properties: {}, additionalProperties: false } },
];

export class ToolError extends Error {}

export function parseToolInput(name: string, input: unknown) {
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

type Text = { plain_text: string }[];
type Property = {
  title?: Text; rich_text?: Text; unique_id?: { prefix: string | null; number: number };
  formula?: { string?: string | null; number?: number | null }; relation?: { id: string }[];
  number?: number | null; date?: { start: string } | null; select?: { name: string } | null; email?: string | null;
};
type Page = { id: string; properties: Record<string, Property>; archived?: boolean; in_trash?: boolean };
type PageList = { results: Page[]; has_more: boolean; next_cursor: string | null };
const active = (page: Page) => !page.archived && !page.in_trash;
const textValue = (parts?: Text) => parts?.map(part => part.plain_text).join("").trim() || null;
const relations = (page: Page) => page.properties[BILL.customer]?.relation ?? [];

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
  site: "사이트", url: "주소", purpose: "용도", platform: "운영 플랫폼",
  paymentMethods: "결제 수단", fee: "수수료", settlementCycle: "정산 주기", settlementBank: "정산 은행",
  settlementAccountAlias: "정산 계좌 별칭", refundMethod: "환불 방법", pgSupport: "결제사 고객센터",
  pgAdminUrl: "결제사 관리자", siteAdminUrl: "사이트 관리자",
} satisfies TextLabels<Omit<BotChannel, "id" | "pg" | "memo" | "ownerStaffId">>;

type Entity = "client" | "site" | "channel";
type Action = "create" | "update" | "archive" | "note";
const entityNames = { client: "거래처", site: "현장", channel: "채널" };
const actionNames = { create: "추가", update: "수정", archive: "보관", note: "메모" };
const labels: Record<Entity, Record<string, string>> = {
  client: { ...customerLabels, categories: "구분", monthlyFee: "월 관리비", ownerStaffId: "담당 직원 번호" },
  site: { ...siteLabels, clientId: "거래처 번호" },
  channel: { ...channelLabels, pg: "결제사", memo: "메모", ownerStaffId: "담당 직원 번호" },
};
const choices: Record<string, readonly string[]> = { status: clientStatuses, billingMethod: billingMethods,
  visitCycle: visitCycles, purpose: channelPurposes, platform: channelPlatforms, settlementBank: settlementBanks };
const uuid = z.string().uuid("ERP 항목 번호를 확인해 주세요.");
const appendMemo = { memo: activityNoteInput.optional() };
const botChannelPatch = channelPatch.extend(appendMemo);
const botClientPatch = clientPatch.extend(appendMemo);
function operation(name: WriteTool) {
  const [action, entity] = name.split("_") as [Action, Entity];
  const schema = entity === "channel" ? botChannelPatch : entity === "site"
    ? (action === "create" ? siteInput : sitePatch) : (action === "create" ? clientInput : botClientPatch);
  const multiUpdate = action === "update" && Object.keys(schema.shape).some(isMultiSelect);
  return { action, entity, schema, multiUpdate, title: entityNames[entity] + " " + actionNames[action] };
}
function writeTool(name: WriteTool): Anthropic.Tool {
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
export const tools: Anthropic.Tool[] = [...readTools, ...[...clientWrites, ...channelWrites].map(writeTool)];

export type WriteProposal = { path: string; method: "POST" | "PATCH"; body: Record<string, unknown>; expected?: Record<string, unknown>; summary: string };
type TargetRecord = { name: string; fields: Record<string, unknown> };
export type TargetRecords = Map<string, TargetRecord>;
function displayValue(value: unknown) {
  if (Array.isArray(value)) return value.join(", ") || "비움";
  return value === null || value === "" ? "비움" : String(value);
}
export function prepareWrite(name: WriteTool, input: unknown, targets: TargetRecords): WriteProposal {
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
        lines.push(labels[entity][key] + " · " + displayValue(old) + " → " + displayValue(body[key]));
      } else {
        const display = key === "clientId" ? target("client", String(value)).name + " (" + value + ")" : displayValue(value);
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
function textFields(item: Record<string, unknown>, labels: Record<string, string>) {
  return Object.fromEntries(Object.entries(labels).map(([key, label]) => {
    const value = item[key];
    if (value !== null && typeof value !== "string") throw new ToolError("ERP 응답 형식을 확인해 주세요.");
    if (key === "businessNumber" && typeof value === "string") {
      return [label, value.replace(/^(\d{3})(\d{2})(\d{5})$/, "$1-$2-$3")];
    }
    return [label, value];
  }));
}
function targetNumber(entity: Entity, item: Record<string, unknown>, targets: TargetRecords, parent?: string) {
  if (typeof item.id !== "string" || !uuid.safeParse(item.id).success) return {};
  const name = String(entity === "channel" ? item.site : item.name);
  const fields = Object.fromEntries(Object.entries(item).filter(([key]) => Object.hasOwn(labels[entity], key)));
  targets.set(entity + "/" + item.id, { name: parent ? parent + " / " + name : name, fields });
  return { 번호: item.id };
}
function customerRow(item: Record<string, unknown>, targets: TargetRecords) {
  const { monthlyFee, categories, sites } = clientFields.parse(item);
  return { ...textFields(item, customerLabels), ...targetNumber("client", item, targets), 구분: categories, "월 관리비": monthlyFee,
    현장: sites.map(site => ({ ...textFields(site, siteLabels), ...targetNumber("site", site, targets, String(item.name)) })) };
}

export function billRow(page: Page, names: ReadonlyMap<string, string | null>) {
  const p = page.properties;
  const number = p[BILL.number];
  const unique = number?.unique_id;
  const billNumber = unique ? [unique.prefix, unique.number].filter(value => value != null && value !== "").join("-")
    : number?.number ?? number?.formula?.string ?? number?.formula?.number ?? textValue(number?.rich_text);
  return { "청구 번호": billNumber, 거래처명: relations(page).map(({ id }) => names.get(id) ?? null),
    품목: textValue(p[BILL.item]?.rich_text), 공급가액: p[BILL.supplyCost]?.number ?? null,
    "계산서 발행일": p[BILL.date]?.date?.start?.slice(0, 10) ?? null,
    "발행 상태": p[BILL.status]?.select?.name ?? null, "승인번호 있음": Boolean(textValue(p[BILL.approval]?.rich_text)) };
}

type ErpConfig = { baseUrl: string; token?: string };
function createErpRequest(fetchImpl: typeof fetch, erp?: ErpConfig) {
  return async (path: string, method: "GET" | "POST" | "PATCH", body?: object, q?: string) => {
    const erpToken = erp ? erp.token : process.env.ERP_BOT_TOKEN;
    if (!erpToken?.trim()) throw new ToolError("ERP_BOT_TOKEN 설정이 필요합니다.");
    const url = new URL(`/api/erp/bot/${path}`, erp?.baseUrl || process.env.ERP_BASE_URL || "https://simda.kr");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
      throw new ToolError("ERP_BASE_URL은 HTTPS 주소여야 합니다.");
    }
    if (q) url.searchParams.set("q", q);
    return fetchImpl(url, {
      method, headers: { Authorization: `Bearer ${erpToken}`, ...(body && { "Content-Type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
  };
}

export function createBotWriteApi(fetchImpl: typeof fetch = fetch, erp?: ErpConfig) {
  const request = createErpRequest(fetchImpl, erp);
  return {
    async linkedStaff(user: string) {
      const response = await request("staff/by-slack/" + encodeURIComponent(user), "GET");
      if (response.status === 404) return null;
      if (!response.ok) throw new ToolError(`ERP 직원 조회 실패 (HTTP ${response.status})`);
      return z.object({ name: z.string(), role: z.enum(staffRoles) }).parse(await response.json());
    },
    async save(user: string, proposal: WriteProposal) {
      const response = await request(proposal.path, proposal.method, { ...proposal.body, ...(proposal.expected && { expected: proposal.expected }), slackUserId: user });
      if (!response.ok) {
        const error = z.object({ message: z.string(), fields: z.record(z.string()).optional() })
          .safeParse(await response.json().catch(() => null));
        const detail = error.success ? [error.data.message, ...Object.values(error.data.fields ?? {})].join(" ") : "";
        throw new ToolError(`ERP 저장 오류 (HTTP ${response.status}) ${detail}`.trim().slice(0, 500));
      }
      z.object({ success: z.literal(true) }).parse(await response.json());
    },
  };
}

export function createToolExecutor(token: string, fetchImpl: typeof fetch = fetch,
  erp?: ErpConfig, targets?: TargetRecords) {
  const erpRequest = createErpRequest(fetchImpl, erp);
  const request = createNotionRequest(token, fetchImpl);

  async function* query(source: string, filter: unknown, pageSize: number,
    sorts?: { property: string; direction: "ascending" | "descending" }[]) {
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      const response = await request("POST", `/data_sources/${source}/query`, {
        filter, sorts, page_size: pageSize, ...(cursor && { start_cursor: cursor }),
      });
      if (!response.ok) throw new ToolError(`노션 목록 조회 실패 (HTTP ${response.status})`);
      const page: PageList = await response.json();
      yield page.results.filter(active);
      if (!page.has_more) break;
      cursor = page.next_cursor;
      if (!cursor || seen.has(cursor)) throw new ToolError("노션 조회 커서 오류");
      seen.add(cursor);
    } while (cursor);
  }
  const namedCustomers = (name: string, size: number) =>
    query(CUSTOMER_DATA_SOURCE_ID, { property: CUSTOMER.title, title: { contains: name } }, size);

  async function readErp(entity: "clients" | "channels" | "clients/summary", name?: string) {
    const response = await erpRequest(entity, "GET", undefined, name);
    if (!response.ok) throw new ToolError(`ERP 조회 실패 (HTTP ${response.status})`);
    const payload: unknown = await response.json();
    if (entity === "clients/summary") {
      const { total, byStatus, byCategory, byVisitCycle } = clientSummary.parse(payload);
      return { "전체 거래처 수": total, 상태별: byStatus, 구분별: byCategory, "방문 주기별": byVisitCycle };
    }
    const { items, hasMore } = erpList.parse(payload);
    const found: TargetRecords = new Map();
    const rows = entity === "clients" ? { 거래처: items.map(item => customerRow(item, found)) } : { 채널: items.map(item => {
      const pg = selectionValues(z.union([z.array(z.string()), z.string(), z.null()]).parse(item.pg));
      return { ...textFields(item, channelLabels), 결제사: pg, ...targetNumber("channel", { ...item, pg }, found) };
    }) };
    found.forEach((record, key) => targets?.set(key, record));
    return { ...rows, 추가결과: hasMore };
  }

  async function findBills(args: z.infer<typeof billsInput>) {
    const conditions: object[] = [];
    if (args.status) conditions.push({ property: BILL.status, select: { equals: args.status } });
    if (args.from) conditions.push({ property: BILL.date, date: { on_or_after: args.from } });
    if (args.to) conditions.push({ property: BILL.date, date: { on_or_before: args.to } });
    const bills = new Map<string, Page>();
    // 거래처명으로 먼저 관계 ID를 찾아 청구 쿼리에 적용한다. limit 밖의 청구도 검색 대상이다.
    async function collect(customerIds?: string[]) {
      const filters = [...conditions];
      if (customerIds) filters.push({ or: customerIds.map(id => ({ property: BILL.customer, relation: { contains: id } })) });
      const filter = filters.length > 1 ? { and: filters } : filters[0];
      const batch = new Set<string>();
      for await (const page of query(BILLING_DATA_SOURCE_ID, filter, args.limit, [{ property: BILL.date, direction: "descending" }])) {
        for (const row of page) {
          bills.set(row.id, row);
          batch.add(row.id);
          if (batch.size > args.limit) return;
        }
      }
    }
    const names = new Map<string, string | null>();
    if (args.customer) {
      for await (const matches of namedCustomers(args.customer, 50)) {
        if (!matches.length) continue;
        for (const row of matches) names.set(row.id, textValue(row.properties[CUSTOMER.title]?.title));
        await collect(matches.map(row => row.id));
      }
    } else {
      await collect();
    }

    // 거래처가 여러 페이지에 걸치면 각 청구 쿼리의 최신 결과를 합친 뒤 한도를 적용한다.
    const issuedAt = (row: Page) => {
      const start = row.properties[BILL.date]?.date?.start;
      return start ? Date.parse(start) : -Infinity;
    };
    const selected = Array.from(bills.values()).sort((a, b) => issuedAt(b) - issuedAt(a)).slice(0, args.limit);
    let reads = 0;
    for (const bill of selected) {
      for (const { id } of relations(bill)) {
        if (names.has(id) || reads >= 20) continue;
        reads++;
        const response = await request("GET", `/pages/${encodeURIComponent(id)}`);
        if (!response.ok && response.status !== 404) throw new ToolError(`노션 거래처 조회 실패 (HTTP ${response.status})`);
        const page: Page | null = response.ok ? await response.json() : null;
        names.set(id, page && active(page) ? textValue(page.properties[CUSTOMER.title]?.title) : null);
      }
    }
    return { 청구: selected.map(row => billRow(row, names)), 추가결과: bills.size > args.limit };
  }

  return async (tool: Pick<Anthropic.ToolUseBlock, "id" | "name" | "input">): Promise<Anthropic.ToolResultBlockParam> => {
    const result = { type: "tool_result" as const, tool_use_id: tool.id };
    try {
      const parsed = parseToolInput(tool.name, tool.input);
      let rows;
      switch (parsed.name) {
        case "find_bills": rows = await findBills(parsed.args); break;
        case "find_customers": rows = await readErp("clients", parsed.args.name); break;
        case "find_channels": rows = await readErp("channels"); break;
        case "client_summary": rows = await readErp("clients/summary"); break;
      }
      return { ...result, content: JSON.stringify(rows) };
    } catch (error) {
      // 임의의 응답 본문이나 fetch 예외에는 비밀값이 있을 수 있다.
      const fallback = tool.name === "find_bills" ? "노션 조회에 실패했습니다." : "ERP 조회에 실패했습니다.";
      return { ...result, is_error: true, content: error instanceof ToolError ? error.message : fallback };
    }
  };
}
