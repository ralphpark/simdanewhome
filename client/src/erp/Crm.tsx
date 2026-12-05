import {DriveFiles} from "./Drive";
import {OpportunityQuotes} from "./Quotes";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  allowedStages,
  canMoveOpportunity,
  manualSources,
  type OpportunityCard,
  type TaskRow,
  taskTarget,
} from "@shared/erp-crm";
import {
  opportunitySourceLabels as sources,
  opportunitySources,
  type OpportunityStage,
  opportunityStageLabels as stages,
  opportunityStages,
} from "@shared/erp-options";
import type { ClientDetail, ErpClient, Opportunity, StaffOption } from "@shared/erp-schema";
import { Breadcrumbs, Busy, Chatter, Failure } from "./components";
import { ErpError, errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { ErpLink, go, useDirty } from "./navigation";
import { ErpKanban } from "./ErpKanban";
import type { CrmTask } from "@shared/erp-schema";

type Detail = Opportunity & { clientName: string | null; siteName: string | null; staffName: string };
const crm = "/erp/crm", money = (n: number | null) => n == null ? "미정" : n.toLocaleString("ko-KR") + "원";
const formString = (f: FormData, key: string) => String(f.get(key) ?? "").trim();
function useWrite() {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errorText(e));
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  return { send, run, busy, notice: error ? <p className="field-error" role="alert">{error}</p> : null };
}
function exportLink(kind: string, q: URLSearchParams) {
  return (
    <a className="crm-action" href={"/api/erp/" + kind + "/export?" + q.toString()} download>CSV 내보내기</a>
  );
}
type MoveResult = "cancel" | "saved" | "conflict";
const conflictNotice = "다른 직원이 기회를 변경했습니다. 최신 단계를 확인하고 다시 선택해 주세요.";
function useMoveFocus() {
  const [returnTo, setReturnTo] = useState("");
  useEffect(() => {
    if (!returnTo) return;
    const controls = document.querySelectorAll<HTMLElement>(`[data-move-for="${returnTo}"]`);
    const button = Array.from(controls).find(el => el.getClientRects().length && !el.matches(":disabled"));
    (button ?? document.querySelector<HTMLElement>(`[data-card-for="${returnTo}"], .crm-sheet h1, .crm-stage-tabs [aria-pressed=true]`))?.focus();
    setReturnTo("");
  }, [returnTo]);
  return setReturnTo;
}
function MoveForm({ row, stage, done }: { row: OpportunityCard; stage: OpportunityStage; done: (result: MoveResult) => void }) {
  const send = useWorkspaceRequest(), dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const reason = stage === "lost" || row.stage === "lost" || row.stage==="sent";
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>(reason ? "input" : "button[type=submit]")?.focus();
    return () => el.close();
  }, [reason]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      await send("opportunities/" + row.id + "/stage", "POST", {
        expectedVersion: row.version, stage, ...(reason && { reason: data.get("reason") }),
      });
      done("saved");
    } catch (e) {
      if (e instanceof ErpError && e.status === 409) done("conflict");
      else { setBusy(false); setError(errorText(e)); }
    }
  }
  return (
    <dialog ref={dialog} className="crm-move-dialog" aria-label="단계 변경 확인"
      onCancel={e => { e.preventDefault(); if (!busy) done("cancel"); }}>
      <form className="crm-panel crm-change" onSubmit={submit}>
        <strong>{row.title} · {stages[row.stage]} → {stages[stage]}</strong>
        {reason && <label>변경 사유<input required name="reason" maxLength={500} /></label>}
        <button type="submit" disabled={busy}>단계 변경</button>
        <button type="button" disabled={busy} onClick={() => done("cancel")}>취소</button>
        {error && <p className="field-error" role="alert">{error}</p>}
      </form>
    </dialog>
  );
}
type Viewer = { id: string; role: "owner" | "member" };
export function CrmBoard({ me }: { me: Viewer }) {
  const search = useSearch(),
    params = new URLSearchParams(search),
    selected = params.get("tab") as OpportunityStage;
  const filter = new URLSearchParams(params);
  filter.delete("tab");
  const listPath = "opportunities?" + filter.toString();
  const cache = useQueryClient(), refresh = useRefresh();
  const list = useErpQuery<OpportunityCard[]>(listPath),
    staff = useErpQuery<StaffOption[]>("staff/options");
  const [move, setMove] = useState<{ row: OpportunityCard; stage: OpportunityStage }>();
  const [refreshing, setRefreshing] = useState(false), [notice, setNotice] = useState("");
  const focusMove = useMoveFocus();
  async function finishMove(result: MoveResult) {
    if (!move) return;
    const id = move.row.id, locationBeforeRefresh = window.location.href;
    setMove(undefined);
    if (result === "conflict") setNotice(conflictNotice);
    if (result !== "cancel") {
      setRefreshing(true);
      try {
        await refresh();
        const latest = cache.getQueryState<OpportunityCard[]>([listPath]);
        const row = latest?.data?.find(item => item.id === id);
        if (row && latest?.status === "success" && locationBeforeRefresh === window.location.href) change("tab", row.stage);
      } finally { setRefreshing(false); }
    }
    focusMove(id);
  }
  function change(key: string, value: string) {
    if (value) params.set(key, value);
    else params.delete(key);
    go(crm + "?" + params.toString(), true);
  }
  const suffix = search ? "?" + search : "";
  return (
    <main className="crm-page">
      <Breadcrumbs links={[{ text: "CRM" }]} />
      <header className="crm-head">
        <h1>영업 기회</h1>
        <nav>
          <ErpLink href={crm + "/tasks"}>할 일 목록</ErpLink>
          {exportLink("opportunities", filter)}
          <ErpLink className="crm-primary" href={crm + "/new" + suffix}>기회 만들기</ErpLink>
        </nav>
      </header>
      <div className="crm-filters">
        <label>
          검색<input
            type="search"
            value={params.get("q") ?? ""}
            placeholder="기회·거래처"
            onChange={(e) => change("q", e.target.value)}
          />
        </label>
        <label>
          담당<select
            value={params.get("assignedTo") ?? ""}
            onChange={(e) => change("assignedTo", e.target.value)}
          >
            <option value="">전체 직원</option>
            {staff.data?.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={params.get("archived") === "true"}
            onChange={(e) => change("archived", e.target.checked ? "true" : "")}
          />{" "}
          보관함
        </label>
      </div>
      {notice && <p className="field-error" role="alert">{notice}</p>}
      {move && <MoveForm {...move} done={finishMove} />}
      <ErpKanban
        stages={opportunityStages}
        labels={stages}
        rows={list.data ?? []}
        loading={list.isPending}
        error={list.error}
        retry={list.refetch}
        busy={!!move || refreshing}
        selected={opportunityStages.includes(selected) ? selected : "inquiry"}
        select={(s) => change("tab", s)}
        moves={(r) =>
          params.get("archived") === "true" || !canMoveOpportunity(r.assignedTo, me)
            ? []
            : allowedStages(r.stage)}
        onMove={(row, stage) => { setNotice(""); setMove({ row, stage }); }}
        render={(r) => (
          <>
            <ErpLink className="crm-card-title" href={crm + "/" + r.id + suffix}>{r.title}</ErpLink>
            <p>{r.clientName ?? "미연결 거래처"} · {r.staffName}</p>
            <strong>{money(r.expectedWon)}</strong>
            {r.nextTask && (
              <p>
                <time>{r.nextTask.dueOn}</time> · {r.nextTask.body}
              </p>
            )}
          </>
        )}
      />
    </main>
  );
}
type TaskTarget = { entity: CrmTask["entity"]; entityId: string };
function TaskComposer(
  { subject, staffId }: { subject: TaskTarget; staffId: string },
) {
  const w = useWrite(),
    [key, setKey] = useState(() => crypto.randomUUID()),
    staff = useErpQuery<StaffOption[]>("staff/options");
  return (
    <form
      id="crm-task-form"
      className="crm-form"
      onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget, data = new FormData(form);
        void w.run(async () => {
          await w.send("tasks", "POST", {
            ...subject,
            body: data.get("body"),
            assignedTo: data.get("assignedTo"),
            dueOn: data.get("dueOn"),
            requestKey: key,
          });
          form.reset();
          setKey(crypto.randomUUID());
        });
      }}
    >
      <label>
        할 일<input required name="body" maxLength={500} />
      </label>
      <label>
        기한<input required type="date" name="dueOn" />
      </label>
      <label>
        담당<select name="assignedTo" defaultValue={staffId}>
          {(staff.data ?? [{ id: staffId, name: "내 담당" }]).map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      </label>
      <button disabled={w.busy || !staff.data}>예약</button>
      {w.notice}
    </form>
  );
}
function TaskItem({ row }: { row: TaskRow }) {
  const [edit, setEdit] = useState(false), w = useWrite();
  const path = row.visitId ? "/erp/visits/" + row.visitId : row.contractId ? "/erp/contracts/"+row.contractId : row.entity === "opportunity"
    ? crm + "/" + row.entityId
    : "/erp/" + (row.entity === "client" ? "clients" : "sites") + "/" + row.entityId;
  const staff = useErpQuery<StaffOption[]>("staff/options", edit);
  return (
    <li>
      <div className="crm-task-line">
        <div>
          <ErpLink href={path}>{row.targetName}</ErpLink>
          <p>{row.body}</p>
          <small>{row.dueOn} · {row.staffName}</small>
        </div>
        {row.completedAt
          ? <span>완료</span>
          : <button aria-expanded={edit} onClick={() => setEdit(!edit)}>할 일 처리</button>}
      </div>
      {edit && !row.completedAt && (
        <form
          className="crm-form"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const complete = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "complete";
            const follow = formString(data, "follow"), due = formString(data, "followDue");
            if (complete && !!follow !== !!due) {
              const missing = e.currentTarget.elements.namedItem(
                follow ? "followDue" : "follow",
              ) as HTMLInputElement;
              missing.setCustomValidity("후속 할 일과 기한을 함께 입력해 주세요.");
              missing.reportValidity();
              missing.setCustomValidity("");
              return;
            }
            const assignedTo = formString(data, "assignedTo") || row.assignedTo;
            void w.run(async () => {
              await w.send(
                "tasks/" + row.id + (complete ? "/complete" : ""),
                complete ? "POST" : "PATCH",
                complete
                  ? {
                    expectedVersion: row.version,
                    ...(follow &&
                      {
                        followUp: { body: follow, dueOn: due, assignedTo, requestKey: crypto.randomUUID() },
                      }),
                  }
                  : { expectedVersion: row.version, dueOn: data.get("dueOn"), assignedTo },
              );
              setEdit(false);
            });
          }}
        >
          <label>
            기한<input type="date" required name="dueOn" defaultValue={row.dueOn} />
          </label>
          <label>
            담당<select name="assignedTo" defaultValue={row.assignedTo}>
              {(staff.data ?? [{ id: row.assignedTo, name: row.staffName }]).map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </select>
          </label>
          <button disabled={w.busy} value="edit">일정 변경</button>
          <label>
            후속 할 일 (선택)<input name="follow" maxLength={500} />
          </label>
          <label>
            후속 기한<input type="date" name="followDue" />
          </label>
          <button disabled={w.busy} value="complete">완료 처리</button>
          {w.notice}
        </form>
      )}
    </li>
  );
}
function TaskList({ rows }: { rows: TaskRow[] }) {
  return rows.length
    ? <ul className="crm-tasks">{rows.map((r) => <TaskItem row={r} key={r.id} />)}</ul>
    : <p className="crm-empty">할 일이 없습니다.</p>;
}
export function TodayTasks({ owner }: { owner: boolean }) {
  const [scope, setScope] = useState(owner ? "all" : "mine");
  const q = useErpQuery<{ today: TaskRow[]; overdue: TaskRow[]; reassign: { id: string; title: string }[] }>(
    "tasks/today?scope=" + scope,
  );
  return (
    <section className="crm-panel crm-today">
      <header className="crm-head">
        <h2>오늘 할 일</h2>
        <select aria-label="오늘 담당 범위" value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="mine">내 할 일</option>
          <option value="all">전체 직원</option>
        </select>
      </header>
      {q.isPending ? <Busy /> : q.isError ? <Failure error={q.error} retry={q.refetch} /> : (
        <>
          <h3>기한 지남 · {q.data.overdue.length}</h3>
          <TaskList rows={q.data.overdue} />
          <h3>오늘 · {q.data.today.length}</h3>
          <TaskList rows={q.data.today} />
          {!!q.data.reassign.length && (
            <>
              <h3>담당 재배정 필요</h3>
              {q.data.reassign.map((r) => <ErpLink key={r.id} href={crm + "/" + r.id}>{r.title}</ErpLink>)}
            </>
          )}
        </>
      )}
    </section>
  );
}
export function CrmTasks({ staffId }: { staffId: string }) {
  const search = new URLSearchParams(useSearch()),
    subject = taskTarget.safeParse(search.get("entity")),
    entityId = search.get("entityId");
  const [status, setStatus] = useState("open"),
    [mine, setMine] = useState(true),
    [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    params = new URLSearchParams({
      status,
      ...(mine && { assignedTo: staffId }),
      ...(from && { from }),
      ...(to && { to }),
    });
  if (subject.success && entityId) {
    params.set("entity", subject.data);
    params.set("entityId", entityId);
  }
  const q = useErpQuery<TaskRow[]>("tasks?" + params);
  return (
    <main className="crm-page">
      <Breadcrumbs links={[{ text: "CRM", href: crm }, { text: "할 일" }]} />
      <header className="crm-head">
        <h1>할 일 목록</h1>
        {exportLink("tasks", params)}
      </header>
      {subject.success && entityId && (
        <TaskComposer subject={{ entity: subject.data, entityId }} staffId={staffId} />
      )}
      <div className="crm-filters">
        <label>
          기한 시작<input
            type="date"
            max={to || undefined}
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label>
          기한 끝<input
            type="date"
            min={from || undefined}
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        <select aria-label="할 일 상태" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="open">예정</option>
          <option value="done">완료</option>
          <option value="all">전체</option>
        </select>
        <label>
          <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> 내 할 일
        </label>
      </div>
      {q.isPending
        ? <Busy />
        : q.isError
        ? <Failure error={q.error} retry={q.refetch} />
        : <TaskList rows={q.data} />}
    </main>
  );
}
export function CrmRecord({ id, me }: { id: string; me: Viewer }) {
  const create = id === "new", q = useErpQuery<Detail>("opportunities/" + id, !create);
  const [notice, setNotice] = useState(""), focusMove = useMoveFocus(), refresh = useRefresh();
  if (!create && q.isPending) return <Busy />;
  if (!create && q.isError) return <Failure error={q.error} retry={q.refetch} />;
  return <>{notice && <p role="alert" className="field-error">{notice}</p>}
    <OpportunityForm key={id + ":" + (q.data?.version ?? "")} row={q.data} me={me}
      onMoveEnd={async result => {
        setNotice(result === "conflict" ? conflictNotice : "");
        if (result !== "cancel") await refresh();
        focusMove(id);
      }} /></>;
}
function OpportunityForm({ row, me, onMoveEnd }: { row?: Detail; me: Viewer; onMoveEnd: (result: MoveResult) => Promise<void> }) {
  const staffId = me.id;
  const w = useWrite(),
    search = useSearch(),
    back = crm + (search ? "?" + search : ""),
    [edit, setEdit] = useState(!row),
    [dirty, setDirty] = useState(false);
  useDirty(edit && dirty, edit);
  const [clientId, setClient] = useState(row?.clientId ?? ""),
    [siteId, setSite] = useState(row?.siteId ?? ""),
    [newClient, setNewClient] = useState("");
  const [candidates, setCandidates] = useState<Pick<ErpClient, "name" | "id">[]>([]);
  const clients = useErpQuery<ErpClient[]>("clients", edit),
    staff = useErpQuery<StaffOption[]>("staff/options"),
    client = useErpQuery<ClientDetail>("clients/" + clientId, !!clientId && edit);
  const [key] = useState(() => crypto.randomUUID()),
    tasks = useErpQuery<TaskRow[]>(
      "tasks?status=all&entity=opportunity&entityId=" + row?.id,
      !!row && !row.archivedAt,
    );
  const [move, setMove] = useState<OpportunityStage>(), [refreshing, setRefreshing] = useState(false);
  const canManage = !row || canMoveOpportunity(row.assignedTo, me);
  function linkClient(createDespiteMatch = false) {
    if (!row) return;
    void w.run(async () => {
      const result = await w.send<{ candidates: typeof candidates }>("opportunities/" + row.id + "/client",
        "POST", { name: newClient, expectedVersion: row.version, createDespiteMatch });
      setCandidates(result.candidates);
    });
  }
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget), value = formString(data, "expectedWon");
    void w.run(async () => {
      const result = await w.send<{ id: string }>(
        "opportunities" + (row ? "/" + row.id : ""),
        row ? "PATCH" : "POST",
        {
          title: data.get("title"),
          ...(!row?.sourceId && { source: data.get("source") }),
          clientId: clientId || null,
          siteId: siteId || null,
          ...(canManage && {assignedTo: data.get("assignedTo")}),
          expectedWon: value === "" ? null : Number(value),
          contactName: formString(data, "contactName") || null,
          contactPhone: formString(data, "contactPhone") || null,
          contactEmail: formString(data, "contactEmail") || null,
          ...(row ? { expectedVersion: row.version } : { requestKey: key }),
        },
      );
      setDirty(false);
      setEdit(false);
      if (!row) go(crm + "/" + result.id + (search ? "?" + search : ""), true, true);
    });
  }
  const field = (label: string, node: ReactNode) => <label>{label}{node}</label>;
  return (
    <main className="crm-page">
      <Breadcrumbs links={[{ text: "영업 기회", href: back }, { text: row?.title ?? "기회 만들기" }]} />
      <div className="erp-record-layout">
        <article className="erp-record-sheet crm-sheet">
          <header className="crm-head">
            <h1 tabIndex={-1}>{row?.title ?? "기회 만들기"}</h1>
            {row && !edit && (
              <nav>
                {!row.archivedAt && <button onClick={() => setEdit(true)}>편집</button>}
                <button
                  disabled={w.busy || !canManage}
                  onClick={() =>
                    void w.run(async () => {
                      await w.send(
                        "opportunities/" + row.id + "/" + (row.archivedAt ? "restore" : "archive"),
                        "POST",
                        { expectedVersion: row.version },
                      );
                    })}
                >
                  {row.archivedAt ? "되살리기" : "보관"}
                </button>
              </nav>
            )}
          </header>
          {w.notice}
          {edit
            ? (
              <form className="crm-form" onSubmit={save} onChange={() => setDirty(true)}>
                {field(
                  "제목",
                  <input autoFocus required maxLength={200} name="title" defaultValue={row?.title} />,
                )}
                {field(
                  "출처",
                  <select name="source" defaultValue={row?.source ?? "phone"} disabled={!!row?.sourceId}>
                    {(row?.sourceId ? opportunitySources : manualSources).map((s) => (
                      <option key={s} value={s}>{sources[s]}</option>
                    ))}
                  </select>,
                )}
                {field(
                  "담당",
                  <select name="assignedTo" disabled={!canManage} defaultValue={row?.assignedTo ?? staffId} required>
                    {(staff.data ?? [{ id: row?.assignedTo ?? staffId, name: row?.staffName ?? "내 담당" }])
                      .map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>,
                )}
                {field(
                  "예상 금액 (원)",
                  <input
                    type="number"
                    step="1"
                    min="0"
                    name="expectedWon"
                    defaultValue={row?.expectedWon ?? ""}
                  />,
                )}
                {field(
                  "거래처",
                  <select
                    value={clientId}
                    onChange={(e) => {
                      setClient(e.target.value);
                      setSite("");
                    }}
                  >
                    <option value="">미연결</option>
                    {clients.data?.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} · {c.id.slice(0, 8)}</option>
                    ))}
                  </select>,
                )}
                {field(
                  "현장",
                  <select value={siteId} onChange={(e) => setSite(e.target.value)}>
                    <option value="">선택 안 함</option>
                    {client.data?.sites.filter((s) => !s.archivedAt).map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>,
                )}
                {field("고객 담당자", <input name="contactName" defaultValue={row?.contactName ?? ""} />)}
                {field(
                  "연락처",
                  <input type="tel" name="contactPhone" defaultValue={row?.contactPhone ?? ""} />,
                )}
                {field(
                  "이메일",
                  <input type="email" name="contactEmail" defaultValue={row?.contactEmail ?? ""} />,
                )}
                <button className="crm-primary" disabled={w.busy || !staff.data}>저장</button>
                <button
                  type="button"
                  onClick={() => {
                    setDirty(false);
                    if (row) {
                      setClient(row.clientId ?? "");
                      setSite(row.siteId ?? "");
                      setEdit(false);
                    } else go(back, false, true);
                  }}
                >
                  취소
                </button>
              </form>
            )
            : row && (
              <>
                {row.sourceId && (row.source==="booking"||row.source==="b2b") && !row.archivedAt && <ErpLink href={"/erp/service-requests/new?"+new URLSearchParams({source:row.source+"/"+row.sourceId,site:row.siteId??""})}>고객 요청으로 옮겨 접수</ErpLink>}
                <DriveFiles entity="opportunity" id={row.id} canAttach={canManage} archived={!!row.archivedAt}/>
                <OpportunityQuotes id={row.id} canCreate={!!row.clientId && !row.archivedAt}/>
              <dl className="crm-facts">
                  {[
                    ["단계", row.archivedAt ? "보관됨" : stages[row.stage]],
                    ["담당", row.staffName],
                    ["출처", sources[row.source]],
                    ["예상 금액", money(row.expectedWon)],
                    ["거래처", row.clientName],
                    ["현장", row.siteName],
                    ["고객 담당자", row.contactName],
                    ["연락처", row.contactPhone],
                    ["이메일", row.contactEmail],
                    ...(row.lostReason ? [["실패 사유", row.lostReason]] : []),
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v ?? "미등록"}</dd>
                    </div>
                  ))}
                </dl>
                {!row.archivedAt && (
                  <>
                    <div className="crm-moves">
                      {canMoveOpportunity(row.assignedTo, me) && allowedStages(row.stage).map((s) => (
                        <button
                          key={s}
                          data-move-for={row.id} disabled={refreshing}
                          onClick={() => setMove(s)}
                        >
                          {stages[s]}로 이동
                        </button>
                      ))}
                    </div>
                    {move && (
                      <MoveForm
                        row={{ ...row, nextTask: null }}
                        stage={move}
                        done={async result => {
                          setMove(undefined);
                          setRefreshing(result !== "cancel");
                          try { await onMoveEnd(result); } finally { setRefreshing(false); }
                        }}
                      />
                    )}
                    <form
                      className="crm-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        linkClient();
                      }}
                    >
                      <label>
                        이름으로 거래처 연결<input
                          required
                          value={newClient}
                          onChange={(e) => {
                            setNewClient(e.target.value);
                            setCandidates([]);
                          }}
                        />
                      </label>
                      <button disabled={w.busy}>거래처 찾기·추가</button>
                    </form>
                    {!!candidates.length && (
                      <div className="crm-panel">
                        <p>같은 이름의 거래처를 선택하세요.</p>
                        <button disabled={w.busy} onClick={() => linkClient(true)}>그래도 새로 만들기</button>
                        {candidates.map((c) => (
                          <button
                            key={c.id}
                            onClick={() =>
                              void w.run(async () => {
                                await w.send("opportunities/" + row.id, "PATCH", {
                                  expectedVersion: row.version,
                                  clientId: c.id,
                                  siteId: null,
                                });
                              })}
                          >
                            {c.name} · {c.id.slice(0, 8)}
                          </button>
                        ))}
                      </div>
                    )}
                    <h2>할 일</h2>
                    {row.stage !== "lost" && <TaskComposer subject={{ entity: "opportunity", entityId: row.id }} staffId={staffId} />}
                    {tasks.data
                      ? <TaskList rows={tasks.data} />
                      : tasks.error
                      ? <Failure error={tasks.error} />
                      : <Busy />}
                  </>
                )}
              </>
            )}
        </article>
        {row && <Chatter archived={!!row.archivedAt} canSchedule={row.stage !== "lost"} entity="opportunity" id={row.id} staff={staff.data} />}
      </div>
    </main>
  );
}
