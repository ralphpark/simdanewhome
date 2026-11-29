import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Switch, useLocation } from "wouter";
import { ArrowUpRight, Banknote, BookOpenCheck, Boxes, Building2, CheckCheck, ChevronDown, CreditCard, FileText, Grid2X2, KeyRound, Leaf, LogOut, MapPin, Settings2, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { WorkspaceSession } from "./session";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { roleLabels } from "@shared/erp-options";
import type { ErpStaff } from "@shared/erp-schema";
import { ErpError, errorText, newErpCache, RequestContext, request, sessionChanged, useErpQuery } from "./api";
import { Busy, Failure } from "./components";
import { ErpList } from "./ErpList";
import { dateLabel } from "./fields";
import { ErpLink, focusContent, go, isEditing, mayLeave, useNavigationGuard } from "./navigation";
import { RecordPage } from "./RecordPage";
import { MyProfile, StaffPages } from "./StaffPages";
import "./erp.css";

const apps = [
  { name: "거래처", path: "/erp/clients", icon: Building2, tone: "sage" },
  { name: "채널·결제", path: "/erp/channels", icon: CreditCard, tone: "clay" },
  { name: "설정", path: "/erp/settings/staff", icon: Settings2, tone: "blue", owner: true },
  { name: "청구·세금계산서", icon: FileText }, { name: "입금·은행", icon: Banknote },
  { name: "미수금", icon: BookOpenCheck }, { name: "현장 방문", icon: MapPin }, { name: "업무", icon: CheckCheck },
];

function Brand() {
  return <><span className="erp-brand-mark"><Leaf size={21} strokeWidth={1.8} /></span><span>심다 <b>ERP</b></span></>;
}
function Launcher({ me }: { me: ErpStaff }) {
  return <><div className="erp-launch-heading"><div className="erp-launch-symbol"><Grid2X2 size={18} /><span>앱 런처</span></div>
    <time>{dateLabel(new Date())}</time></div><header className="erp-page-heading"><h1>업무 공간</h1></header>
    <div className="erp-launch-grid">{apps.filter(app => !app.owner || me.role === "owner").map(({ name, path, icon: Icon, tone }) =>
      path ? <ErpLink key={name} href={path} className={"erp-tile " + tone}><div className="erp-tile-top"><span className="erp-app-icon"><Icon /></span><ArrowUpRight size={19} /></div><strong>{name}</strong></ErpLink>
        : <button disabled key={name} className="erp-tile"><div className="erp-tile-top"><span className="erp-app-icon"><Icon /></span></div><strong>{name}</strong><small>준비 중</small></button>)}</div></>;
}
function ErpShell({ me, logout, children }: { me: ErpStaff; logout: () => void; children: ReactNode }) {
  const [location] = useLocation();
  return <div className="erp"><a className="erp-skip" href="#erp-content">본문으로 이동</a>
    <header className="erp-top"><div><ErpLink className="erp-brand" href="/erp" aria-label="심다 ERP 앱 런처"><Brand /></ErpLink>
      <nav className="erp-topnav" aria-label="업무 메뉴"><ErpLink href="/erp" aria-current={location === "/erp" ? "page" : undefined}><Grid2X2 size={17} />앱</ErpLink>
        {apps.filter(app => app.path && (!app.owner || me.role === "owner")).map(app => <ErpLink key={app.name} href={app.path!}
          aria-current={location.startsWith(app.path!) || (app.name === "거래처" && location.startsWith("/erp/sites")) ? "page" : undefined}>{app.name}</ErpLink>)}</nav>
      <div className="erp-user"><DropdownMenu><DropdownMenuTrigger asChild><button className="erp-user-toggle" type="button" aria-label={me.name + " 사용자 메뉴"}>
        <span className="erp-avatar">{me.name.slice(0, 1)}</span><span>{me.name}</span><ChevronDown size={15} /></button></DropdownMenuTrigger>
        <DropdownMenuContent className="erp-menu" align="end"><DropdownMenuLabel>{me.name} · {roleLabels[me.role]}</DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => go("/erp/me")}><UserRound size={16} />내 정보</DropdownMenuItem><DropdownMenuSeparator />
          <DropdownMenuItem onSelect={logout}><LogOut size={16} />로그아웃</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div></div></header>
    <main className="erp-main" id="erp-content" tabIndex={-1}>{children}</main></div>;
}

