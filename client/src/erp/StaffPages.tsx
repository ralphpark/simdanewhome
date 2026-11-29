import { useState } from "react";
import { useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { FacetSearch, groupedRows, ListRows, withSearch } from "./ErpList";
import { Check, KeyRound, Pencil, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { slackUserId } from "@shared/erp-validation";
import { roleLabels } from "@shared/erp-options";
import type { ErpStaff, TemporaryPasswordResponse } from "@shared/erp-schema";
import { ErpError, errorText, useWorkspaceRequest, sessionChanged, useErpQuery, useRefresh } from "./api";
import { Breadcrumbs, Busy, Chatter, Failure, Neighbors } from "./components";
import { dateLabel, timeValue } from "./fields";
import { ErpLink, go, useDirty } from "./navigation";
import { AppIcon } from "./AppIcon";

function errorField(error: unknown, key: string) {
  return error instanceof ErpError && error.fields[key] ? <p role="alert" className="field-error" id={"error-" + key}>{error.fields[key]}</p> : null;
}
export function StaffPages({ id, selfId }: { id?: string; selfId: string }) {
  const query = useErpQuery<ErpStaff[]>("staff");
  const search = useSearch();
  const params = new URLSearchParams(search);
  const path = "/erp/settings/staff";
  if (query.isPending) return <Busy />;
  // Keep the editor until reauthentication or the role-change warning has completed.
  const sessionError = query.error instanceof ErpError && [401, 403].includes(query.error.status);
  if (query.isError && (!query.data || !sessionError)) return <Failure error={query.error} retry={query.refetch} />;
  const rows = query.data;
  const term = params.get("q")?.toLocaleLowerCase("ko") ?? "";
  const visible = rows.map(person => ({ ...person, role: roleLabels[person.role], active: person.active ? "활성" : "비활성" }))
    .filter(person => (person.name + " " + person.login).toLocaleLowerCase("ko").includes(term)
      && (!params.get("role") || person.role === params.get("role"))
      && (!params.get("active") || person.active === params.get("active")))
    .sort((a, b) => {
      if (params.get("sort") === "updated") {
        const recent = (b.lastLoginAt ? timeValue(b.lastLoginAt) : 0) - (a.lastLoginAt ? timeValue(a.lastLoginAt) : 0);
        if (recent) return recent;
      }
      const names = a.name.localeCompare(b.name, "ko") || a.login.localeCompare(b.login);
      return params.get("sort") === "name_desc" ? -names : names;
    });
  const group = ["role", "active"].includes(params.get("group") ?? "") ? params.get("group") : null;
  if (id) {
    const person = rows.find(row => row.id === id);
    if (!person && id !== "new") return <Failure error={new ErpError(404, "직원을 찾을 수 없습니다.")} />;
    return <StaffEditor key={id} person={person} self={person?.id === selfId} ids={groupedRows(visible, group).flatMap(([, records]) => records.map(row => row.id))} />;
  }
  return <div className="erp-staff-page"><header className="erp-staff-heading">
      <div><Breadcrumbs links={[{ text: "설정" }, { text: "직원 관리" }]} /><h1>직원 관리</h1></div>
      <Button asChild><ErpLink href={withSearch(path + "/new", search)}><Plus />직원 추가</ErpLink></Button></header>
    <div className="erp-staff-filters"><FacetSearch kind="staff" search={search} />
      <span>{visible.length.toLocaleString("ko-KR")}명</span></div>
      <ListRows kind="staff" search={search} rows={visible} group={group} getColumns={row => [
        { label: "이름", text: row.name }, { label: "계정 상태", text: row.active, badge: true }, { label: "아이디", text: row.login },
        { label: "권한", text: row.role }, { label: "최근 로그인", text: dateLabel(row.lastLoginAt) },
      ]} /></div>;
}

function StaffEditor({ person, ids, self }: { person?: ErpStaff; ids: string[]; self: boolean }) {
  const request = useWorkspaceRequest();
  const path = "/erp/settings/staff";
  const search = useSearch();
  const title = person?.name ?? "직원 추가";
  const defaults = { slackUserId: person?.slackUserId ?? "", name: person?.name ?? "", login: person?.login ?? "", role: person?.role ?? "member", active: person?.active ?? true };
  const [draft, setDraft] = useState(defaults);
  const [edit, setEdit] = useState(!person);
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<TemporaryPasswordResponse | null>(null);
  const [saved, setSaved] = useState(false);
  const refresh = useRefresh();
  const cache = useQueryClient();
  const dirty = edit && !issued && Object.entries(draft).some(([key, value]) => defaults[key as keyof typeof draft] !== value);
  useDirty(dirty, edit && !issued);
  async function submit(reset = false) {
    if (busy) return;
    setBusy(true); setSaved(false); setError(undefined);
    try {
      const link = slackUserId.nullable().safeParse(draft.slackUserId.trim() || null);
      if (!reset && !link.success) throw new ErpError(400, "슬랙 사용자 ID를 확인해 주세요.", { slackUserId: link.error.issues[0].message });
      if (reset || !person) {
        const result = reset ? await request<TemporaryPasswordResponse>("staff/" + person!.id + "/reset-password", "POST")
          : await request<TemporaryPasswordResponse>("staff", "POST", { name: draft.name, login: draft.login, role: draft.role, slackUserId: link.data });
        cache.setQueryData<ErpStaff[]>(["staff"], staff => [...(staff ?? []).filter(item => item.id !== result.staff.id), result.staff]);
        setIssued(result);
        return;
      } else {
        const changes: Record<string, unknown> = Object.fromEntries(Object.entries(draft).filter(([key, value]) => key !== "login" && defaults[key as keyof typeof draft] !== value));
        if ("slackUserId" in changes) changes.slackUserId = link.data;
        if (Object.keys(changes).length) await request("staff/" + person.id, "PATCH", changes);
        setEdit(false); setSaved(true); window.dispatchEvent(new Event(sessionChanged));
      }
      await refresh();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  function dismiss() {
    const destination = issued?.staff.id;
    setIssued(null);
    void refresh();
    if (!person && destination) go(withSearch(path + "/" + destination, search), true, true);
  }
  return <div className="erp-staff-page"><header className="erp-staff-toolbar">
    <Breadcrumbs links={[{ text: "직원 관리", href: withSearch(path, search) }, { text: title }]} />
    <div className="erp-staff-actions">
      {person && !edit && <span className="erp-staff-saved"><Check size={14} />저장됨</span>}
      {person && <Neighbors id={person.id} ids={ids} href={id => withSearch(path + "/" + id, search)} />}
      {edit ? <><Button variant="outline" type="button" disabled={busy} onClick={() => {
        if (dirty && !window.confirm("변경한 내용을 취소할까요?")) return;
        if (!person) go(withSearch(path, search), true, true); else setEdit(false);
      }}>취소</Button><Button type="submit" form="erp-staff-form" disabled={busy}>{busy ? "저장 중…" : "저장"}</Button></> :
        <Button onClick={() => { setDraft(defaults); setEdit(true); setError(undefined); setSaved(false); }}><Pencil />편집</Button>}</div></header>
    {error != null && <Failure error={error} />}{saved && <p role="status" className="erp-success">저장했습니다.</p>}
    <div className={person ? "erp-staff-detail" : "erp-staff-create"}><section className="erp-staff-sheet">
      <div className="erp-staff-identity"><div><p>직원 관리</p><h1>{title}</h1>{person && <span>{roleLabels[person.role]} · {person.active ? "활성" : "비활성"}</span>}</div>
        <span className="erp-staff-initial" aria-hidden="true">{person?.name.slice(0, 1) || <AppIcon app="settings" size={48} />}</span></div>
      <h2>계정 정보</h2>
      {person && !edit ? <dl className="erp-staff-fields erp-staff-read">
        <div><dt>이름</dt><dd>{person.name}</dd></div>
        <div><dt>아이디</dt><dd>{person.login}</dd></div>
        <div><dt>슬랙 사용자 ID</dt><dd>{person.slackUserId || "연결 안 됨"}</dd></div>
        <div><dt>권한</dt><dd>{roleLabels[person.role]}</dd></div>
        <div><dt>계정 상태</dt><dd>{person.active ? "활성" : "비활성"}</dd></div>
        <div><dt>마지막 로그인</dt><dd className={person.lastLoginAt ? undefined : "erp-missing"}>{dateLabel(person.lastLoginAt)}</dd></div>
      </dl> : <form noValidate id="erp-staff-form" className="erp-staff-fields" onSubmit={e => { e.preventDefault(); void submit(); }}>
        {(["name","login"] as const).map(key => <div key={key}><label htmlFor={"staff-" + key}>{key === "name" ? "이름" : "아이디"}</label>
          <Input id={"staff-" + key} value={draft[key]} required disabled={busy} readOnly={Boolean(person && key === "login")}
            pattern={key === "login" ? "[a-z0-9._\\-]{3,30}" : undefined} aria-describedby={"error-" + key}
            autoCapitalize={key === "login" ? "none" : undefined} autoComplete="off" onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
          {key === "login" && !person && <small>영문 소문자, 숫자, 마침표, 밑줄, 하이픈으로 3~30자</small>}{errorField(error, key)}</div>)}
        <div><label htmlFor="staff-slack">슬랙 사용자 ID</label>
          <Input id="staff-slack" value={draft.slackUserId} disabled={busy} autoCapitalize="none" autoComplete="off"
            aria-describedby="staff-slack-hint error-slackUserId" onChange={e => setDraft({ ...draft, slackUserId: e.target.value })} />
          <small id="staff-slack-hint">슬랙 프로필에서 복사한 멤버 ID를 입력하세요. 비우고 저장하면 연결이 해제됩니다.</small>{errorField(error, "slackUserId")}</div>
        <div><label htmlFor="staff-role">권한</label><select id="staff-role" value={draft.role} disabled={busy} onChange={e => setDraft({ ...draft, role: e.target.value as ErpStaff["role"] })}>
          <option value="member">직원</option><option value="owner">대표</option></select>{errorField(error, "role")}</div>
        {person && <div><label htmlFor="staff-active">계정 상태</label><select id="staff-active" disabled={busy} value={String(draft.active)}
          onChange={e => setDraft({ ...draft, active: e.target.value === "true" })}><option value="true">활성</option><option value="false">비활성</option></select>{errorField(error, "active")}</div>}
        {person && <div><span>마지막 로그인</span><p className={person.lastLoginAt ? undefined : "erp-missing"}>{dateLabel(person.lastLoginAt)}</p></div>}
      </form>}
      {person && !edit && self && <Button className="erp-reset" variant="outline" asChild><ErpLink href="/erp/me"><KeyRound />내 비밀번호 변경</ErpLink></Button>}
      {person && !edit && !self && <Button className="erp-reset" type="button" variant="outline" disabled={busy} onClick={() => {
        if (window.confirm(person.name + " 직원의 비밀번호를 초기화하고 임시 비밀번호를 발급할까요?")) void submit(true);
      }}><KeyRound />비밀번호 초기화</Button>}</section>
      {person && <Chatter entity="staff" id={person.id} />}</div>
    <Dialog open={Boolean(issued)} onOpenChange={open => { if (!open) dismiss(); }}><DialogContent className="erp-secret-dialog">
      <DialogTitle>임시 비밀번호</DialogTitle><DialogDescription>{issued?.staff.name}님에게 전달해 주세요. 이 창을 닫으면 다시 볼 수 없습니다.</DialogDescription>
      {issued && <code>{issued.temporaryPassword}</code>}<Button onClick={dismiss}>확인했습니다</Button>
    </DialogContent></Dialog></div>;
}

export function MyProfile({ me }: { me: ErpStaff }) {
  const request = useWorkspaceRequest();
  const [passwords, setPasswords] = useState({ currentPassword: "", newPassword: "", repeat: "" });
  const [error, setError] = useState<unknown>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  useDirty(Object.values(passwords).some(Boolean));
  return <div className="erp-staff-page"><header className="erp-staff-heading"><div>
    <Breadcrumbs links={[{ text: "내 정보" }]} /><h1>내 정보</h1></div></header>
    <div className="erp-account-grid"><section className="erp-staff-sheet">
      <div className="erp-staff-identity"><div><h2>{me.name}</h2><span>{roleLabels[me.role]}</span></div>
        <span className="erp-staff-initial" aria-hidden="true">{me.name.slice(0, 1)}</span></div>
      <h2>로그인 정보</h2><dl className="erp-account-info"><div><dt>아이디</dt><dd>{me.login}</dd></div>
      <div><dt>마지막 로그인</dt><dd className={me.lastLoginAt ? undefined : "erp-missing"}>{dateLabel(me.lastLoginAt)}</dd></div></dl></section>
    <form noValidate className="erp-staff-sheet erp-password" onSubmit={async e => {
      e.preventDefault(); if (busy) return;
      setError(undefined); setSaved(false);
      if (!passwords.currentPassword) { setError(new ErpError(400, "비밀번호를 확인해 주세요.", { currentPassword: "현재 비밀번호를 입력해 주세요." })); return; }
      if (passwords.newPassword.length < 10) { setError(new ErpError(400, "비밀번호를 확인해 주세요.", { newPassword: "새 비밀번호는 10자 이상 입력해 주세요." })); return; }
      if (passwords.newPassword !== passwords.repeat) { setError(new ErpError(400, "새 비밀번호를 확인해 주세요.", { repeat: "새 비밀번호가 일치하지 않습니다." })); return; }
      setBusy(true);
      try { await request("me/password", "POST", { currentPassword: passwords.currentPassword, newPassword: passwords.newPassword });
        setPasswords({ currentPassword: "", newPassword: "", repeat: "" }); setSaved(true); }
      catch (err) { setError(err); } finally { setBusy(false); }
    }}><h2><KeyRound size={18} />비밀번호 변경</h2>
      {(["currentPassword", "newPassword", "repeat"] as const).map((key, i) => <div key={key}><label htmlFor={key}>{["현재 비밀번호", "새 비밀번호", "새 비밀번호 확인"][i]}</label>
        <Input id={key} type="password" required disabled={busy} minLength={i ? 10 : undefined} autoComplete={i ? "new-password" : "current-password"}
          placeholder={i === 1 ? "10자 이상" : undefined} value={passwords[key]} aria-describedby={"error-" + key}
          onChange={e => { setPasswords({ ...passwords, [key]: e.target.value }); setSaved(false); }} />{errorField(error, key)}</div>)}
      {error != null && <p role="alert" className="field-error">{errorText(error)}</p>}{saved && <p role="status" className="erp-success">비밀번호를 변경했습니다.</p>}
      <Button type="submit" disabled={busy}>{busy ? "변경 중…" : "비밀번호 변경"}</Button></form></div></div>;
}
