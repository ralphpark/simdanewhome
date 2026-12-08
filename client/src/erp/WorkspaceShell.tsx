import {UrgentRequests} from "./ServiceRequests";
import {TodayVisits} from "./Visits";
import {TodayTasks} from "./Crm";
import { PaypleCard } from "./Payple";
import { UpcomingCosts } from "./Costs";
import { TodayFinance } from "./Payments";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, LogOut, Search, UserRound } from "lucide-react";
import { useLocation } from "wouter";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { roleLabels } from "@shared/erp-options";
import type { ErpStaff } from "@shared/erp-schema";
import { AppIcon, appIcons, type AppKey } from "./AppIcon";
import { ErpLink, go } from "./navigation";

const claudePath = "/erp/settings/claude";
const staffPath = "/erp/settings/staff";
const company = "주식회사 에스아이엠지오";
const apps: { key: AppKey; path?: string; stage?: string; mobileLabel?: string }[] = [
  { key: "clients", path: "/erp/clients" },
  { key: "crm", path: "/erp/crm" },
  { key: "subscriptions", path:"/erp/contracts" },
  { key: "quote", path:"/erp/quotes" },
  { key: "billing", path: "/erp/bills", mobileLabel: "청구" },
  { key: "bank", path: "/erp/bank" },
  { key: "receivables", path: "/erp/receivables" },
  { key: "visits", path:"/erp/visits" },
  { key: "inventory", stage: "2C" },
  { key: "purchase", stage: "2C" },
  { key: "tasks", stage: "3" },
  { key: "docs", stage: "2A" },
  { key: "expenses", stage: "3" },
  { key: "hr", stage: "3" },
  { key: "grants", stage: "3" },
  { key: "channels", path: "/erp/channels" },
  { key: "settings", path: staffPath },
];

export function Brand() {
  return <span className="erp-wordmark">simda <b>ERP</b></span>;
}

export function Launcher({ me }: { me: ErpStaff }) {
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !document.querySelector(".erp-reauth")) {
        event.preventDefault();
        input.current?.focus();
      }
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  const query = search.trim().toLocaleLowerCase("ko");
  const visible = apps.filter(({ key, mobileLabel }) =>
    [appIcons[key].label, mobileLabel].some(label => label?.toLocaleLowerCase("ko").includes(query)));
  const today = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", weekday: "long", timeZone: "Asia/Seoul" }).format(new Date());

  return <div className="erp-launcher">
    <section className="erp-launcher-content" aria-labelledby="erp-launcher-title">
      <time className="erp-launcher-date">{today}</time>
      <h1 id="erp-launcher-title">업무 공간. <span>필요한 앱을 여세요.</span></h1>
      <form className="erp-launcher-search" role="search" onSubmit={event => event.preventDefault()}>
        <Search size={18} strokeWidth={1.8} aria-hidden="true" />
        <input ref={input} type="search" aria-label="앱 이름 검색" placeholder="앱 이름 검색" value={search} onChange={e => setSearch(e.target.value)} />
        <kbd>⌘ K</kbd>
      </form>
      <nav className="erp-app-grid" aria-label="앱">{visible.map(({ key, path, stage, mobileLabel }) => {
        const name = appIcons[key].label;
        const reason = stage ? stage + " 예정" : "";
        const content = <>
          <AppIcon app={key} size={72} dim={Boolean(reason)} />
          {mobileLabel ? <><span className="erp-long-label">{name}</span><span className="erp-short-label">{mobileLabel}</span></> : <span>{name}</span>}
          {reason && <small>{reason}</small>}
        </>;
        return path && !reason
          ? <ErpLink key={key} href={key==="settings" && me.role!=="owner" ? claudePath : path} className="erp-launch-app" aria-label={name}>{content}</ErpLink>
          : <button key={key} type="button" className="erp-launch-app" aria-disabled="true" aria-label={name + ", " + reason}>{content}</button>;
      })}</nav>
      {!search && <UrgentRequests/>}
      {!search && <TodayVisits/>}
      {!search && <TodayTasks owner={me.role==="owner"}/>}
      {!search && <TodayFinance/>}
      {!search && me.role==="owner" && <PaypleCard/>}
      {!search && me.role==="owner" && <UpcomingCosts/>}
      {!visible.length && <p className="erp-launch-no-results" role="status">검색한 이름의 앱이 없습니다.</p>}
    </section>
    <footer>{company} · 심다 ERP</footer>
  </div>;
}

type MenuItem = { label: string; path?: string; selected?: boolean; hint?: string };

