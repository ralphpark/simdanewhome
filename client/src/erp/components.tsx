import { useRef, useState, type ReactNode } from "react";
import { ArrowUp, ChevronLeft, ChevronRight, CircleAlert, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { actionLabels, billStatusLabels, clientStatuses, type BillStatus } from "@shared/erp-options";
import type { ActivityEntry, StaffOption } from "@shared/erp-schema";
import { ErpError, errorText, useWorkspaceRequest, useErpQuery, useRefresh } from "./api";
import { clockLabel, dateLabel, fieldLabel, formatValue, paymentActivityText, timeValue } from "./fields";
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
    {arrow(-1, "이전 항목", <ChevronLeft size={15} />)}{arrow(1, "다음 항목", <ChevronRight size={15} />)}</nav>;
}
export function StatusBar({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (status: string) => void }) {
  return <div className="erp-statusbar" role="group" aria-label="거래처 상태">
    {clientStatuses.map(state => <div key={state}>
      <button type="button" disabled={disabled} aria-pressed={value === state} onClick={() => {
        if (state === value) return;
        if (state === clientStatuses[clientStatuses.length - 1] && !window.confirm("이 거래처의 상태를 종료로 변경할까요?")) return;
        onChange(state);
      }}>
        {state}</button></div>)}
  </div>;
}
export function SmartButton({ title, value, icon, href, onClick, disabled = false }: {
  title: string; value: string | number; icon: ReactNode; href?: string; onClick?: () => void; disabled?: boolean;
}) {
  const contents = <><span aria-hidden="true">{icon}</span><span className="erp-smart-label"><strong>{value}</strong><span>{title}</span></span></>;
  return href ? <ErpLink className="erp-smart" href={href}>{contents}</ErpLink>
    : <button className="erp-smart" type="button" title={disabled ? title + " 준비 중" : undefined} disabled={disabled} onClick={onClick}>{contents}</button>;
}
export function Chatter({ entity, id, staff = [], archived = false, canSchedule = true }: { archived?: boolean; canSchedule?: boolean; entity: ActivityEntry["entity"]; id: string; staff?: StaffOption[] }) {
  const request = useWorkspaceRequest();
  const history = useErpQuery<ActivityEntry[]>(`activity?entity=${entity}&id=${id}`);
  const [note, setNote] = useState("");
  const [failure, setFailure] = useState<string>();
  const [posting, setPosting] = useState(false);
  const refresh = useRefresh();
  useDirty(Boolean(note));
  const noteLocked = archived && entity === "opportunity";
  const noteInput = useRef<HTMLTextAreaElement>(null);
  const dates = new Map<string, ActivityEntry[]>();
  for (const entry of [...(history.data ?? [])].sort((a, b) => timeValue(b.createdAt) - timeValue(a.createdAt))) {
    const key = dateLabel(entry.createdAt);
    const entries = dates.get(key);
    if (entries) entries.push(entry);
    else dates.set(key, [entry]);
  }
  function activityValue(key: string, v: unknown) {
    if (entity === "bill" && key === "status" && typeof v === "string" && Object.hasOwn(billStatusLabels,v)) return billStatusLabels[v as BillStatus];
    if (entity === "bill" && ["supplyAmount","taxAmount","totalAmount"].includes(key) && typeof v === "number") return v.toLocaleString("ko-KR")+"원";
    if ((key === "ownerStaffId" || key === "assignedTo") && v) return staff.find(person => person.id === v)?.name ?? "직원";
    return formatValue(key, v);
  }
  return <aside className="erp-chatter" aria-label="활동 기록">
    <header className="erp-chatter-header">
      <h2>활동 기록</h2>
      <div className="erp-chatter-tools">
        <button type="button" disabled={noteLocked} onClick={() => noteInput.current?.focus()}>메모 남기기</button>
        {(entity==="client" || entity==="site") && !archived ? <ErpLink href={`/erp/crm/tasks?entity=${entity}&entityId=${id}`}>할 일 예약</ErpLink> : entity==="opportunity" && canSchedule && !archived ? <button type="button" onClick={()=>document.querySelector<HTMLInputElement>("#crm-task-form input")?.focus()}>할 일 예약</button> : <button type="button" disabled>활동 예약 <small>준비 중</small></button>}
        <button type="button" disabled>파일 첨부 <small>준비 중</small></button>
      </div>
    </header>
    <form onSubmit={async event => {
      event.preventDefault();
      if (noteLocked || posting || !note.trim()) return;
      setPosting(true); setFailure(undefined);
      try { await request("activity/note", "POST", { entity, id, note: note.trim() }); setNote(""); await refresh(); }
      catch (error) {
        setFailure(error instanceof ErpError ? error.fields.note || error.message : errorText(error));
        if (entity === "opportunity" && error instanceof ErpError && error.status === 409) await refresh();
      }
      finally { setPosting(false); }
    }}>
      <label className="sr-only" htmlFor="erp-note">업무 메모</label>
      <Textarea ref={noteInput} rows={3} id="erp-note" value={note} disabled={posting || noteLocked} onChange={e => setNote(e.target.value)}
        aria-invalid={Boolean(failure)} aria-describedby={failure ? "note-error" : undefined} placeholder={noteLocked ? "보관된 기회입니다" : "이 항목에 메모 남기기"} />
      <button className="erp-note-send" type="submit" disabled={noteLocked || posting || !note.trim()} aria-label={posting ? "메모 전송 중" : "메모 보내기"}>
        <ArrowUp size={18} aria-hidden="true" />
      </button>
      {failure && <p className="field-error" role="alert" id="note-error">{failure}</p>}
    </form>
    {history.isPending ? <Busy /> : history.isError ? <Failure error={history.error} retry={history.refetch} />
      : dates.size ? Array.from(dates, ([day, entries]) => <section className="erp-history-day" key={day}>
        <h3><time dateTime={day}>{day === dateLabel(new Date()) ? "오늘" : day}</time></h3>
        <ol>{entries.map(entry => <li key={entry.id}>
          <span aria-hidden="true" className="erp-history-avatar" data-system={!entry.staffName}>{(entry.staffName ?? "시스템").slice(0, 1)}</span>
          <div className="erp-history-body"><div className="erp-history-byline"><strong>{entry.staffName ?? "시스템"}</strong> · {actionLabels[entry.action]} · <time dateTime={entry.createdAt}>{clockLabel(entry.createdAt)}</time></div>
            {entry.note && <p>{entity === "bill" && entry.action === "update" ? paymentActivityText(entry.note) : entry.note}</p>}
            {entry.changes && <ul>{Object.entries(entry.changes).map(([key, [before, after]]) =>
              <li key={key}><span>{fieldLabel(entity, key)}</span> {(key === "businessNumber" || key === "invoiceEmail") && after === "변경됨" ? <strong>변경됨</strong> : <><del>{activityValue(key, before)}</del> → <strong className={after == null || after === "" || (Array.isArray(after) && !after.length) ? "erp-value-empty" : undefined}>{activityValue(key, after)}</strong></>}</li>)}</ul>}
          </div>
        </li>)}</ol>
      </section>) : <p className="erp-chatter-empty">아직 기록된 활동이 없습니다.</p>}
  </aside>;
}
