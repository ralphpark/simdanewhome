import { useRef, useState } from "react";
import { useSearch } from "wouter";
import { Check, ChevronRight, ListFilter, Plus, Search, X } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  costCategories, costCategoryLabels, costCycleLabels, costCycles,
  type ChannelCosts, type CostChannel, type CostCurrency, type CostList, type CostMoney, type CostRow, type UpcomingCost,
} from "@shared/erp-costs";
import { ErpError, errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { Breadcrumbs, Busy, Failure } from "./components";
import { ErpForm, ReadGroup } from "./ErpForm";
import { clockLabel, dateLabel, type FieldGroup, type Values } from "./fields";
import { ErpLink, go, useDirty } from "./navigation";

const home = "/erp/costs";
const krw = (n: number) => "₩" + Math.round(n).toLocaleString("ko-KR");
const usd = (n: number) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountText = (amount: string, currency: CostCurrency) => currency === "KRW" ? krw(Number(amount)) : usd(Number(amount));
const sameYear = (a: string, b: string) => a.slice(0, 4) === b.slice(0, 4);
function dayText(day: string, today: string) {
  const [y, m, d] = day.split("-").map(Number);
  return (sameYear(day, today) ? "" : y + "년 ") + m + "월 " + d + "일";
}
const label = (labels: Record<string, string>, key: string | null) => key && Object.hasOwn(labels, key) ? labels[key] : null;
const dLabel = (days: number) => days === 0 ? "오늘" : "D-" + days;
export const costsPreparing = (error: unknown) => error instanceof ErpError && error.fields.costs === "pending";

// 같은 내용을 다시 보내면 같은 요청 키를 쓴다(재시도는 한 번만 반영). 내용이 바뀌면 새 키를 만든다.
function useRequestKey() {
  const last = useRef({ finger: "", key: "" });
  return {
    key(data: unknown) {
      const finger = JSON.stringify(data);
      if (last.current.finger !== finger) last.current = { finger, key: crypto.randomUUID() };
      return last.current.key;
    },
    done() { last.current = { finger: "", key: "" }; },
  };
}

function SiteChips({ ids, channels }: { ids: string[]; channels: CostChannel[] }) {
  if (!ids.length) return <span className="cost-chip" data-common>공통</span>;
  const names = ids.map(id => channels.find(c => c.id === id)?.site ?? "확인 불가");
  return <span className="cost-chips" title={names.join(", ")}>{names.slice(0, 2).map((name, i) => <span key={i} className="cost-chip">{name}</span>)}
    {names.length > 2 && <span className="cost-chip-more">외 {names.length - 2}</span>}</span>;
}
function Monthly({ row, rateSet }: { row: CostRow; rateSet: boolean }) {
  const text = row.monthlyKrw == null ? usd(row.monthlyUsd ?? 0) : (row.currency === "USD" ? "약 " : "") + krw(row.monthlyKrw);
  return <span className={row.cycle === "yearly" ? "erp-list-muted" : undefined} title={row.currency === "USD" && !rateSet ? "환율 미설정" : undefined}>{text}</span>;
}
function NextPayment({ row, today }: { row: CostRow; today: string }) {
  if (row.archivedAt) return <span className="erp-list-muted">보관됨</span>;
  return <span className="cost-next"><span>{dayText(row.nextOn, today)}</span>
    {row.daysLeft <= 30 && <span className="erp-row-badge cost-dday">{dLabel(row.daysLeft)}</span>}
    {!row.autoRenew && <span className="cost-warn">자동 갱신 꺼짐</span>}</span>;
}

function MoneyCard({ title, money, count, rateSet }: { title: string; money: CostMoney; count?: number; rateSet: boolean }) {
  return <div className="cost-card"><h2>{title}{count != null && <span> · {count}건</span>}</h2>
    <strong>{krw(money.krw)}</strong>
    {money.usd > 0 && <><span className="cost-usd">+ {usd(money.usd)}</span><small className="cost-warn">$ 합계 별도 · 환율 미설정</small></>}
    {money.usd === 0 && !rateSet && <small>달러 항목이 생기면 환율을 정해 주세요</small>}
  </div>;
}

function RateEditor({ rate }: { rate: CostList["rate"] }) {
  const send = useWorkspaceRequest(), refresh = useRefresh();
  const [value, setValue] = useState(rate.usdKrw ?? ""), [busy, setBusy] = useState(false), [notice, setNotice] = useState(""), [error, setError] = useState("");
  useDirty(value !== (rate.usdKrw ?? ""), false);
  return <form className="cost-rate" noValidate onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    const usdKrw = value.trim() || null;
    if (!usdKrw && rate.usdKrw && !window.confirm("기준 환율을 비울까요? 달러 항목은 원화 합계에서 빠집니다.")) return;
    setBusy(true); setNotice(""); setError("");
    try {
      const saved = await send<CostList["rate"]>("costs/rate", "PUT", { usdKrw });
      setValue(saved.usdKrw ?? ""); setNotice("저장했습니다."); await refresh();
    } catch (err) { setError(err instanceof ErpError ? err.fields.usdKrw || err.message : errorText(err)); }
    finally { setBusy(false); }
  }}>
    <label htmlFor="cost-rate-input">기준 환율</label>
    <span className="cost-rate-row"><span>1 USD =</span>
      <input id="cost-rate-input" inputMode="decimal" autoComplete="off" placeholder="미설정" value={value} disabled={busy}
        aria-invalid={Boolean(error)} aria-describedby="cost-rate-status" onChange={e => { setValue(e.target.value); setNotice(""); setError(""); }} />
      <span>원</span><button type="submit" disabled={busy}>{busy ? "저장 중…" : "저장"}</button></span>
    <small id="cost-rate-status" role={error ? "alert" : "status"} className={error ? "field-error" : undefined}>
      {error || notice || (rate.updatedAt ? `최근 수정 ${dateLabel(rate.updatedAt)} ${clockLabel(rate.updatedAt)}${rate.updatedBy ? " · " + rate.updatedBy : ""}` : "아직 정하지 않았습니다")}
    </small>
  </form>;
}