function LoginForm({ onSuccess, expected }: { onSuccess: (staff: ErpStaff) => void | Promise<void>; expected?: ErpStaff }) {
  const [login, setLogin] = useState(expected?.login ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  return <form noValidate onSubmit={async e => {
      e.preventDefault(); if (busy) return;
      setBusy(true); setError(undefined);
      try { const staff = await request<ErpStaff>("login", "POST", { login, password }); setPassword(""); await onSuccess(staff); }
      catch (err) { setPassword(""); setError(err); } finally { setBusy(false); }
    }}><div><label htmlFor="login">아이디</label><Input id="login" required autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="username"
      value={login} onChange={e => setLogin(e.target.value)} readOnly={Boolean(expected)} disabled={busy} aria-describedby="login-error" />
        {error instanceof ErpError && error.fields.login && <p id="login-error" className="field-error">{error.fields.login}</p>}</div>
      <div><label htmlFor="password">비밀번호</label><Input id="password" type="password" required autoComplete="current-password"
        autoFocus={Boolean(expected)} value={password} onChange={e => setPassword(e.target.value)} disabled={busy} aria-describedby="password-error" />
        {error instanceof ErpError && error.fields.password && <p id="password-error" className="field-error">{error.fields.password}</p>}</div>
      {error != null && <p role="alert" className="field-error">{errorText(error)}</p>}
      <Button type="submit" disabled={busy}><KeyRound />{busy ? "로그인 중…" : "로그인"}</Button></form>;
}

function Login({ onSuccess }: { onSuccess: (staff: ErpStaff) => void }) {
  useEffect(() => { focusContent(); }, []);
  return <div className="erp erp-login"><main id="erp-content" tabIndex={-1} className="panel">
    <div className="erp-brand"><Brand /></div><h1>직원 로그인</h1><LoginForm onSuccess={onSuccess} /></main></div>;
}
function warnRoleChange() {
  window.alert("편집 중에 직원 권한이 변경되었습니다. 새 권한으로 이용할 수 있는 화면에서 변경 내용을 확인해 주세요.");
}
function Workspace({ current, logout, error, expired, onVerified }: {
  current: ErpStaff; logout: () => void; error: unknown; expired: boolean; onVerified: (staff: ErpStaff) => void;
}) {
  const [cache] = useState(newErpCache);
  const [session] = useState(() => new WorkspaceSession(current, request));
  const [me, setMe] = useState(current);
  const [location] = useLocation();
  const needsLogin = useSyncExternalStore(session.subscribe, session.needsLogin, session.needsLogin);
  useLayoutEffect(() => {
    session.mount();
    return () => { session.close(); cache.clear(); };
  }, [session, cache]);
  useLayoutEffect(() => {
    session.updateStaff(current, isEditing(), warnRoleChange);
    if (current.role !== me.role && current.role === "member") {
      cache.removeQueries({ predicate: ({ queryKey }) => /^(staff$|activity\?entity=(staff|auth)&)/.test(String(queryKey[0])) });
    }
    setMe(current);
  }, [current, me.role, cache, session]);
  useLayoutEffect(() => { if (expired) session.expire(); }, [expired, session]);
  useEffect(() => { window.scrollTo(0, 0); focusContent(); }, [location]);
  return <QueryClientProvider client={cache}><RequestContext.Provider value={session.request}>
    <div className={needsLogin ? "erp-reauth-background" : undefined}><ErpShell me={me} logout={logout}>
    {error != null && <Failure error={error} />}
    <Switch>
      <Route path="/erp"><Launcher me={me} /></Route>
      <Route path="/erp/clients"><ErpList key="clients" kind="clients" /></Route>
      <Route path="/erp/channels"><ErpList key="channels" kind="channels" /></Route>
      {(["clients", "channels", "sites"] as const).map(kind => <Route key={kind} path={`/erp/${kind}/:id` as const}>{params => <RecordPage key={location} id={params.id} kind={kind} />}</Route>)}
      <Route path="/erp/settings/staff/:id?">{params => me.role === "owner" ? <StaffPages id={params.id} selfId={me.id} /> : <Failure error={new ErpError(403, "직원 관리는 대표만 열 수 있습니다.")} />}</Route>
      <Route path="/erp/me"><MyProfile me={me} /></Route>
      <Route><div className="erp-empty panel"><Boxes /><h1>페이지를 찾을 수 없습니다</h1><ErpLink href="/erp">업무 공간으로</ErpLink></div></Route>
    </Switch></ErpShell></div>
    <Dialog open={needsLogin}><DialogContent className="erp-reauth" onEscapeKeyDown={e => e.preventDefault()} onInteractOutside={e => e.preventDefault()}>
      <DialogTitle>다시 로그인해 주세요</DialogTitle>
      <DialogDescription>세션이 만료되었습니다. {me.name}님 계정으로 로그인하면 작성 중인 화면에서 계속합니다.</DialogDescription>
      <LoginForm expected={me} onSuccess={async staff => {
        if (staff.id !== me.id) throw new ErpError(403, "작업을 시작한 직원 계정으로 로그인해 주세요.");
        const verified = await request<ErpStaff>("me");
        session.resume(verified, isEditing(), warnRoleChange);
        onVerified(verified);
      }} />
      <Button type="button" variant="outline" onClick={logout}>작업 닫고 로그아웃</Button>
      {error != null && <Failure error={error} />}
    </DialogContent></Dialog>
  </RequestContext.Provider></QueryClientProvider>;
}

function Session({ cache }: { cache: ReturnType<typeof newErpCache> }) {
  const me = useErpQuery<ErpStaff>("me");
  const [location] = useLocation();
  const [error, setError] = useState<unknown>();
  const [returnTo, setReturnTo] = useState("/erp");
  useNavigationGuard();
  useEffect(() => {
    const recheck = () => { void cache.invalidateQueries({ queryKey: ["me"] }); };
    window.addEventListener(sessionChanged, recheck);
    return () => window.removeEventListener(sessionChanged, recheck);
  }, [cache]);
  const unauthorized = me.error instanceof ErpError && me.error.status === 401;
  useEffect(() => {
    if (unauthorized && !me.data && location !== "/erp/login") {
      setReturnTo(location + window.location.search);
      go("/erp/login", true, true);
    } else if (me.isSuccess && me.data && location === "/erp/login") {
      go(returnTo, true, true);
    }
  }, [unauthorized, location, me.isSuccess, me.data, returnTo]);

  if (me.isPending) return <div className="erp"><div className="erp-main"><Busy /></div></div>;
  if (me.isError && !unauthorized) return <div className="erp"><div className="erp-main"><Failure error={me.error} retry={me.refetch} /></div></div>;
  if (!me.data || location === "/erp/login") return <Login onSuccess={staff => { cache.setQueryData(["me"], staff); go(returnTo, true, true); }} />;
  return <Workspace key={me.data.id} current={me.data} error={error} expired={unauthorized}
    onVerified={staff => { void cache.cancelQueries({ queryKey: ["me"] }); cache.setQueryData(["me"], staff); }} logout={async () => {
    if (!mayLeave()) return;
    setError(undefined);
    try {
      await request("logout", "POST", {}, undefined, me.data.id).catch(err => {
        if (!(err instanceof ErpError && err.status === 401)) throw err;
      });
      setReturnTo("/erp"); go("/erp/login", true, true);
      cache.setQueryData(["me"], null);
      await cache.invalidateQueries({ queryKey: ["me"] });
    } catch (err) { setError(err); }
  }} />;
}

export default function ErpApp() {
  const [cache] = useState(newErpCache);
  useEffect(() => {
    const oldTitle = document.title;
    document.title = "심다 ERP";
    return () => { document.title = oldTitle; cache.clear(); };
  }, [cache]);
  return <QueryClientProvider client={cache}><Session cache={cache} /></QueryClientProvider>;
}
