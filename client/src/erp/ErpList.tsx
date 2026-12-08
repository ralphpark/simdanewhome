import { useState, type ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import { useSearch } from "wouter";
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, Columns3, List, ListFilter, Map as MapIcon, Plus, Search, X } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { channelPurposes, clientCategories, clientStatuses, paymentProviders, selectionValues } from "@shared/erp-options";
import type { ClientDetail, ErpChannel, ErpClient, StaffOption } from "@shared/erp-schema";
import { AppIcon } from "./AppIcon";
import { useErpQuery, useWorkspaceRequest } from "./api";
import { Breadcrumbs, Busy, Failure } from "./components";
import { ErpLink, go } from "./navigation";
import { formatValue, labels, recordInitial } from "./fields";
import { useChannelCosts } from "./Costs";

type ListKind = "clients" | "channels";
type Row = ErpClient | ErpChannel;
type FacetKind = ListKind | "staff";
const listPaths = { clients: "/erp/clients", channels: "/erp/channels", staff: "/erp/settings/staff" };
const listLabels = { ...labels, staff: "직원" };
const units = { clients: "곳", channels: "개", staff: "명" };
type Choice = { key: string; label: string; values: readonly string[] };
const filters: Record<FacetKind, Choice[]> = {
  staff: [{ key: "role", label: "권한", values: ["대표", "직원"] }, { key: "active", label: "계정 상태", values: ["활성", "비활성"] }],
  clients: [{ key: "status", label: "상태", values: clientStatuses }, { key: "category", label: "구분", values: clientCategories }],
  channels: [{ key: "pg", label: "결제사", values: paymentProviders }, { key: "purpose", label: "용도", values: channelPurposes }],
};
const sortOptions = { name: "이름순", name_desc: "이름 역순", updated: "최근 수정순" };
const searchHints = { clients: "이름·상호·사업자번호·입금자명", channels: "사이트·결제사·정산 은행", staff: "이름·아이디" };
const PAGE_SIZE = 10;
export const withSearch = (path: string, search: string) => search ? path + "?" + search : path;

export function withListPage(search: string, recordIndex: number) {
  if (recordIndex < 0) return search;
  const params = new URLSearchParams(search);
  const page = Math.floor(recordIndex / PAGE_SIZE) + 1;
  if (page === 1) params.delete("page");
  else params.set("page", String(page));
  return params.toString();
}

export function listSearch(kind: ListKind, search: string) {
  const source = new URLSearchParams(search);
  const params = new URLSearchParams();
  for (const key of ["q", "archived", "sort", ...filters[kind].map(filter => filter.key)]) {
    const value = source.get(key);
    if (value) params.set(key, value);
  }
  return params.toString();
}

function changeSearch(kind: FacetKind, search: string, key: string, value: string) {
  const params = new URLSearchParams(search);
  if (value) params.set(key, value); else params.delete(key);
  if (key !== "page") params.delete("page");
  go(withSearch(listPaths[kind], params.toString()), true);
}

function SearchMenu({ label, icon, children, className = "" }: { label: string; icon?: ReactNode; children: ReactNode; className?: string }) {
  return <DropdownMenu><DropdownMenuTrigger asChild>
    <button type="button" className={"erp-list-menu-trigger " + className}>{icon}{label}</button>
  </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="erp-menu erp-filter-menu">{children}</DropdownMenuContent>
  </DropdownMenu>;
}