const sorts = { next: "다음 결제일순", name: "이름순" } as const;
function filtered(data: CostList, params: URLSearchParams) {
  const q = params.get("q")?.toLocaleLowerCase("ko"), category = params.get("category"), cycle = params.get("cycle"), channel = params.get("channel");
  const archived = params.get("archived") === "true";
  return data.items.filter(row => Boolean(row.archivedAt) === archived
    && (!q || [row.name, row.memo ?? ""].some(text => text.toLocaleLowerCase("ko").includes(q)))
    && (!category || row.category === category) && (!cycle || row.cycle === cycle)
    && (!channel || (channel === "common" ? !row.channelIds.length : row.channelIds.includes(channel))))
    .sort((a, b) => params.get("sort") === "name" ? a.name.localeCompare(b.name, "ko")
      : a.nextOn.localeCompare(b.nextOn) || a.name.localeCompare(b.name, "ko"));
}

export function CostsPage() {
  const search = useSearch(), params = new URLSearchParams(search);
  const q = useErpQuery<CostList>("costs");
  const [term, setTerm] = useState("");
  function change(key: string, value: string) {
    const next = new URLSearchParams(search);
    if (value) next.set(key, value); else next.delete(key);
    go(home + (next.toString() ? "?" + next : ""), true);
  }
  const data = q.data, rateSet = Boolean(data?.rate.usdKrw);
  const siteName = (id: string) => id === "common" ? "공통" : data?.channels.find(c => c.id === id)?.site ?? "확인 불가";
  const facets = [
    { key: "q", label: "검색", value: params.get("q") },
    { key: "category", label: "분류", value: label(costCategoryLabels, params.get("category")) },
    { key: "cycle", label: "주기", value: label(costCycleLabels, params.get("cycle")) },
    { key: "channel", label: "사이트", value: params.get("channel") && siteName(params.get("channel")!) },
    { key: "archived", label: "필터", value: params.get("archived") === "true" ? "보관함" : null },
  ].filter(f => f.value);
  const chips = facets.map(f => <span className="erp-filter-chip" key={f.key}><b>{f.label}</b>{f.value}
    <button type="button" aria-label={f.label + " " + f.value + " 조건 지우기"} onClick={() => change(f.key, "")}><X size={12} /></button></span>);
  function option(key: string, value: string, label: string) {
    const current = params.get(key) || (key === "sort" ? "next" : "");
    return <DropdownMenuItem key={key + value} onSelect={() => change(key, value === "next" && key === "sort" ? "" : value)}>
      <span className="erp-choice-check">{current === value && <Check size={15} />}</span>{label}</DropdownMenuItem>;
  }
  const menu = (label: string, className = "") => <DropdownMenu><DropdownMenuTrigger asChild>
    <button type="button" className={"erp-list-menu-trigger " + className}><ListFilter size={15} />{label}</button></DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="erp-menu erp-filter-menu">
      <DropdownMenuLabel>분류</DropdownMenuLabel>{option("category", "", "전체")}{costCategories.map(c => option("category", c, costCategoryLabels[c]))}
      <DropdownMenuLabel>주기</DropdownMenuLabel>{option("cycle", "", "전체")}{costCycles.map(c => option("cycle", c, costCycleLabels[c]))}
      <DropdownMenuLabel>사이트</DropdownMenuLabel>{option("channel", "", "전체")}{option("channel", "common", "공통")}
      {data?.channels.filter(c => !c.archived || c.id === params.get("channel")).map(c => option("channel", c.id, c.site))}
      <DropdownMenuLabel>보관 상태</DropdownMenuLabel>{option("archived", "", "현재 항목")}{option("archived", "true", "보관함")}
      <DropdownMenuSeparator /><DropdownMenuLabel>정렬</DropdownMenuLabel>{Object.entries(sorts).map(([k, l]) => option("sort", k, l))}
    </DropdownMenuContent></DropdownMenu>;
  const rows = data ? filtered(data, params) : [];
  const link = (id: string) => home + "/" + id + (search ? "?" + search : "");

  return <section className="cost-page">
    <header className="erp-list-heading cost-heading">
      <div><Breadcrumbs links={[{ text: "채널·결제", href: "/erp/channels" }, { text: "구독·고정비" }]} /><h1>구독·고정비</h1></div>
      <ErpLink className="erp-list-create" href={home + "/new"}><Plus size={16} />새 고정비</ErpLink>
    </header>
    {q.isPending ? <Busy /> : q.isError ? <Failure error={q.error} retry={costsPreparing(q.error) ? undefined : q.refetch} /> : data && <>
      <RateEditor key={data.rate.updatedAt ?? "none"} rate={data.rate} />
      <div className="cost-cards" role="group" aria-label="고정비 요약">
        <MoneyCard title="월 환산 합계" money={data.summary.monthly} rateSet={rateSet} />
        <MoneyCard title="이번 달 실제 결제" money={data.summary.thisMonth} count={data.summary.thisMonth.count} rateSet={rateSet} />
        <MoneyCard title="30일 안 결제" money={data.summary.within30} count={data.summary.within30.count} rateSet={rateSet} />
        <MoneyCard title="연간 합계" money={data.summary.annual} rateSet={rateSet} />
      </div>
      <div className="erp-list-toolbar"><div className="erp-list-search">
        <form role="search" className="erp-list-searchbox" onSubmit={event => { event.preventDefault(); if (term.trim()) { change("q", term.trim()); setTerm(""); } }}>
          <Search size={17} aria-hidden="true" />
          {chips.length > 0 && <div className="erp-inline-chips" aria-label="적용한 검색 조건">{chips}</div>}
          <input type="search" aria-label="고정비 검색" placeholder="서비스·메모" value={term} maxLength={100} enterKeyHint="search" onChange={e => setTerm(e.target.value)} />
          {term.trim() && <button type="submit" className="erp-search-submit">검색</button>}
          {menu("필터", "erp-desktop-filter")}
        </form>
        <div className="erp-list-phone-filters">{chips}{menu("필터")}</div>
      </div></div>
      {!rows.length ? <div className="erp-empty erp-list-empty"><ListFilter size={28} /><h2>표시할 고정비가 없습니다</h2>
        {search ? <ErpLink href={home}>검색 조건 모두 지우기</ErpLink> : <ErpLink href={home + "/new"}>첫 고정비 등록</ErpLink>}</div> : <>
        <div className="erp-list-tablewrap"><table className="erp-list-table cost-table" aria-label="고정비 목록">
          <thead><tr>{["서비스 · 분류", "사이트", "주기", "원래 금액", "월 환산", "다음 결제", "결제 수단"].map(h =>
            <th key={h} scope="col" className={h === "원래 금액" || h === "월 환산" ? "erp-numeric" : undefined}>{h}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr key={row.id} className="erp-record-row" onClick={event => { if (!(event.target as Element).closest("a,button")) go(link(row.id)); }}>
            <td><span className="cost-name-cell"><ErpLink className="erp-row-link" href={link(row.id)}>{row.name}</ErpLink><small className="erp-list-muted">{costCategoryLabels[row.category]}</small></span></td>
            <td><SiteChips ids={row.channelIds} channels={data.channels} /></td>
            <td>{costCycleLabels[row.cycle]}</td>
            <td className="erp-numeric">{amountText(row.amount, row.currency)}</td>
            <td className="erp-numeric"><Monthly row={row} rateSet={rateSet} /></td>
            <td><NextPayment row={row} today={data.today} /></td>
            <td>{row.paymentAlias ?? <span className="erp-list-muted">미입력</span>}</td>
          </tr>)}</tbody>
        </table></div>
        <div className="erp-list-cards">{rows.map(row => <ErpLink key={row.id} className="erp-list-card cost-row-card" href={link(row.id)}>
          <span className="erp-list-card-text"><strong>{row.name}</strong>
            <span>{costCategoryLabels[row.category]} · {costCycleLabels[row.cycle]} {amountText(row.amount, row.currency)} · 월 <Monthly row={row} rateSet={rateSet} /></span>
            <SiteChips ids={row.channelIds} channels={data.channels} />
            <NextPayment row={row} today={data.today} />
          </span><ChevronRight size={16} aria-hidden="true" /></ErpLink>)}</div>
      </>}
    </>}
    <ErpLink className="erp-list-fab" href={home + "/new"}><Plus size={18} />새 고정비</ErpLink>
  </section>;
}

