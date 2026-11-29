import { useState, type ReactNode } from "react";
import { useSearch } from "wouter";
import { ArrowUpDown, ChevronRight, Filter, Layers, ListFilter, Plus, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { channelPurposes, clientCategories, clientStatuses, paymentProviders } from "@shared/erp-options";
import type { ErpChannel, ErpClient } from "@shared/erp-schema";
import { useErpQuery } from "./api";
import { Breadcrumbs, Busy, Failure } from "./components";
import { ErpLink, go } from "./navigation";
import { formatValue, labels } from "./fields";

type ListKind = "clients" | "channels";
type Row = ErpClient | ErpChannel;
type FacetKind = ListKind | "staff";
const listPaths = { clients: "/erp/clients", channels: "/erp/channels", staff: "/erp/settings/staff" };
const listLabels = { ...labels, staff: "직원" };
type Choice = { key: string; label: string; values: readonly string[] };
const filters: Record<FacetKind, Choice[]> = {
  staff: [{ key: "role", label: "권한", values: ["대표", "직원"] }, { key: "active", label: "계정 상태", values: ["활성", "비활성"] }],
  clients: [{ key: "status", label: "상태", values: clientStatuses }, { key: "category", label: "구분", values: clientCategories }],
  channels: [{ key: "pg", label: "결제사", values: paymentProviders }, { key: "purpose", label: "용도", values: channelPurposes }],
};
const sortOptions = { name: "이름순", name_desc: "이름 역순", updated: "최근 수정순" };
export const withSearch = (path: string, search: string) => search ? path + "?" + search : path;

export function listSearch(kind: ListKind, search: string) {
  const source = new URLSearchParams(search);
  const params = new URLSearchParams();
  for (const key of ["q", "archived", "sort", ...filters[kind].map(filter => filter.key)]) {
    if (source.get(key)) params.set(key, source.get(key)!);
  }
  return params.toString();
}

export function FacetSearch({ kind, search }: { kind: FacetKind; search: string }) {
  const params = new URLSearchParams(search);
  const [term, setTerm] = useState("");
  function change(key: string, value: string) {
    if (value) params.set(key, value); else params.delete(key);
    go(withSearch(listPaths[kind], params.toString()), true);
  }
  const choices = filters[kind];
  const sorts = kind === "staff" ? { ...sortOptions, updated: "최근 로그인순" } : sortOptions;
  const groupLabel = choices.find(option => option.key === params.get("group"))?.label;
  const facets = [
    { key: "q", label: "검색", value: params.get("q") },
    ...choices.map(item => ({ key: item.key, label: item.label, value: params.get(item.key) })),
    { key: "archived", label: "필터", value: params.get("archived") === "true" ? "보관함" : null },
    { key: "group", label: "묶기", value: groupLabel },
  ].filter(facet => facet.value);
  function menu(label: string, icon: ReactNode, body: ReactNode) {
    return <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" variant="outline">{icon}{label}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="erp-menu">{body}</DropdownMenuContent></DropdownMenu>;
  }
  return <div className="erp-searchbar"><div className="erp-search-controls"><form className="erp-search" role="search" onSubmit={event => {
    event.preventDefault(); if (term.trim()) { change("q", term.trim()); setTerm(""); }
  }}>
    <Search size={18} /><Input type="search" aria-label={listLabels[kind] + " 검색"} placeholder={kind === "clients" ? "이름·상호·사업자번호 검색" : kind === "staff" ? "이름·아이디 검색" : "채널 검색"}
      value={term} maxLength={100} onChange={event => setTerm(event.target.value)} /><button type="submit">검색</button>
  </form><div className="erp-facet-menus">
    {menu("필터", <Filter />, <>{choices.map(item => <div key={item.key}><DropdownMenuLabel>{item.label}</DropdownMenuLabel>
      {item.values.map(value => <DropdownMenuItem key={value} onSelect={() => change(item.key, value)}>{value}</DropdownMenuItem>)}</div>)}
      {kind !== "staff" && <><DropdownMenuLabel>보관 상태</DropdownMenuLabel><DropdownMenuItem onSelect={() => change("archived", "true")}>보관함</DropdownMenuItem></>}
    </>)}
    {menu("묶기", <Layers />, <>{choices.map(option => <DropdownMenuItem key={option.key} onSelect={() => change("group", option.key)}>{option.label}별 묶기</DropdownMenuItem>)}
      <DropdownMenuItem onSelect={() => change("group", "")}>묶기 해제</DropdownMenuItem></>)}
    {menu(sorts[params.get("sort") as keyof typeof sorts] || "이름순", <ArrowUpDown />, Object.entries(sorts).map(([key, label]) =>
      <DropdownMenuItem key={key} onSelect={() => change("sort", key)}>{label}</DropdownMenuItem>))}
  </div></div>{facets.length > 0 && <div className="erp-facets" aria-label="적용한 검색 조건">{facets.map(facet =>
    <button type="button" key={facet.key} aria-label={facet.label + " " + facet.value + " 해제"} onClick={() => change(facet.key, "")}>
      <small>{facet.label}</small>{facet.value}<X size={14} /></button>)}</div>}</div>;
}
export function groupedRows<T>(rows: T[], group: string | null): [string, T[]][] {
  if (!group) return [["", rows]];
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const value = row[(group === "category" ? "categories" : group) as keyof T];
    const names = Array.isArray(value) && value.length ? value : [value || "미지정"];
    for (const name of names) {
      const key = String(name) || "미지정";
      if (!result.has(key)) result.set(key, []);
      result.get(key)!.push(row);
    }
  }
  return Array.from(result).sort(([a], [b]) => a.localeCompare(b, "ko"));
}
export type ListColumn = { label: string; text: string; badge?: boolean };
function columns(record: Row): ListColumn[] {
  return "name" in record ? [
    { label: "거래처명", text: record.name }, { label: "상태", text: record.status, badge: true },
    { label: "구분", text: formatValue("categories", record.categories) }, { label: "고객 담당자", text: record.contactPerson ?? "—" },
    { label: "월 관리비", text: formatValue("monthlyFee", record.monthlyFee) },
  ] : [
    { label: "사이트", text: record.site }, { label: "결제사", text: record.pg ?? "—", badge: true },
    { label: "용도", text: record.purpose ?? "—" }, { label: "정산 은행", text: record.settlementBank ?? "—" },
    { label: "정산 주기", text: record.settlementCycle ?? "—" },
  ];
}
export function ErpList({ kind }: { kind: ListKind }) {
  const search = useSearch();
  const path = "/erp/" + kind;
  const params = new URLSearchParams(search);
  const rows = useErpQuery<Row[]>(withSearch(kind, listSearch(kind, search)));
  const group = filters[kind].find(option => option.key === params.get("group"))?.key;
  const linkTo = (id: string) => withSearch(path + "/" + id, search);
  return <><Breadcrumbs links={[{ text: labels[kind] }]} /><header className="erp-page-heading"><div><h1>{labels[kind]}</h1>
    {rows.isSuccess && <p>{params.get("archived") === "true" ? "보관된 항목" : "조회된 항목"} {rows.data.length.toLocaleString()}개</p>}</div>
    <Button asChild><ErpLink href={linkTo("new")}><Plus />새로 만들기</ErpLink></Button></header>
    <div className="panel erp-list"><FacetSearch kind={kind} search={search} />
      {rows.isPending ? <Busy /> : rows.isError ? <Failure error={rows.error} retry={rows.refetch} /> : <ListRows kind={kind} rows={rows.data} group={group ?? null} search={search} getColumns={columns} />}
    </div></>;
}
export function ListRows<T extends { id: string }>({ kind, rows, group, search, getColumns }: {
  kind: FacetKind; rows: T[]; group: string | null; search: string; getColumns: (row: T) => ListColumn[];
}) {
  const path = listPaths[kind];
  const linkTo = (id: string) => withSearch(path + "/" + id, search);
  return (!rows.length ?
        <div className="erp-empty"><ListFilter size={28} /><h2>표시할 {listLabels[kind]} 항목이 없습니다</h2>
          {search ? <ErpLink href={path}>검색 조건 모두 지우기</ErpLink> : <ErpLink href={linkTo("new")}>첫 항목 만들기</ErpLink>}</div>
        : groupedRows(rows, group).map(([title, records]) => <section key={title}>
          {title && <h2 className="erp-group-title">{title}<small>{records.length}</small></h2>}
          <table className="erp-desktop-table"><thead><tr>{getColumns(records[0]).map(col => <th key={col.label}>{col.label}</th>)}</tr></thead><tbody>
            {records.map(row => <tr key={row.id} onClick={e => { if (!(e.target as Element).closest("a")) go(linkTo(row.id)); }}>
              {getColumns(row).map((col, i) => <td key={col.label}>{i === 0 ? <ErpLink href={linkTo(row.id)}>{col.text}</ErpLink>
                : col.badge ? <span className="erp-tag" data-state={col.text}>{col.text}</span> : col.text}</td>)}</tr>)}</tbody></table>
          <div className="erp-mobile-cards">{records.map(row => {
            const [title, badge, ...rest] = getColumns(row);
            return <ErpLink key={row.id} href={linkTo(row.id)}><div><strong>{title.text}</strong><ChevronRight size={16} /></div>
              <span className="erp-tag" data-state={badge.text}>{badge.text}</span>
              <dl>{rest.map(col => <div key={col.label}><dt>{col.label}</dt><dd>{col.text}</dd></div>)}</dl></ErpLink>;
          })}</div></section>));
}
