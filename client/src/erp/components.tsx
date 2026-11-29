import { useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, ChevronRight, CircleAlert, MessageSquare, RotateCw, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { actionLabels, clientStatuses } from "@shared/erp-options";
import type { ActivityEntry, StaffOption } from "@shared/erp-schema";
import { ErpError, errorText, useWorkspaceRequest, useErpQuery, useRefresh } from "./api";
import { clockLabel, dateLabel, fieldLabel, formatValue, timeValue } from "./fields";
import { ErpLink, useDirty } from "./navigation";

export function Busy() {
  return <div className="erp-busy panel" role="status" aria-label="불러오는 중">
    <Skeleton className="h-5 w-36" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-3/5" />
  </div>;
}
export function Failure({ error, retry }: { error: unknown; retry?: () => unknown }) {
  return <div className="erp-failure" role="alert"><CircleAlert size={18} /><span>{errorText(error)}</span>
    {retry && <Button type="button" variant="outline" onClick={retry}><RotateCw />다시 시도</Button>}
  </div>;
}
export function Breadcrumbs({ links }: { links: { text: string; href?: string }[] }) {
  return <nav className="erp-crumbs" aria-label="현재 위치"><ErpLink href="/erp">앱</ErpLink>
    {links.map((item, i) => <span key={i}><ChevronRight size={13} />
      {item.href ? <ErpLink href={item.href}>{item.text}</ErpLink> : <span aria-current="page">{item.text}</span>}</span>)}
  </nav>;
}
export function Neighbors({ ids, id, href }: { ids: string[]; id: string; href: (id: string) => string }) {
  const index = ids.indexOf(id);
  function arrow(offset: number, text: string, icon: ReactNode) {
    const next = index < 0 ? undefined : ids[index + offset];
    return next ? <ErpLink className="icon-btn" aria-label={text} href={href(next)}>{icon}</ErpLink>
      : <button className="icon-btn" type="button" aria-label={text} disabled>{icon}</button>;
  }
  return <nav className="erp-neighbors" aria-label="항목 이동">{index >= 0 && <span>{index + 1} / {ids.length}</span>}
    {arrow(-1, "이전 항목", <ArrowLeft size={17} />)}{arrow(1, "다음 항목", <ArrowRight size={17} />)}</nav>;
}
export function StatusBar({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (status: string) => void }) {
  return <div className="erp-statusbar" role="group" aria-label="거래처 상태">
    {clientStatuses.map((state, i) => <div key={state}>{i > 0 && <ChevronRight size={14} />}
      <button type="button" disabled={disabled} aria-pressed={value === state} onClick={() => {
        if (state === value) return;
        if (state === clientStatuses[clientStatuses.length - 1] && !window.confirm("이 거래처의 상태를 종료로 변경할까요?")) return;
        onChange(state);
      }}>
        {value === state && <Check size={15} />}{state}</button></div>)}
  </div>;
}
export function SmartButton({ title, value, icon, href, onClick, disabled = false }: {
  title: string; value: string | number; icon: ReactNode; href?: string; onClick?: () => void; disabled?: boolean;
}) {
  const contents = <>{icon}<span>{title}</span><strong>{value}</strong>{disabled && <small>준비 중</small>}</>;
  return href ? <ErpLink className="erp-smart" href={href}>{contents}</ErpLink>
    : <button className="erp-smart" type="button" disabled={disabled} onClick={onClick}>{contents}</button>;
}
export function Chatter({ entity, id, staff = [] }: { entity: ActivityEntry["entity"]; id: string; staff?: StaffOption[] }) {
  const request = useWorkspaceRequest();
  const history = useErpQuery<ActivityEntry[]>(`activity?entity=${entity}&id=${id}`);
  const [note, setNote] = useState("");
  const [failure, setFailure] = useState<string>();
  const [posting, setPosting] = useState(false);
  const refresh = useRefresh();
  useDirty(Boolean(note));
  function activityValue(key: string, v: unknown) {
    if (key === "ownerStaffId" && v) return staff.find(person => person.id === v)?.name ?? "직원";
    return formatValue(key, v);
  }
  return <aside className="erp-chatter panel" aria-label="활동 기록"><h2><MessageSquare size={19} />활동 기록</h2>
    <form onSubmit={async event => {
      event.preventDefault();
      if (posting || !note.trim()) return;
      setPosting(true); setFailure(undefined);
      try { await request("activity/note", "POST", { entity, id, note: note.trim() }); setNote(""); await refresh(); }
      catch (error) { setFailure(error instanceof ErpError ? error.fields.note || error.message : errorText(error)); }
      finally { setPosting(false); }
    }}>
      <label htmlFor="erp-note">업무 메모</label>
      <Textarea id="erp-note" value={note} disabled={posting} onChange={e => setNote(e.target.value)} aria-invalid={Boolean(failure)}
        aria-describedby={failure ? "note-error" : undefined} placeholder="이 항목에 메모 남기기" />
      {failure && <p className="field-error" role="alert" id="note-error">{failure}</p>}
      <Button type="submit" variant="outline" disabled={posting || !note.trim()}><Send />{posting ? "등록 중…" : "메모 등록"}</Button>
    </form>
    {history.isPending ? <Busy /> : history.isError ? <Failure error={history.error} retry={history.refetch} />
      : history.data?.length ? <ol className="erp-timeline">{history.data.slice().sort((a,b) => timeValue(b.createdAt) - timeValue(a.createdAt)).map(entry =>
        <li key={entry.id}><div><strong>{entry.staffName ?? "시스템"}</strong><span>{actionLabels[entry.action]}</span></div>
          <time dateTime={entry.createdAt}>{dateLabel(entry.createdAt)} {clockLabel(entry.createdAt)}</time>
          {entry.note && <p>{entry.note}</p>}
          {entry.changes && <ul>{Object.entries(entry.changes).map(([key, [before, after]]) =>
            <li key={key}><b>{fieldLabel(entity, key)}</b> {activityValue(key, before)} → {activityValue(key, after)}</li>)}</ul>}
        </li>)}</ol> : <p className="erp-muted">아직 기록된 활동이 없습니다.</p>}
  </aside>;
}