// 편집 칸은 화면 글자(분류·주기 이름)로 두고 저장할 때 코드로 바꾼다.
const categoryByLabel = Object.fromEntries(costCategories.map(c => [costCategoryLabels[c], c]));
const cycleByLabel = Object.fromEntries(costCycles.map(c => [costCycleLabels[c], c]));
const renewLabels = { on: "켜짐", off: "꺼짐" };
function formValues(row?: CostRow): Values {
  return row ? {
    name: row.name, category: costCategoryLabels[row.category], channelIds: row.channelIds, cycle: costCycleLabels[row.cycle],
    currency: row.currency, amount: row.currency === "KRW" ? String(Number(row.amount)) : row.amount, anchorOn: row.anchorOn,
    autoRenew: row.autoRenew ? renewLabels.on : renewLabels.off, paymentAlias: row.paymentAlias, memo: row.memo,
  } : { name: null, category: costCategoryLabels.other, channelIds: [], cycle: costCycleLabels.monthly, currency: "KRW", amount: null, anchorOn: null, autoRenew: renewLabels.on, paymentAlias: null, memo: null };
}
function sections(channels: CostChannel[], current: string[]): FieldGroup[] {
  const choices = channels.filter(c => !c.archived || current.includes(c.id));
  return [
    { title: "서비스", fields: [
      { key: "name", label: "서비스", required: true, hint: "예: Vercel Pro, 가비아 도메인" },
      { key: "category", label: "분류", type: "select", options: costCategories.map(c => costCategoryLabels[c]), required: true },
      { key: "channelIds", label: "사이트", type: "multi", options: choices.map(c => c.id),
        optionLabels: Object.fromEntries(choices.map(c => [c.id, c.site + (c.archived ? " (보관)" : "")])), hint: "고르지 않으면 공통 비용입니다." },
    ] },
    { title: "결제", fields: [
      { key: "cycle", label: "주기", type: "select", options: costCycles.map(c => costCycleLabels[c]), required: true },
      { key: "currency", label: "통화", type: "select", options: ["KRW", "USD"], required: true },
      { key: "amount", label: "금액", required: true, hint: "원화는 원 단위, 달러는 소수 둘째 자리까지" },
      { key: "anchorOn", label: "결제 기준일", type: "date", required: true, hint: "한 번 결제한 날(또는 첫 결제일). 이 날부터 주기만큼 다음 결제일을 셉니다." },
      { key: "autoRenew", label: "자동 갱신", type: "select", options: [renewLabels.on, renewLabels.off], required: true },
      { key: "paymentAlias", label: "결제 수단", hint: "카드·계좌번호는 적지 않습니다. ‘법인카드 A’처럼 별칭만 적어 주세요." },
    ] },
    { title: "메모", fields: [{ key: "memo", label: "메모", type: "memo" }] },
  ];
}
function payload(v: Values) {
  return {
    name: v.name ?? "", category: categoryByLabel[String(v.category)], channelIds: Array.isArray(v.channelIds) ? v.channelIds : [],
    cycle: cycleByLabel[String(v.cycle)], currency: v.currency, amount: String(v.amount ?? "").replace(/,/g, "").trim(),
    anchorOn: v.anchorOn, autoRenew: v.autoRenew === renewLabels.on, paymentAlias: v.paymentAlias, memo: v.memo,
  };
}