export function FacetSearch({ kind, search }: { kind: FacetKind; search: string }) {
  const params = new URLSearchParams(search);
  const [term, setTerm] = useState("");
  const change = (key: string, value: string) => changeSearch(kind, search, key, value);
  const choices = filters[kind];
  const sorts = kind === "staff" ? { ...sortOptions, updated: "최근 로그인순" } : sortOptions;
  const sort = params.get("sort") as keyof typeof sorts;
  const facets = [
    { key: "q", label: "검색", value: params.get("q") },
    ...choices.map(item => ({ ...item, value: params.get(item.key) })),
    { key: "archived", label: "필터", value: params.get("archived") === "true" ? "보관함" : null },
    { key: "group", label: "묶기", value: choices.find(option => option.key === params.get("group"))?.label },
  ].filter(facet => facet.value);

  function option(key: string, value: string, label: string) {
    const current = params.get(key) || (key === "sort" ? "name" : "");
    return <DropdownMenuItem key={value} onSelect={() => change(key, value)}>
      <span className="erp-choice-check">{current === value && <Check size={15} />}</span>{label}
    </DropdownMenuItem>;
  }
  const groupChoices = <>{choices.map(item => option("group", item.key, item.label + "별 묶기"))}{option("group", "", "묶기 해제")}</>;
  const sortChoices = Object.entries(sorts).map(([key, label]) => option("sort", key, label));
  const chips = facets.map(facet => <span className="erp-filter-chip" key={facet.key}><b>{facet.label}</b>{facet.value}
    <button type="button" aria-label={facet.label + " " + facet.value + " 조건 지우기"} onClick={() => change(facet.key, "")}><X size={12} /></button>
  </span>);
  const filterChoices = <>{choices.map(item => <div key={item.key}><DropdownMenuLabel>{item.label}</DropdownMenuLabel>
    {item.values.map(value => option(item.key, value, value))}</div>)}
    {kind !== "staff" && <><DropdownMenuLabel>보관 상태</DropdownMenuLabel>{option("archived", "", "현재 항목")}{option("archived", "true", "보관함")}</>}
  </>;

  return <div className="erp-list-search">
    <form role="search" className="erp-list-searchbox" onSubmit={event => {
      event.preventDefault();
      if (term.trim()) { change("q", term.trim()); setTerm(""); }
    }}>
      <Search size={17} aria-hidden="true" />
      {facets.length > 0 && <div className="erp-inline-chips" aria-label="적용한 검색 조건">{chips}</div>}
      <input type="search" aria-label={listLabels[kind] + " 검색"} placeholder={searchHints[kind]}
        value={term} maxLength={100} onChange={event => setTerm(event.target.value)} enterKeyHint="search" />
      {term.trim() && <button type="submit" className="erp-search-submit">검색</button>}
      <SearchMenu label="필터" icon={<ListFilter size={15} />} className="erp-desktop-filter">{filterChoices}
        <DropdownMenuSeparator /><DropdownMenuLabel>묶기</DropdownMenuLabel>{groupChoices}
        <DropdownMenuSeparator /><DropdownMenuLabel>정렬</DropdownMenuLabel>{sortChoices}
      </SearchMenu>
    </form>
    <div className="erp-list-phone-filters">
      {chips}
      <SearchMenu label="필터">{filterChoices}</SearchMenu>
      <SearchMenu label="묶기">{groupChoices}</SearchMenu>
      <SearchMenu label={sorts[sort] || sorts.name}>{sortChoices}</SearchMenu>
    </div>
  </div>;
}

export function groupedRows<T>(rows: T[], group: string | null): [string, T[]][] {
  if (!group) return [["", rows]];
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const value = row[(group === "category" ? "categories" : group) as keyof T];
    const names = Array.isArray(value) ? value : [value];
    for (const name of names.length ? names : [null]) {
      const key = name == null || name === "" ? "미입력" : String(name);
      if (!result.has(key)) result.set(key, []);
      result.get(key)!.push(row);
    }
  }
  return Array.from(result).sort(([a], [b]) => a.localeCompare(b, "ko"));
}

export type ListColumn = { label: string; text: string; badge?: boolean | string[]; numeric?: boolean; href?: string; hint?: string };
function columns(record: Row, owner: string, visitCycle: string, monthCost: string | null): ListColumn[] {
  return "name" in record ? [
    { label: "거래처명", text: record.name }, { label: "구분", text: formatValue("categories", record.categories) },
    { label: "방문 주기", text: visitCycle }, { label: "상태", text: record.status, badge: true },
    { label: "월 관리비", text: formatValue("monthlyFee", record.monthlyFee), numeric: true }, { label: "우리 담당", text: owner },
    { label: "고객 담당자", text: record.contactPerson || "미입력" },
  ] : [
    { label: "사이트", text: record.site }, { label: "용도", text: record.purpose || "미입력" },
    { label: "결제사", text: formatValue("pg", record.pg), badge: selectionValues(record.pg) }, { label: "정산 은행", text: record.settlementBank || "미입력" },
    { label: "정산 주기", text: record.settlementCycle || "미입력" }, { label: "우리 담당", text: owner },
    ...(monthCost == null ? [] : [{ label: "월 비용", text: monthCost, numeric: true, href: "/erp/costs?channel=" + record.id,
      hint: "여러 사이트가 함께 쓰는 비용은 균등 배분, 공통 비용 제외" }]),
  ];
}

function PageNav({ page, total, change }: { page: number; total: number; change: (page: number) => void }) {
  const first = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  return <nav className="erp-list-pager" aria-label="목록 쪽 이동">
    <span>{first}–{Math.min(page * PAGE_SIZE, total)} / {total}</span>
    <button type="button" aria-label="이전 쪽" disabled={page <= 1} onClick={() => change(page - 1)}><ChevronLeft size={14} /></button>
    <button type="button" aria-label="다음 쪽" disabled={page * PAGE_SIZE >= total} onClick={() => change(page + 1)}><ChevronRight size={14} /></button>
  </nav>;
}

