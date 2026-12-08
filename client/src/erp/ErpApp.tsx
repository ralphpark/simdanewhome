import {RequestNew,RequestRecord,RequestsBoard,SurveyResults} from "./ServiceRequests";
import {ExtraReview} from "./VisitExtras";
import {ReportApproval} from "./VisitReports";
import {VisitCalendar,VisitRecord} from "./Visits";
import {DriveSettings} from "./Drive";
import {ContractList,ContractRecord} from "./Contracts";
import {QuoteApproval} from "./Signing";
import {QuoteList,QuoteRecord} from "./Quotes";
import { ClaudeConfirm } from "./ClaudeConfirm";
import { ClaudeConnections, OAuthReturn } from "./ClaudeConnections";
import { PayplePage } from "./Payple";
import { CostRecord, CostsPage } from "./Costs";
import { ReceivablesPage } from "./Payments";
import { BankPage } from "./Bank";
import { BillsPage, NewBill, BillPage, ApprovalInbox, ApprovalPage } from "./Billing";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Switch, useLocation } from "wouter";
import { Boxes, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { WorkspaceSession } from "./session";
import { Input } from "@/components/ui/input";
import type { ErpStaff } from "@shared/erp-schema";
import { ErpError, errorText, newErpCache, RequestContext, request, sessionChanged, useErpQuery } from "./api";
import { Busy, Failure } from "./components";
import { ErpList } from "./ErpList";
import { ErpLink, focusContent, go, isEditing, mayLeave, useNavigationGuard } from "./navigation";
import { RecordPage } from "./RecordPage";
import { MyProfile, StaffPages } from "./StaffPages";
import { Brand, ErpShell, Launcher } from "./WorkspaceShell";
import "./theme.css";
import "./erp.css";
import "./crm.css";
import {CrmBoard,CrmRecord,CrmTasks} from "./Crm";
import "./list.css";
import "./record.css";
import "./staff.css";
import "./shell.css";
import "./costs.css";

function LoginForm({ onSuccess, expected }: { onSuccess: (staff: ErpStaff) => void | Promise<void>; expected?: ErpStaff }) {
  const [login, setLogin] = useState(expected?.login ?? "");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  return <form className="erp-login-form" noValidate onSubmit={async e => {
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
    <Brand /><h1>직원 로그인</h1><LoginForm onSuccess={onSuccess} /></main></div>;
}
function warnRoleChange() {
  window.alert("편집 중에 직원 권한이 변경되었습니다. 새 권한으로 이용할 수 있는 화면에서 변경 내용을 확인해 주세요.");
}
function Workspace({ current, logout, error, expired, onVerified, confirmation }: {
  confirmation?: {id:string;ticket:string};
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
      cache.removeQueries({ predicate: ({queryKey})=>/^(surveys|service-requests|visits|sites\/[^/]+\/assets|costs)/.test(String(queryKey[0])) });
      cache.removeQueries({ predicate: ({ queryKey }) => /^(staff$|bank\/|approvals(?:\/|$)|activity\?entity=(staff|auth)&)/.test(String(queryKey[0])) });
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
      <Route path="/erp/payple/:id?">{p=>me.role==="owner"?<PayplePage key={p.id} id={p.id} staffId={me.id}/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/bank/:view?">{p => <BankPage key={me.id + me.role + location} view={p.view} owner={me.role === "owner"} />}</Route>
      <Route path="/erp/receivables/:clientId?">{p=><ReceivablesPage key={p.clientId} clientId={p.clientId}/>}</Route>
      {me.role==="owner"&&<Route path="/erp/visit-extra-review"><ExtraReview/></Route>}
      <Route path="/erp/service-requests"><RequestsBoard/></Route>
      <Route path="/erp/service-requests/new"><RequestNew me={me}/></Route>
      <Route path="/erp/service-requests/:id">{p=><RequestRecord key={p.id} id={p.id}/>}</Route>
      {me.role==="owner"&&<Route path="/erp/surveys/:id?">{p=><SurveyResults key={p.id} id={p.id}/>}</Route>}
      <Route path="/erp/visits"><VisitCalendar me={me}/></Route>
      <Route path="/erp/visits/:id">{p=><VisitRecord key={p.id+me.role} id={p.id} me={me}/>}</Route>
      <Route path="/erp/contracts"><ContractList/></Route>
      <Route path="/erp/contracts/:id">{p=><ContractRecord key={p.id} id={p.id} staffId={me.id} owner={me.role==="owner"}/>}</Route>
      <Route path="/erp/quotes"><QuoteList/></Route>
      <Route path="/erp/quotes/:id">{p=><QuoteRecord id={p.id} staffId={me.id} owner={me.role==="owner"}/>}</Route>
      <Route path="/erp/crm"><CrmBoard me={me}/></Route>
      <Route path="/erp/crm/tasks"><CrmTasks staffId={me.id}/></Route>
      <Route path="/erp/crm/:id">{p=><CrmRecord id={p.id} me={me}/>}</Route>
      <Route path="/erp/bills"><BillsPage me={me}/></Route>
      <Route path="/erp/bills/new"><NewBill/></Route>
      <Route path="/erp/bills/:id">{p=><BillPage key={p.id} id={p.id} me={me}/>}</Route>
      <Route path="/erp/approvals">{me.role==="owner"?<ApprovalInbox/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/report-approvals/:id">{p=>me.role==="owner"?<ReportApproval key={p.id} id={p.id}/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/quote-approvals/:id">{p=>me.role==="owner"?<QuoteApproval key={p.id} id={p.id}/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/approvals/:id">{p=>me.role==="owner"?<ApprovalPage key={p.id} id={p.id} me={me}/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/clients"><ErpList key="clients" kind="clients" /></Route>
      <Route path="/erp/channels"><ErpList key="channels" kind="channels" owner={me.role === "owner"} /></Route>
      <Route path="/erp/costs">{me.role==="owner"?<CostsPage/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      <Route path="/erp/costs/:id">{p=>me.role==="owner"?<CostRecord key={p.id} id={p.id}/>:<Failure error={new ErpError(403,"대표만 이용할 수 있습니다.")}/>}</Route>
      {(["clients", "channels", "sites"] as const).map(kind => <Route key={kind} path={`/erp/${kind}/:id` as const}>{params => <RecordPage key={location} id={params.id} kind={kind} />}</Route>)}
      <Route path="/erp/confirm/:id">{p=><ClaudeConfirm key={p.id+me.id} id={p.id} ticket={confirmation?.id===p.id?confirmation.ticket:undefined}/>}</Route>
      <Route path="/erp/oauth/:flow">{p=><OAuthReturn flow={p.flow}/>}</Route>
      <Route path="/erp/settings/drive"><DriveSettings owner={me.role==="owner"}/></Route>
      <Route path="/erp/settings/claude"><ClaudeConnections key={me.id+me.role} role={me.role}/></Route>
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
  const [confirmation] = useState(() => {
    const id = /^\/erp\/confirm\/([\w-]{43})$/.exec(window.location.pathname)?.[1];
    return id ? {id,ticket:window.location.hash.slice(1)} : undefined;
  });
  useLayoutEffect(() => {
    if (confirmation && window.location.hash) window.history.replaceState(window.history.state,"",window.location.pathname);
  }, [confirmation]);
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
  return <Workspace key={me.data.id} confirmation={confirmation} current={me.data} error={error} expired={unauthorized}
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