export function CostRecord({ id }: { id: string }) {
  const q = useErpQuery<CostList>("costs");
  if (q.isPending) return <Busy />;
  if (q.isError) return <Failure error={q.error} retry={costsPreparing(q.error) ? undefined : q.refetch} />;
  const row = id === "new" ? undefined : q.data.items.find(item => item.id === id);
  if (id !== "new" && !row) return <Failure error={new ErpError(404, "고정비 항목을 찾을 수 없습니다.")} />;
  return <CostSheet key={row?.id ?? "new"} row={row} data={q.data} />;
}

function CostSheet({ row, data }: { row?: CostRow; data: CostList }) {
  const send = useWorkspaceRequest(), refresh = useRefresh(), requestKey = useRequestKey(), search = useSearch();
  const [edit, setEdit] = useState(!row);
  // 편집을 시작한 때의 버전으로 저장한다. 충돌 뒤 다시 눌러도 남의 변경을 덮지 않고, 취소 후 다시 편집해야 새 값으로 고칠 수 있다.
  const [version, setVersion] = useState(row?.version ?? 0);
  const [values, setValues] = useState(() => formValues(row));
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>();
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const dirty = edit && JSON.stringify(values) !== JSON.stringify(formValues(row));
  useDirty(dirty, edit);
  const listPath = home + (search ? "?" + search : "");
  const groups = sections(data.channels, row?.channelIds ?? []);

  async function run(action: () => Promise<void>) {
    if (saving) return;
    setSaving(true); setError(undefined); setFields({}); setNotice("");
    try { await action(); }
    catch (err) {
      setError(err);
      if (err instanceof ErpError) {
        setFields(err.fields);
        const first = Object.keys(err.fields)[0];
        if (first) requestAnimationFrame(() => document.getElementById("field-" + first)?.focus());
        if (err.status === 409) await refresh();
      }
    } finally { setSaving(false); }
  }
  function save() {
    const missing: Record<string, string> = {};
    for (const group of groups) for (const field of group.fields) {
      if (field.required && !String(values[field.key] ?? "").trim()) missing[field.key] = field.label + " 항목을 입력해 주세요.";
    }
    const first = Object.keys(missing)[0];
    if (first) { setFields(missing); setError(new ErpError(400, "필수 항목을 확인해 주세요.")); document.getElementById("field-" + first)?.focus(); return; }
    if (row && !dirty) { setEdit(false); return; }
    void run(async () => {
      const body = payload(values);
      const data = row ? { ...body, expectedVersion: version } : body;
      const saved = await send<{ id: string }>(row ? "costs/" + row.id : "costs", row ? "PATCH" : "POST", { ...data, requestKey: requestKey.key([row?.id, data]) });
      requestKey.done();
      await refresh();
      if (row) { setEdit(false); setNotice("저장했습니다."); }
      else go(home + "/" + saved.id + (search ? "?" + search : ""), true, true);
    });
  }
  function archive() {
    if (!row || !window.confirm(row.archivedAt ? "이 항목을 되살릴까요?" : "해지한 항목으로 보관할까요? 합계에서 빠집니다.")) return;
    void run(async () => {
      const action = row.archivedAt ? "restore" : "archive", data = { expectedVersion: row.version };
      await send("costs/" + row.id + "/" + action, "POST", { ...data, requestKey: requestKey.key([row.id, action, data]) });
      requestKey.done();
      await refresh();
    });
  }
  const read: Values = row ? {
    ...formValues(row), amount: amountText(row.amount, row.currency),
    channelIds: row.channelIds.length ? row.channelIds.map(id => data.channels.find(c => c.id === id)?.site ?? "확인 불가") : ["공통"],
    monthly: row.monthlyKrw == null ? usd(row.monthlyUsd ?? 0) + " (환율 미설정)" : (row.currency === "USD" ? "약 " : "") + krw(row.monthlyKrw),
    nextOn: row.archivedAt ? "보관됨" : dayText(row.nextOn, data.today) + (row.daysLeft <= 30 ? " · " + dLabel(row.daysLeft) : ""),
  } : {};
  const readGroups: FieldGroup[] = groups.map((group, i) => i === 1 ? { ...group, fields: [...group.fields, { key: "monthly", label: "월 환산" }, { key: "nextOn", label: "다음 결제" }] } : group);

  return <div className="erp-record cost-record">
    <header className="erp-record-toolbar">
      <div className="erp-record-location"><nav aria-label="경로"><ErpLink href={listPath}>구독·고정비</ErpLink><ChevronRight size={13} />
        <span aria-current="page">{row?.name ?? "새 고정비"}</span></nav>
        <span className="erp-record-saved">{saving ? "처리 중…" : dirty || !row ? "저장 전" : <><Check size={14} /> 저장됨</>}</span></div>
      <div className="erp-record-actions">
        {row && !edit && <button type="button" className="erp-record-secondary" disabled={saving} onClick={archive}>{row.archivedAt ? "되살리기" : "해지·보관"}</button>}
        {edit ? <><button className="erp-record-secondary" type="button" disabled={saving} onClick={() => {
          if (dirty && !window.confirm("변경한 내용을 취소할까요?")) return;
          if (!row) go(listPath, true, true); else { setEdit(false); setValues(formValues(row)); setFields({}); setError(undefined); }
        }}>취소</button><button className="erp-record-primary" type="submit" form="cost-form" disabled={saving}>{saving ? "저장 중…" : "저장"}</button></>
          : row && !row.archivedAt && <button className="erp-record-primary" type="button" disabled={saving} onClick={() => { setValues(formValues(row)); setVersion(row.version); setEdit(true); setNotice(""); setError(undefined); setFields({}); }}>편집</button>}
      </div>
    </header>
    {notice && <p className="erp-success" role="status">{notice}</p>}
    {error != null && <Failure error={error} />}
    <div className="erp-record-layout"><article className="erp-record-sheet">
      <header className="erp-record-identity"><div><h1>{(edit ? String(values.name ?? "") : row?.name) || "새 고정비"}</h1>
        {row && <div className="erp-record-tags">{row.archivedAt && <span>보관됨</span>}<span className="erp-record-category">{costCategoryLabels[row.category]}</span>
          <span>{costCycleLabels[row.cycle]}</span>{!row.autoRenew && <span className="cost-warn">자동 갱신 꺼짐</span>}</div>}</div></header>
      {edit ? <form noValidate id="cost-form" onSubmit={e => { e.preventDefault(); save(); }}>
        <ErpForm sections={groups} values={values} edit errors={fields} disabled={saving} staff={[]}
          onField={(key, v) => { setValues(current => ({ ...current, [key]: v })); setFields(current => ({ ...current, [key]: "" })); }} />
      </form> : <div className="erp-record-groups">{readGroups.map(group => <ReadGroup key={group.title} section={group} values={read} />)}</div>}
    </article></div>
  </div>;
}