function appMenu(location: string, owner: boolean): { app: AppKey; name: string; items: MenuItem[] } {
  const settings = { label: "설정", path: owner ? staffPath : claudePath };
  if(location.startsWith("/erp/visits"))return {app:"visits",name:appIcons.visits.label,items:[{label:appIcons.visits.label,path:"/erp/visits",selected:true}]};
  if(location.startsWith("/erp/contracts")) return {app:"subscriptions",name:"계약·구독",items:[{label:"계약 목록",path:"/erp/contracts",selected:true}]};
  if(location.startsWith("/erp/quotes")) return {app:"quote",name:appIcons.quote.label,items:[{label:"견적 목록",path:"/erp/quotes",selected:true}]};
  if (location.startsWith("/erp/crm")) return {app:"crm",name:appIcons.crm.label,items:[{label:"영업 기회",path:"/erp/crm",selected:location!=="/erp/crm/tasks"},{label:"할 일 목록",path:"/erp/crm/tasks",selected:location==="/erp/crm/tasks"}]};
  if (location.startsWith("/erp/receivables")) return {app:"receivables",name:"미수금",items:[{label:"공급월별 미수",path:"/erp/receivables",selected:true}]};
  if (location.startsWith("/erp/bank")) return { app: "bank", name: appIcons.bank.label, items: [
    { label: "은행 원장", path: "/erp/bank", selected: location === "/erp/bank" },
    { label: "짝 맞추기", path: "/erp/bank/matching", selected: location === "/erp/bank/matching" },
    { label: "가져오기", path: "/erp/bank/import", selected: location === "/erp/bank/import" },
    { label: "가져오기 기록", path: "/erp/bank/history", selected: location === "/erp/bank/history" },
  ] };
  if (location.startsWith("/erp/bills") || location.startsWith("/erp/approvals")) return {
    app:"billing",name:"청구",items:[{label:"청구 목록",path:"/erp/bills",selected:location.startsWith("/erp/bills")},
      ...(owner?[{label:"승인함",path:"/erp/approvals",selected:location.startsWith("/erp/approvals")}]:[])]
  };
  if (location.startsWith("/erp/channels") || location.startsWith("/erp/costs")) {
    const costs = location.startsWith("/erp/costs");
    return { app: "channels", name: "채널·결제", items: [{ label: "채널·결제", path: "/erp/channels", selected: !costs },
      ...(owner ? [{ label: "구독·고정비", path: "/erp/costs", selected: costs }] : []), settings] };
  }
  if (location.startsWith("/erp/settings") || location === "/erp/me") {
    const profile = location === "/erp/me";
    return { app: "settings", name: profile ? "내 정보" : "설정", items: [
      ...(owner ? [{ label: "직원 관리", path: staffPath, selected: location.startsWith(staffPath) }] : []),
      { label: "연결된 드라이브", path: "/erp/settings/drive", selected: location==="/erp/settings/drive" },
      { label: "Claude 연결", path: claudePath, selected: location===claudePath },
      { label: "내 정보", path: "/erp/me", selected: profile },
    ] };
  }
  const site = location.startsWith("/erp/sites/");
  return { app: "clients", name: "거래처", items: [
    { label: "거래처", path: "/erp/clients", selected: !site },
    { label: "현장", path: site ? location : undefined, selected: site, hint: "거래처 상세에서 현장 열기" },
    { label: "보고서", hint: "준비 중" }, settings,
  ] };
}

function LauncherMark() {
  return <svg className="erp-launch-mark" width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    {[4, 10, 16].flatMap(y => [4, 10, 16].map(x => <rect key={y * 24 + x} x={x} y={y} width="4" height="4" rx="1.2" />))}
  </svg>;
}

function AccountControls({ me, logout }: { me: ErpStaff; logout: () => void }) {
  return <div className="erp-account-controls">
    <Popover><PopoverTrigger asChild><button type="button" className="erp-toolbar-icon" aria-label="알림">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 9a6 6 0 1 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9z M10 20a2 2 0 0 0 4 0" />
      </svg>
    </button></PopoverTrigger><PopoverContent align="end" className="erp-menu erp-notifications" aria-label="알림">알림 기능을 준비 중입니다.</PopoverContent></Popover>
    <DropdownMenu><DropdownMenuTrigger asChild><button className="erp-account-button" type="button" aria-label={me.name + " 사용자 메뉴"}>
      <span>{me.name.slice(0, 1)}</span></button></DropdownMenuTrigger>
      <DropdownMenuContent className="erp-menu" align="end"><DropdownMenuLabel>{me.name} · {roleLabels[me.role]}</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => go("/erp/me")}><UserRound size={16} />내 정보</DropdownMenuItem><DropdownMenuSeparator />
        <DropdownMenuItem onSelect={logout}><LogOut size={16} />로그아웃</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function ErpShell({ me, logout, children }: { me: ErpStaff; logout: () => void; children: ReactNode }) {
  const [location] = useLocation();
  const launcher = /^\/erp\/?$/.test(location);
  const mobilePageHeader = /^\/erp\/(clients|sites|channels)(\/|$)/.test(location);
  const { app, name, items } = appMenu(location, me.role === "owner");
  return <div className="erp"><a className="erp-skip" href="#erp-content">본문으로 이동</a>
    <header className="erp-appbar" data-launcher={launcher} data-page-header={mobilePageHeader}>
      {launcher ? <>
        <ErpLink href="/erp" aria-label="심다 ERP 앱 런처"><Brand /></ErpLink>
        <span className="erp-company">{company}</span>
      </> : <>
        <ErpLink className="erp-toolbar-icon erp-home-button" href="/erp" aria-label="앱 런처로"><LauncherMark /><ChevronLeft className="erp-home-chevron" size={22} /></ErpLink>
        <div className="erp-current-app"><AppIcon app={app} size={28} /><span>{name}</span></div>
        <nav aria-label={name + " 메뉴"} className="erp-app-menu">{items.map(item => item.path
          ? <ErpLink key={item.label} href={item.path} aria-current={item.selected ? "page" : undefined}>{item.label}</ErpLink>
          : <button key={item.label} type="button" disabled title={item.hint} aria-label={item.label + ", " + item.hint}>{item.label}</button>)}</nav>
      </>}
      <AccountControls me={me} logout={logout} />
    </header>
    <main className="erp-main" id="erp-content" tabIndex={-1}>{children}</main>
  </div>;
}
