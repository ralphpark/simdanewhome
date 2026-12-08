import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { getTableColumns, getTableName, SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { billAmounts, lineAmounts } from "../../../shared/erp-billing";
import {
  erpBankReviews,erpBankImports,erpBankTransactions,erpPaymentSettings,erpBillBankMatches,erpBankOperations,erpBankPayerAliases,
  paypleChecks,paypleSettings,paypleAlerts,paypleWithdrawals,
  erpActivity,
  erpApprovals,
  erpBillIssueAttempts,
  erpBills,
  erpChannels,
  erpClients,
  erpSites,
  erpStaff,
} from "../../../shared/erp-schema";
import { bookings, b2bProposals } from "../../../shared/schema";
import {erpCosts,erpCostChannels,erpCostSettings,serviceRequests,requestVisits,visitSurveys,surveyOptOuts,visitExtras,visitChecks,fieldPhotos,visitReports,visitRecipients,visitDriveCopies,visitDeliveries,erpVisitReasonHistory,erpVisitOccurrenceLinks,erpVisitRules,erpClosedDays,erpVisitProgress,erpVisits,erpSiteAssets,erpAssetReplacements,erpVisitReminders,driveConnections,driveStates,driveLinks,driveDestinations,driveCopies,subscriptionTerms,contractBills,contractEvents,signRequests,signDeliveries,signEvents,signContracts,signEvidence,erpQuotes,erpQuoteRevisions,erpQuoteFiles, erpOpportunities, erpTasks, erpCrmIntake } from "../../../shared/erp-schema";
import type { BillingDb } from "../billing-records";

// Transactional fixture for the small Drizzle query subset used by the workflow.
// Unknown predicates fail the test. No driver, connection or external service is used.
type Row = Record<string, any>;
type Tables = Record<string, Row[]>;
const tables = [erpCosts,erpCostChannels,erpCostSettings,serviceRequests,requestVisits,visitSurveys,surveyOptOuts,visitExtras,visitChecks,fieldPhotos,visitReports,visitRecipients,visitDriveCopies,visitDeliveries,erpVisitReasonHistory,erpVisitOccurrenceLinks,erpVisitRules,erpClosedDays,erpVisitProgress,erpVisits,erpSiteAssets,erpAssetReplacements,erpVisitReminders,driveConnections,driveStates,driveLinks,driveDestinations,driveCopies,subscriptionTerms,contractBills,contractEvents,signRequests,signDeliveries,signEvents,signContracts,signEvidence,erpQuotes,erpQuoteRevisions,erpQuoteFiles,bookings,b2bProposals,erpOpportunities,erpTasks,erpCrmIntake,erpBankReviews,paypleChecks,paypleSettings,paypleAlerts,paypleWithdrawals,erpBankImports,erpBankTransactions,erpPaymentSettings,erpBillBankMatches,erpBankOperations,erpBankPayerAliases,erpBills, erpApprovals, erpBillIssueAttempts, erpActivity, erpChannels, erpClients, erpSites, erpStaff];
const dialect = new PgDialect();
const names = new Map(
  tables.flatMap((t) =>
    Object.entries(getTableColumns(t)).map(([key, c]) => [getTableName(t) + "." + c.name, key] as const),
  ),
);
const name = (t: Table) => getTableName(t);
const qualified = /"([^"]+)"\."([^"]+)"/g;

function predicate(condition: SQL | undefined, ctx: Row): boolean {
  if (!condition) return true;
  const { sql, params } = dialect.sqlToQuery(condition);
  const expression = sql.replace(qualified, (_, t, c) => t + "." + names.get(t + "." + c));
  function value(token: string): any {
    if (token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1);
    const concat = token.match(/^concat\(([^,]+),([^,]+)\)$/);
    if (concat) return String(value(concat[1])) + String(value(concat[2]));
    if (token === "now()") return "2026-11-30T00:00:00Z";
    if (token.startsWith("$")) return params[Number(token.slice(1)) - 1];
    const [table, field] = token.split(".");
    const json=field?.match(/^(\w+)->>'(\w+)'$/);
    return json ? ctx[table]?.[json[1]]?.[json[2]] : ctx[table]?.[field];
  }
  function check(text: string): boolean {
    for (const op of [" or ", " and "]) {
      let level = 0;
      for (let i = 0; i < text.length; i++) {
        if (!level && text.startsWith(op, i))
          return op === " and "
            ? check(text.slice(0, i)) && check(text.slice(i + op.length))
            : check(text.slice(0, i)) || check(text.slice(i + op.length));
        if (text[i] === "(") level++;
        if (text[i] === ")") level--;
      }
    }
    if (text.startsWith("(") && text.endsWith(")")) return check(text.slice(1, -1));
    if (text === "false") return false;
    const success = text.match(/^(\S+)->>'ok'='true'$/);
    if (success) return value(success[1])?.ok === true;
    const present = text.match(/^(\S+) is not null$/);
    if (present) return value(present[1]) != null;
    let m = text.match(/^(\S+) is null$/);
    if (m) return value(m[1]) == null;
    m = text.match(/^(\S+) in \((.+)\)$/);
    if (m) return m[2].split(", ").some((p) => value(p) === value(m![1]));
    m = text.match(/^(\S+) ilike (\S+)$/);
    if (m) return String(value(m[1]) ?? "").toLowerCase().includes(String(value(m[2])).slice(1,-1).replace(/\\(.)/g,"$1").toLowerCase());
    m = text.match(/^(\S+) >= (\S+)$/);
    if (m) return new Date(value(m[1])).getTime() >= new Date(value(m[2])).getTime();
    m = text.match(/^(\S+) (=|<>|<=|<|>) (\S+)$/);
    if (m)
      return m[2] === "="
        ? value(m[1]) === value(m[3])
        : m[2] === "<>"
          ? value(m[1]) !== value(m[3])
          : m[2] === "<" ? value(m[1]) < value(m[3]) : m[2] === ">" ? value(m[1]) > value(m[3]) : value(m[1]) <= value(m[3]);
    throw Error("지원하지 않는 테스트 조건 " + text);
  }
  return check(expression);
}

export function fixtureDatabase(execute?: (query: string, params: unknown[], rows: Tables) => Row[]) {
  let quoteSequence=0;
  const locks:string[]=[], lockModes: [string,string][]=[];
  let rows: Tables = Object.fromEntries(tables.map((t) => [name(t), []]));
  let tail = Promise.resolve();
  let rejectCommit: ((s: Tables) => boolean) | undefined;
  function client(data: () => Tables) {
    function operation(kind: "select" | "insert" | "update" | "delete", base?: Table, fields?: Row) {
      let table = base!,
        condition: SQL | undefined,
        changes: Row = {},
        returns = fields,
        max = Infinity, skip = 0, ignoreConflicts = false;
      let batchRows: Row[] | undefined;
      let paypleOrder: {key:string; desc:boolean}[]=[];
      const joins: { table: Table; on: SQL; left?: boolean }[] = [];
      const query = {
        from(t: Table) {
          table = t;
          return query;
        },
        where(w: SQL) {
          condition = w;
          return query;
        },
        innerJoin(table: Table, on: SQL) {
          joins.push({ table, on });
          return query;
        },
        leftJoin(table: Table, on: SQL) {
          joins.push({table,on,left:true});
          return query;
        },
        $dynamic() { return query; },
        offset(n: number) { skip=n; return query; },
        set(r: Row) {
          changes = r;
          return query;
        },
        values(r: Row | Row[]) {
          if (Array.isArray(r)) batchRows = r;
          else changes = r;
          return query;
        },
        for(mode:string) {
          lockModes.push([name(table),mode]);
          locks.push("lock "+name(table));
          return query;
        },
        orderBy(...columns: unknown[]) {
          if (table===paypleChecks||table===visitReports) paypleOrder=columns.map(col=>{
            if (!(col instanceof SQL)) throw Error("테스트 정렬 칸을 확인해 주세요.");
            const expr=dialect.sqlToQuery(col).sql;
            const key=expr.replace(qualified,(_,t,c)=>names.get(t+"."+c)!).split(" ")[0];
            return {key,desc:expr.endsWith(" desc")};
          });
          return query;
        },
        limit(n: number) {
          max = n;
          return query;
        },
        onConflictDoNothing() {
          ignoreConflicts=true;
          return query;
        },
        returning(f?: Row) {
          returns = f;
          return query;
        },
        then(resolve: (r: Row[]) => unknown, reject: (e: unknown) => unknown) {
          try {
            const all = data(),
              tab = name(table),
              stored = all[tab];
            let contexts: Row[] = stored.map((r) => ({ [tab]: r }));
            for (const join of joins) {
              const jt = name(join.table);
              contexts = contexts.flatMap((c) => {
                const matches=all[jt].map((r) => ({ ...c, [jt]: r })).filter((joined) => predicate(join.on, joined));
                return matches.length || !join.left ? matches : [{...c,[jt]:null}];
              });
            }
            contexts = contexts.filter((c) => predicate(condition, c));
            if (paypleOrder.length) contexts.sort((a,b)=>{
              for(const {key,desc} of paypleOrder) {
                const cmp=String(a[tab][key]).localeCompare(String(b[tab][key]));
                if(cmp) return desc?-cmp:cmp;
              }
              return 0;
            });
            contexts=contexts.slice(skip,skip+max);
            if (kind === "insert") {
              locks.push("insert "+tab);
              const defaults = Object.fromEntries(Object.keys(getTableColumns(table)).map((k) => [k, null]));
              contexts = [];
              for (const values of batchRows ?? [changes]) {
                const r: Row = { ...defaults, id: randomUUID(), createdAt: "2026-11-30T00:00:00Z", ...values };
                if (table === erpQuoteFiles) {
                  if (!all[name(erpQuoteRevisions)].some(v => v.id === r.revisionId && v.frozenAt)) {
                    throw Error("고정 판에만 원본 파일을 보관할 수 있습니다.");
                  }
                  r.sha256Sum = createHash("sha256").update(r.pdf).digest();
                }
                if(table===visitChecks){r.version??=1;r.frozen??=false;}
                if(table===visitDriveCopies){r.attempts??=0;r.due??="2026-11-30T00:00:00Z";}
                if(table===erpTasks && ignoreConflicts && r.eventKey && stored.some(s=>s.eventKey===r.eventKey))continue;
                if(table===erpVisits){r.state??="scheduled";r.version??=1;r.assignmentReview??=false;r.manualOverride??=false;if(ignoreConflicts&&r.occurrenceKey&&stored.some(s=>s.contractId===r.contractId&&s.occurrenceKey===r.occurrenceKey))continue;}
                if(table===erpSiteAssets){
                  if(ignoreConflicts && stored.some(s=>s.creationKey===r.creationKey))continue;
                  r.version??=1;
                }
                if(table===erpVisitReminders && ignoreConflicts && stored.some(s=>s.staffId===r.staffId&&s.visitOn===r.visitOn))continue;
                if (table === signDeliveries) r.attempts ??= 0;
                if (table === erpOpportunities || table === erpTasks) r.version ??= 1;
                if (table === erpOpportunities) {
                  r.stage ??= "inquiry";
                  if (ignoreConflicts && r.sourceId && stored.some(s=>s.source===r.source && s.sourceId===r.sourceId)) continue;
                }
                if (table === erpBills)
                  Object.assign(r, { status: "draft", paymentVersion:1, contentVersion: 1, billNo: "ERP-" + (stored.length + 1) });
                if (table === erpBankTransactions) r.version = 1;
                if (table === paypleChecks || table === erpApprovals) r.requestedAt ??= "2026-11-30T00:00:00Z";
                if (table === erpBillIssueAttempts && stored.some((s) => s.reference === r.reference)) continue;
                stored.push(r);
                contexts.push({ [tab]: r });
              }
            }
            if (kind === "delete") all[tab] = stored.filter(row => !contexts.some(ctx => ctx[tab] === row));
            for (const ctx of contexts) {
              const r = ctx[tab];
              if (kind !== "select") {
                if(kind==="update" && table===erpVisits && changes.state){
                  if(changes.state==="done" && r.state!=="done")r.surveyEligible=true;
                  if(["cancelled","missed"].includes(changes.state)) for(const link of all[name(requestVisits)].filter(x=>x.visitId===r.id&&!x.releasedAt)){
                    link.releasedAt=new Date().toISOString();
                    const req=all[name(serviceRequests)].find(x=>x.id===link.requestId);
                    if(req?.state==="scheduled"){req.state="received";req.version++;}
                  }
                }
                if(kind==="update" && table===erpApprovals && ["closed","rejected"].includes(changes.state)){
                  for(const s of all[name(visitSurveys)].filter(x=>x.approvalId===r.id&&x.state==="reserved"))s.state="released";
                }
                if (kind === "update" && table === erpBills) {
                  const next = { ...r, ...changes };
                  const lines = next.lineItems ?? [{ name: next.itemName, supplyAmount: next.supplyAmount }];
                  const partyChanged = ["clientId","siteId","supplyMonth","taxType"].some(k => r[k] !== next[k]) || (r.writtenOn !== next.writtenOn && (!next.writtenOn || next.writtenOn.slice(0,7) !== r.supplyMonth?.slice(0,7)));
                  if (all[name(visitExtras)].some(e => e.billId === r.id &&
                    (partyChanged || !isDeepStrictEqual(lines[e.lineNo - 1], e.billedLine)))) {
                    throw Object.assign(Error("배부된 청구 줄 변경"), { code: "23514", constraint: "erp_extra_bill_fixed" });
                  }
                }
                for (const [k, v] of Object.entries(changes)) {
                  if (v instanceof SQL) {
                    const sql = dialect.sqlToQuery(v).sql;
                    if (/^(content_version|payment_version|version)\s*\+\s*1$/.test(sql)) r[k]++;
                    else if (/^(now|clock_timestamp)\(\)$/.test(sql)) r[k] = "2026-11-30T00:00:00Z";
                    else throw Error("지원하지 않는 테스트 갱신 " + sql);
                  } else if (v !== undefined) r[k] = structuredClone(v);
                }
                if (table === erpBills) {
                  const { tax, total } = r.lineItems ? lineAmounts(r.lineItems,r.taxType) : billAmounts(r.supplyAmount, r.taxType);
                  Object.assign(r, { taxAmount: tax, totalAmount: total });
                }
              }
            }
            const output = contexts.map((ctx) => {
              if (!returns) return ctx[tab];
              return Object.fromEntries(
                Object.entries(returns).map(([k, c]) => {
                  if (tables.includes(c)) return [k, ctx[name(c)]];
                  if (c instanceof SQL && table===erpOpportunities && k==="nextTask") {
                    const next=all[name(erpTasks)].filter(task=>task.entity==="opportunity" && task.entityId===ctx[tab].id && !task.archivedAt && !task.completedAt).sort((a,b)=>a.dueOn.localeCompare(b.dueOn) || a.id.localeCompare(b.id))[0];
                    return [k,next ? {body:next.body,dueOn:next.dueOn}:null];
                  }
                  if (c instanceof SQL && table===erpTasks && k==="targetName") return [k,ctx[name(erpOpportunities)]?.title ?? ctx[name(erpClients)]?.name ?? ctx[name(erpSites)]?.name];
                  if (c instanceof SQL) throw Error("지원하지 않는 테스트 조회");
                  const t = name(c.table);
                  return [k, ctx[t]?.[names.get(t + "." + c.name)!] ?? null];
                }),
              );
            });
            return resolve(structuredClone(output));
          } catch (e) {
            return reject(e);
          }
        },
      };
      return query;
    }
    return {
      select: (f?: Row) => operation("select", undefined, f),
      insert: (t: Table) => operation("insert", t),
      update: (t: Table) => operation("update", t),
      delete: (t: Table) => operation("delete", t),
      execute: async (query: SQL) => {
        const statement = dialect.sqlToQuery(query);
        if(statement.sql.includes("nextval('public.erp_quote_number_seq')")) return {rows:[{serial:String(++quoteSequence)}]};
        if (statement.sql.startsWith("SELECT public.erp_finish_field_photo_purge(")) {
          const photo=data()[name(fieldPhotos)].find(r=>r.id===statement.params[0] && r.state==="purging");
          if(photo)Object.assign(photo,{state:"purged",caption:"",purgedAt:new Date().toISOString()});
          return {rows:[]};
        }
        if (!execute) return { rows: [] };
        return { rows: execute(statement.sql, statement.params, data()) };
      },
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        const savepoint = structuredClone(data());
        const result = await fn(client(() => savepoint));
        Object.assign(data(), savepoint);
        return result;
      },
    };
  }
  const db = {
    ...client(() => rows),
    transaction<T>(fn: (tx: unknown) => Promise<T>) {
      const result = tail.then(async () => {
        const copy = structuredClone(rows),
          value = await fn(client(() => copy));
        if (rejectCommit?.(copy)) {
          rejectCommit = undefined;
          throw Error("모의 커밋 실패");
        }
        rows = copy;
        return value;
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  };
  return {
    db: db as unknown as BillingDb,
    locks, lockModes,
    rows: (t: Table) => rows[name(t)],
    failCommitWhen: (f: (s: Tables) => boolean) => {
      rejectCommit = f;
    },
  };
}