function ViewSwitcher() {
  return <div role="group" aria-label="보기 방식" className="erp-list-views">
    <button type="button" aria-label="목록" aria-pressed="true"><List size={16} /></button>
    <button type="button" aria-label="칸반 (준비 중)" title="칸반 · 준비 중" disabled><Columns3 size={16} /></button>
    <button type="button" aria-label="지도 (준비 중)" title="지도 · 준비 중" disabled><MapIcon size={16} /></button>
  </div>;
}

export function ErpList({ kind, owner = false }: { kind: ListKind; owner?: boolean }) {
  const search = useSearch();
  const path = listPaths[kind];
  const params = new URLSearchParams(search);
  const query = useErpQuery<Row[]>(withSearch(kind, listSearch(kind, search)));
  const rows = query.data ?? [];
  const staff = useErpQuery<StaffOption[]>("staff/options", rows.some(row => row.ownerStaffId));
  const group = filters[kind].find(option => option.key === params.get("group"))?.key ?? null;
  const ordered = group ? Array.from(new Set(groupedRows(rows, group).flatMap(([, records]) => records))) : rows;
  const page = Math.min(Math.max(1, Math.floor(Number(params.get("page"))) || 1), Math.max(1, Math.ceil(rows.length / PAGE_SIZE)));
  const visible = ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const request = useWorkspaceRequest();
  const monthCost = useChannelCosts(kind === "channels" && owner);
  const visibleClients = kind === "clients" ? visible : [];
  const details = useQueries({ queries: visibleClients.map(row => {
    const path = "clients/" + row.id;
    return { queryKey: [path], queryFn: ({ signal }: { signal: AbortSignal }) => request<ClientDetail>(path, "GET", undefined, signal) };
  }) });
  const cycles = new Map(visibleClients.map((row, index): [string, string] => {
    const detail = details[index];
    if (!detail.data) return [row.id, detail.isError ? "확인 불가" : "확인 중…"];
    const values = detail.data.sites.filter(site => !site.archivedAt).map(site => site.visitCycle).filter(Boolean);
    return [row.id, Array.from(new Set(values)).join(" · ") || "미입력"];
  }));
  const createLink = withSearch(path + "/new", search);
  const pager = query.isSuccess && <PageNav page={page} total={rows.length} change={next => changeSearch(kind, search, "page", next === 1 ? "" : String(next))} />;
  function rowColumns(row: Row) {
    const assigned = row.ownerStaffId ? staff.data?.find(person => person.id === row.ownerStaffId)?.name : undefined;
    return columns(row, row.ownerStaffId ? assigned || (staff.isPending ? "확인 중…" : "이름 확인 불가") : "지정 안 됨", cycles.get(row.id) ?? "확인 중…", monthCost(row.id));
  }

  return <section className="erp-list-page">
    <header className="erp-list-heading">
      <div><Breadcrumbs links={[{ text: labels[kind] }]} /><h1>{labels[kind]}</h1></div>
      <ErpLink className="erp-list-create" href={createLink}><Plus size={16} />새로 만들기</ErpLink>
    </header>
    <header className="erp-list-phone-heading" data-erp-mobile-header>
      <ErpLink href="/erp" aria-label="앱 런처로"><ChevronLeft size={22} /></ErpLink><AppIcon app={kind} size={28} />
      <h1>{labels[kind]}</h1>{query.isSuccess && <span>{rows.length}{units[kind]}</span>}
      {kind === "channels" && owner && <ErpLink className="erp-list-phone-link" href="/erp/costs">구독·고정비</ErpLink>}
    </header>
    <div className="erp-list-toolbar"><FacetSearch kind={kind} search={search} />
      <div className="erp-list-desktop-tools">{pager}<ViewSwitcher /></div>
    </div>
    {query.isPending ? <Busy /> : query.isError ? <Failure error={query.error} retry={query.refetch} /> :
      <ListRows key={search} kind={kind} rows={visible} group={group} search={search} getColumns={rowColumns} />}
    {rows.length > PAGE_SIZE && <div className="erp-phone-page-nav">{pager}</div>}
    <ErpLink className="erp-list-fab" href={createLink}><Plus size={18} />새 {kind === "channels" ? "채널" : labels[kind]}</ErpLink>
  </section>;
}

const emptyTexts = new Set(["미입력", "지정 안 됨", "이름 확인 불가", "확인 불가", "확인 중…", "—"]);
function CellValue({ column }: { column: ListColumn }) {
  if (emptyTexts.has(column.text)) return <span className="erp-list-muted">{column.text === "—" ? "미입력" : column.text}</span>;
  if (Array.isArray(column.badge)) return <span className="erp-row-badges">{column.badge.map(value =>
    <span key={value} className="erp-row-badge" data-value={value}>{value}</span>)}</span>;
  if (column.badge) return <span className="erp-row-badge" data-value={column.text}>{column.text}</span>;
  if (column.href) return <ErpLink href={column.href}>{column.text}</ErpLink>;
  return <>{column.text}</>;
}

