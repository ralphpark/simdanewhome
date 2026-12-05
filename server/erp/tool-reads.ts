import {visitToolRow} from "../../shared/erp-visits";
import { subscriptionRow } from "../../shared/erp-subscriptions";
import { quoteReadRow } from "../../shared/erp-quotes";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {requestToolRow} from "../../shared/erp-requests";
import { billReadRow, contracts, type Field, fields, type Tool } from "../../shared/erp-tool-contracts";
import {
  billingMethods,
  channelPlatforms,
  channelPurposes,
  clientCategories,
  clientStatuses,
  paymentProviders,
  settlementBanks,
  visitCycles,
} from "../../shared/erp-options";
import { publicLabel, publicText } from "../../shared/erp-validation";
import { depositQuery, matchStates } from "../../shared/erp-payments";
import type { ErpStore } from "./store";
import { botBillsQuery } from "./bill-reads";
import { type Authority, visitScope,subscriptionScope,quoteScope,crmScope, paypleScope, readScope } from "./mcp/oauth";

export const readReasons = {
  invalid_input: "조회 조건을 확인해 주세요.",
  denied: "조회 권한이 없습니다.",
  invalid_cursor: "페이지를 확인해 주세요.",
  range: "조회 기간을 확인해 주세요.",
  too_large: "결과 크기를 초과했습니다.",
  timeout: "조회 시간이 초과됐습니다. 다시 시도해 주세요.",
  unavailable: "ERP 자료를 조회할 수 없습니다. 잠시 후 다시 시도해 주세요.",
  rate_limited: "요청이 많습니다. 잠시 후 다시 시도해 주세요.",
} as const;
export class ReadError extends Error {
  constructor(readonly reason: keyof typeof readReasons) {
    super(readReasons[reason]);
  }
}
// Slack and MCP share these store calls. The caller owns its transport and its disclosure policy.
export function toolReads(store: ErpStore) {
  return {
    customers: (...args: Parameters<ErpStore["botClients"]>) => store.botClients(...args),
    sites: (...args: Parameters<ErpStore["botSites"]>) => store.botSites(...args),
    channels: (...args: Parameters<ErpStore["botChannels"]>) => store.botChannels(...args),
    bills: (...args: Parameters<ErpStore["botBills"]>) => store.botBills(...args),
    finance: (...args: Parameters<ErpStore["payments"]["finance"]>) => store.payments.finance(...args),
    deposits: (...args: Parameters<ErpStore["payments"]["deposits"]>) => store.payments.deposits(...args),
  };
}
export function permitted(auth: Authority, tool: Tool) {
  return auth.scopes.includes(readScope) &&
    (!["find_visits","find_service_requests"].includes(tool)||auth.scopes.includes(visitScope)) && (tool!=="find_subscriptions"||auth.scopes.includes(subscriptionScope)) && (tool!=="find_quotes"||auth.scopes.includes(quoteScope)) &&
    (!(tool==="find_opportunities"||tool==="find_tasks") || auth.scopes.includes(crmScope)) &&
    (tool !== "get_payple_balance" || auth.role === "owner" && auth.scopes.includes(paypleScope));
}
const day = z.string().date(), n = z.number().int().safe();
const text = z.string().transform(publicText).nullable(), uuid = z.string().uuid(), money = n.nullable();
const label = z.string().transform(publicLabel).nullable();
const customerRow = z.object({
  id: uuid,
  name: label,
  status: z.enum(clientStatuses),
  categories: z.array(z.enum(clientCategories)),
  billingMethod: z.enum(billingMethods).nullable(),
  monthlyFee: money,
});
const siteRow = z.object({
  id: uuid,
  clientId: uuid,
  clientName: label,
  name: label,
  visitCycle: z.enum(visitCycles).nullable(),
  preContact: text,
  careNotes: text,
});
const channelRow = z.object({
  id: uuid,
  site: label,
  purpose: z.enum(channelPurposes).nullable(),
  platform: z.enum(channelPlatforms).nullable(),
  pg: z.array(z.enum(paymentProviders)),
  paymentMethods: text,
  fee: text,
  settlementCycle: text,
  settlementBank: z.enum(settlementBanks).nullable(),
  settlementAccountAlias: label,
  refundMethod: text,
});
const billRow = billReadRow.omit({ lineItems: true }).extend({
  billNo: text,
  customerNames: z.array(label).nullable(),
  itemName: text,
  writtenOn: day.nullable(),
  supplyAmount: money,
  taxAmount: money,
  totalAmount: money,
  status: z.enum(["미요청", "발행 중", "발행 완료", "실패", "취소", "발행 여부 확인 필요"]),
});
const depositRow = z.object({
  id: uuid,
  tradedOn: day,
  tradedTime: z.string().regex(/^\d\d:\d\d(?::\d\d(?:\.\d+)?)?$/).nullable(),
  partyLabel: label,
  amount: n,
  remaining: n,
  state: z.enum(matchStates),
});
const clientDue = z.object({ id: uuid, name: label, total: n, count: n });
const billDue = z.object({
  id: uuid,
  billNo: text,
  clientId: uuid.nullable(),
  clientName: label,
  supplyMonth: day.transform((d) => d.slice(0, 7)).nullable(),
  total: money,
  remaining: money,
  category: z.enum(["included", "unknown", "historical"]),
});
const financeSummary = z.object({
  month: fields.month,
  startOn: day.nullable(),
  lastTradedOn: day.nullable(),
  total: money,
  included: n,
  historical: n,
  unknown: n,
  unissued: n,
  cancelled: n,
  review: n,
});
const todaySummary = z.object({
  dayKst: day,
  month: fields.month,
  hasStatement: z.boolean(),
  lastTradedOn: day.nullable(),
  depositCount: money,
  depositTotal: money,
  needsCheckDepositCount: money,
  receivableTotal: money,
  included: n,
  historical: n,
  unknown: n,
});
type Params = Partial<{ [K in Field]: z.output<typeof fields[K]> }>;
export const toolResult = (data: Record<string, unknown>) => ({
  structuredContent: data,
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});
function dates(today: string, from?: string, to?: string, deposits = false) {
  const month = today.slice(0, 7);
  const end = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7), 0)).toISOString().slice(0, 10);
  const range = { from: from ?? (deposits ? today : month + "-01"), to: to ?? (deposits ? today : end) };
  const days = (Date.parse(range.to) - Date.parse(range.from)) / 86400000;
  if (days < 0 || days >= 93) throw new ReadError("range");
  return range;
}
export async function readTool(
  store: ErpStore,
  auth: Authority,
  tool: Tool,
  args: unknown,
  secret: string,
  now = new Date(),
) {
  if (!permitted(auth, tool)) throw new ReadError("denied");
  const parsed = contracts[tool].schema.safeParse(args);
  if (!parsed.success) throw new ReadError("invalid_input");
  const { cursor, limit = 20, ...q }: Params = parsed.data as Params;
  const dayKst = new Date(+now + 9 * 3600000).toISOString().slice(0, 10);
  const interval = tool === "find_bills" || tool === "find_deposits"
    ? dates(dayKst, q.from, q.to, tool === "find_deposits")
    : undefined;
  const month = q.month ?? dayKst.slice(0, 7);
  const sign = (offset: number) =>
    createHmac("sha256", secret).update(JSON.stringify([auth.staffId, tool, q, interval, month, limit, offset]))
      .digest("base64url");
  const offset = cursor ? Number(cursor.split(".")[0]) : 0;
  if (cursor && !timingSafeEqual(Buffer.from(sign(offset)), Buffer.from(cursor.split(".")[1]))) {
    throw new ReadError("invalid_cursor");
  }
  const page = { offset, limit }, reads = toolReads(store), asOf = now.toISOString();
  function list<T>(
    rows: { items: unknown[]; hasMore: boolean },
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    extra: Record<string, unknown> = {},
  ) {
    const items = rows.items.slice(0, limit).map((row) => schema.parse(row));
    const initial = items.length;
    do {
      const hasMore = rows.hasMore || items.length < initial;
      const next = offset + items.length;
      const result = toolResult({
        ...extra,
        asOf,
        items,
        hasMore,
        nextCursor: hasMore ? `${next}.${sign(next)}` : null,
      });
      if (Buffer.byteLength(JSON.stringify(result)) <= 60000) return result;
      items.pop();
    } while (items.length);
    throw new ReadError("too_large");
  }
  switch (tool) {
    case "find_service_requests": return list(await store.requests.toolRows({id:auth.staffId,role:auth.role},offset,limit),requestToolRow);
    case "find_visits": return list(await store.visits.toolRows({id:auth.staffId,role:auth.role},q.period??"today",offset,limit,dayKst,q.assignedTo),visitToolRow);
    case "find_subscriptions": return list(await store.subscriptions.toolRows({ id: auth.staffId, role: auth.role },q.name,offset,limit),subscriptionRow);
    case "find_quotes": return list(await store.quotes.toolRows(q.name, offset, limit), quoteReadRow);
    case "find_tasks":
    case "find_opportunities": {
      const rows=await store.crm.toolRows(tool,q.name,offset,limit);
      if(tool==="find_tasks") return list(rows,z.object({id:uuid,entity:z.string(),entityId:uuid,target:label,body:text,staff:label,dueOn:day}));
      return list(rows,z.object({id:uuid,title:text,stage:z.string(),client:label,staff:label,expectedWon:money,version:n,nextDue:day.nullable()}));
    }
    case "find_customers":
      return list(await reads.customers(q.name!, page), customerRow);
    case "find_sites":
      if (!q.name && !q.clientId) throw new ReadError("invalid_input");
      return list(await reads.sites(q.name, q.clientId, page), siteRow);
    case "find_channels":
      return list(await reads.channels(page, q.site), channelRow);
    case "find_bills": {
      const { unissued, ...filters } = q;
      return list(
        await reads.bills(
          botBillsQuery.parse({ ...filters, ...interval, limit, unissued: unissued?.toString() }),
          undefined,
          offset,
        ),
        billRow,
      );
    }
    case "find_receivables":
    case "find_receivable_bills": {
      const report = await reads.finance(month, q.clientId), meta = financeSummary.parse(report);
      if (tool === "find_receivables") {
        return list(
          { items: report.clients.slice(offset, offset + limit), hasMore: offset + limit < report.clients.length },
          clientDue,
          meta,
        );
      }
      const bills = q.billId ? report.bills.filter((b) => b.id === q.billId) : report.bills;
      return list(
        {
          items: bills.slice(offset, offset + limit).map((b) => ({
            ...b,
            remaining: b.category === "included" ? b.remaining : null,
          })),
          hasMore: offset + limit < bills.length,
        },
        billDue,
        meta,
      );
    }
    case "find_deposits": {
      const result = await reads.deposits(
        "member",
        depositQuery.parse({ ...q, ...interval, limit, direction: "in" }),
        offset,
      );
      return list(result, depositRow, {
        ...interval,
        hasStatement: result.hasStatement,
        lastTradedOn: day.nullable().parse(result.lastTradedOn),
        count: result.hasStatement ? n.parse(result.count) : null,
        total: result.hasStatement ? n.parse(result.total) : null,
      });
    }
    case "get_today_summary":
      return toolResult({ ...todaySummary.parse(await store.payments.today(dayKst)), asOf });
    case "get_payple_balance": {
      const p = await store.payple.summary("live");
      return toolResult({
        asOf,
        status: z.enum(["연결됨", "미연결", "조회 실패", "확인 필요"]).parse(p.status),
        balanceWon: money.parse(p.success?.balance ?? null),
        observedAt: z.string().datetime({ offset: true }).nullable().parse(p.success?.asOf ?? null),
        lastCheckedAt: z.string().datetime({ offset: true }).nullable().parse(p.last?.checkedAt ?? null),
        stale: p.stale,
        pending: p.pending,
        needsReview: !!p.review,
      });
    }
  }
}