// 채널 목록의 '월 비용' 칸. 대표일 때만 불러온다.
export function useChannelCosts(owner: boolean) {
  const q = useErpQuery<ChannelCosts>("costs/by-channel", owner);
  return (id: string) => {
    if (!owner) return null;
    if (q.isError) return costsPreparing(q.error) ? "준비 중" : "확인 불가";
    if (!q.data) return "확인 중…";
    const m = q.data.channels[id];
    if (!m || (!m.krw && !m.usd)) return "—";
    return [m.krw ? krw(m.krw) : "", m.usd ? usd(m.usd) + " 별도" : ""].filter(Boolean).join(" + ");
  };
}

export function UpcomingCosts() {
  const q = useErpQuery<{ today: string; items: UpcomingCost[] }>("costs/upcoming");
  if (costsPreparing(q.error) || q.data?.items.length === 0) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  return <section className="panel cost-upcoming"><h2>곧 결제될 고정비 {q.data.items.length}건</h2>
    <ul>{q.data.items.map(item => <li key={item.id}><ErpLink href={home + "/" + item.id}>
      <span>{item.name}</span><span className="erp-list-muted">{costCycleLabels[item.cycle]} {amountText(item.amount, item.currency)}</span>
      <span className="erp-row-badge cost-dday">{dLabel(item.daysLeft)}</span>{!item.autoRenew && <span className="cost-warn">자동 갱신 꺼짐</span>}
    </ErpLink></li>)}</ul>
  </section>;
}