function Initial({ name, kind }: { name: string; kind: FacetKind }) {
  return <span className="erp-row-initial" data-kind={kind} aria-hidden="true">{recordInitial(name)}</span>;
}

export function ListRows<T extends { id: string }>({ kind, rows, group, search, getColumns }: {
  kind: FacetKind; rows: T[]; group: string | null; search: string; getColumns: (row: T) => ListColumn[];
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const path = listPaths[kind];
  const linkTo = (id: string) => withSearch(path + "/" + id, search);
  if (!rows.length) return <div className="erp-empty erp-list-empty"><ListFilter size={28} /><h2>표시할 {listLabels[kind]} 항목이 없습니다</h2>
    {search ? <ErpLink href={path}>검색 조건 모두 지우기</ErpLink> : <ErpLink href={linkTo("new")}>첫 항목 만들기</ErpLink>}</div>;

  const groups = groupedRows(rows, group);
  const heading = getColumns(rows[0]);
  const sort = new URLSearchParams(search).get("sort") || "name";
  const all = rows.every(row => selected.has(row.id));
  const some = rows.some(row => selected.has(row.id));
  const sortOrder = sort === "name" ? "ascending" : sort === "name_desc" ? "descending" : "none";
  function toggle(id: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  return <>
    <div className="erp-list-tablewrap"><table className="erp-list-table" aria-label={listLabels[kind] + " 목록"}>
      <thead><tr><th scope="col" className="erp-row-check"><input type="checkbox" aria-label="이 쪽 모두 선택" checked={all}
        ref={input => { if (input) input.indeterminate = !all && some; }} onChange={() => setSelected(all ? new Set() : new Set(rows.map(row => row.id)))} /></th>
        {heading.map((col, i) => <th key={col.label} scope="col" className={col.numeric ? "erp-numeric" : undefined} aria-sort={i === 0 ? sortOrder : undefined} title={col.hint}>
          {i === 0 ? <button type="button" className="erp-list-sort" onClick={() => changeSearch(kind, search, "sort", sort === "name" ? "name_desc" : "name")}>
            {col.label}{sort === "name" && <ArrowUp size={12} />}{sort === "name_desc" && <ArrowDown size={12} />}</button> : <>{col.label}{col.hint && <span className="sr-only">, {col.hint}</span>}</>}
        </th>)}</tr></thead>
      {groups.map(([groupName, records]) => <tbody key={groupName}>
        {groupName && <tr><th scope="rowgroup" colSpan={heading.length + 1} className="erp-row-group">{groupName} <span>· {records.length}{units[kind]}</span></th></tr>}
        {records.map(row => {
          const cols = getColumns(row);
          return <tr key={row.id} className="erp-record-row" data-selected={selected.has(row.id) || undefined}
            onClick={event => { if (!(event.target as Element).closest("a,input,button,label")) go(linkTo(row.id)); }}>
            <td className="erp-row-check"><input type="checkbox" aria-label={cols[0].text + " 선택"} checked={selected.has(row.id)} onChange={() => toggle(row.id)} /></td>
            {cols.map((col, i) => <td key={col.label} className={col.numeric ? "erp-numeric" : undefined}>{i === 0 ?
              <ErpLink className="erp-row-link" href={linkTo(row.id)}><Initial kind={kind} name={col.text} />{col.text}</ErpLink> : <CellValue column={col} />}</td>)}
          </tr>;
        })}
      </tbody>)}
    </table></div>
    <div className="erp-list-cards">{groups.map(([groupName, records]) => <section key={groupName}>
      {groupName && <h2 className="erp-row-group">{groupName} <span>· {records.length}{units[kind]}</span></h2>}
      {records.map(row => {
        const [title, ...cols] = getColumns(row);
        const badge = cols.find(col => col.badge);
        const summary = cols.filter(col => !col.badge).slice(0, 2);
        return <ErpLink className="erp-list-card" key={row.id} href={linkTo(row.id)}>
          <Initial kind={kind} name={title.text} /><span className="erp-list-card-text"><strong>{title.text}</strong>
            <span>{summary.map((col, i) => <span key={col.label}>{i > 0 && " · "}{col.label === "방문 주기" && "방문 "}<CellValue column={col} /></span>)}</span>
          </span>{badge && <CellValue column={badge} />}
        </ErpLink>;
      })}
    </section>)}</div>
  </>;
}
