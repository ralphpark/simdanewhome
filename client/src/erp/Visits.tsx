import {VisitRequests} from "./ServiceRequests";
import {VisitExtrasPanel} from "./VisitExtras";
import {VisitReportPanel,type ReportInfo} from "./VisitReports";
import { Fragment, type FormEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import {ClosedDays,NextAppointment,type NextVisit} from "./VisitRules";
import type {holidayNotice} from "../../../server/erp/visit-calendar";
import { Breadcrumbs, Busy, Failure } from "./components";
import { ErpError, visitsPreparing, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { ErpLink, go } from "./navigation";
import { mapLinks, visitLabels, visitStates, weekStart } from "@shared/erp-visits";
import { monthOf, nextMonth, plusDays } from "@shared/erp-subscriptions";
import type { ErpStaff } from "@shared/erp-schema";
import type { VisitService } from "../../../server/erp/visits";
import { useIsMobile } from "../hooks/use-mobile";
import "./visits.css";
type Options = Awaited<ReturnType<VisitService["options"]>>;
type Item = Awaited<ReturnType<VisitService["list"]>>[number] & {holiday?:ReturnType<typeof holidayNotice>};
type Detail = Awaited<ReturnType<VisitService["detail"]>> & {holiday?:ReturnType<typeof holidayNotice>};
type Calendar = { items: Item[]; holidays: Record<string, string[] | null>; today: string };

function calendarDay(value: string | null, fallback: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "0002-01-01" || value > "9998-12-31") {
    return fallback;
  }
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : fallback;
}
const time = (v: Item | Detail) =>
  v.startsAt ? v.startsAt.slice(0, 5) + "~" + v.endsAt?.slice(0, 5) : "시간 미정";
function items(rows: Item[], back = "", maps = false) {
  return rows.length
    ? rows.map((v) => (
      <Fragment key={v.id}>
      <ErpLink className="visit-card" href={"/erp/visits/" + v.id + back}>
        <strong>{v.site}</strong>
        <span>{v.dueOn ?? "날짜 미정"} · {time(v)}</span>
        {v.assignmentReview&&<small>배정 확인 필요</small>}{v.reviewReason&&<small>{v.reviewReason}</small>}{v.holiday?.closed&&<small>휴무 확인{v.holiday.previous&&" · 앞 영업일 "+v.holiday.previous}</small>}{v.holiday?.unknown&&<small>공휴일 미확인</small>}
        <small>{v.staffName} · {visitLabels[v.state]}</small>
      </ErpLink>
      {maps && (v.address ? <div className="visit-controls">{mapLinks(v.address).map(([label, url]) =>
        <a key={label} href={url} target="_blank" rel="noreferrer">{label}</a>)}</div>
        : <small>주소 미등록</small>)}
      </Fragment>
    ))
    : <p>방문 일정이 없습니다.</p>;
}
function rangeUrl(from: string, to: string, filters: Record<string, string> = {}) {
  const q = new URLSearchParams({ from, to });
  for (const [k, v] of Object.entries(filters)) if (v) q.set(k, v);
  return "visits?" + q.toString();
}
export function TodayVisits() {
  const q = useErpQuery<Awaited<ReturnType<VisitService["todayLists"]>>>("visits/today");
  if (visitsPreparing(q.error)) return null;
  const open = q.data?.items.filter((v) => v.state === "scheduled" || v.state === "postponed") ?? [],
    done = q.data?.items.filter((v) => v.state === "done") ?? [];
  return (
    <section className="visit-today panel">
      <h2>오늘 방문 {q.data && open.length + "건"}</h2>
      {q.isLoading ? <Busy /> : q.error ? <Failure error={q.error} retry={q.refetch} /> : (
        <>
          {items(open, "", true)}
          {done.length > 0 && (
            <details>
              <summary>완료 {done.length}건</summary>
              {items(done, "", true)}
            </details>
          )}
          {([["지난 미완료", q.data?.overdue], ["날짜 미정", q.data?.undated]] as const).map(([title, rows]) =>
            <details key={title}><summary>{title} {rows?.length ?? 0}건</summary>{items(rows ?? [], "", true)}</details>)}
        </>
      )}
      <ErpLink href="/erp/visits">현장 일정 열기</ErpLink>
    </section>
  );
}
function ExtraList({ path, label, back }: { path: string; label: string; back: string }) {
  const q = useErpQuery<Calendar>(path);
  return (
    <details className="visit-extra">
      <summary>{label} {q.data && q.data.items.length + "건"}</summary>
      {q.isLoading ? <Busy /> : q.error ? <Failure error={q.error} retry={q.refetch} /> : (
        <>
          {items(q.data?.items ?? [], back)}
          <a href={"/api/erp/" + path.replace("visits?", "visits/export.csv?")}>CSV 내려받기</a>
        </>
      )}
    </details>
  );
}
export function VisitCalendar({ me }: { me: ErpStaff }) {
  const opts = useErpQuery<Options>("visits/options");
  if (visitsPreparing(opts.error)) return <p>현장 일정 준비 중입니다.</p>;
  if (opts.error) return <Failure error={opts.error} retry={opts.refetch}/>;
  if (!opts.data) return <Busy/>;
  return <CalendarBody me={me} options={opts.data}/>;
}
function CalendarBody({me, options}: {me:ErpStaff; options:Options}) {
  const query = new URLSearchParams(location.search),
    [day, setDay] = useState(calendarDay(query.get("date"), options.today));
  const [mode, setMode] = useState<"month" | "week">(query.get("mode") === "week" ? "week" : "month"),
    [siteId, setSite] = useState(query.get("siteId") ?? ""),
    [assignedTo, setPerson] = useState(me.role === "owner" ? (query.get("assignedTo") ?? "") : ""),
    [state, setState] = useState(query.get("state") ?? "");
  const from = weekStart(mode === "week" ? day : monthOf(day)),
    last = mode === "week" ? plusDays(from, 6) : plusDays(nextMonth(day), -1),
    to = plusDays(weekStart(last), 7);
  const days: string[] = [];
  for (let d = from; d < to; d = plusDays(d, 1)) days.push(d);
  const filters = { siteId, assignedTo, state },
    mobile = useIsMobile(),
    path = rangeUrl(mobile ? day : from, to, filters);
  const selection = new URLSearchParams({ date: day, mode });
  for (const [k, v] of Object.entries(filters)) if (v) selection.set(k, v);
  const savedSelection = selection.toString(), back = "?back=" + encodeURIComponent(savedSelection);
  useEffect(() => {
    history.replaceState(history.state, "", "/erp/visits?" + savedSelection);
  }, [savedSelection]);
  const q = useErpQuery<Calendar>(path);
  const [focusDay, setFocus] = useState(day);
  const keyboardTarget = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!keyboardTarget.current || !q.data) return;
    const button = document.querySelector<HTMLButtonElement>('[data-day="' + keyboardTarget.current + '"]');
    if (button) {
      button.focus();
      keyboardTarget.current = null;
    }
  }, [focusDay, q.data]);
  function step(dir: number) {
    const d = mode === "week" ? plusDays(day, 7 * dir) : nextMonth(day, dir);
    setDay(d);
    setFocus(d);
  }
  return (
    <div className="visit-page">
      <Breadcrumbs links={[{ text: "현장 일정" }]} />
      <header>
        <h1>현장 일정</h1><ErpLink href="/erp/service-requests">현장 요청함</ErpLink>{me.role==="owner"&&<ErpLink href="/erp/surveys">방문 만족도</ErpLink>}
        {me.role==="owner"&&<ErpLink href="/erp/visit-extra-review">추가 작업 대조함</ErpLink>}
        <ErpLink className="erp-primary" href={"/erp/visits/new" + back}>방문 등록</ErpLink>
      </header>
      <div className="visit-controls">
        <button onClick={() => step(-1)} aria-label="이전 기간">이전</button>
        <label>
          기준 날짜<input
            type="date"
            value={day}
            onChange={(e) => {
              if (e.target.value) {
                setDay(e.target.value);
                setFocus(e.target.value);
              }
            }}
          />
        </label>
        <button onClick={() => step(1)} aria-label="다음 기간">다음</button>
        <button
          onClick={() => {
            setDay(options.today);
            setFocus(options.today);
          }}
        >
          오늘로
        </button>
        <button aria-pressed={mode === "month"} onClick={() => setMode("month")}>월</button>
        <button aria-pressed={mode === "week"} onClick={() => setMode("week")}>주</button>
        <label>
          현장<select value={siteId} onChange={(e) => setSite(e.target.value)}>
            <option value="">모든 현장</option>
            {options.sites.map((s) => <option key={s.id} value={s.id}>{s.client} · {s.name}</option>)}
          </select>
        </label>
        {me.role === "owner" && (
          <label>
            담당<select value={assignedTo} onChange={(e) => setPerson(e.target.value)}>
              <option value="">모든 직원</option>
              {options.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
        )}
        <label>
          상태<select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">모든 상태</option>
            {visitStates.map((s) => <option key={s} value={s}>{visitLabels[s]}</option>)}
          </select>
        </label>
        <a href={"/api/erp/" + path.replace("visits?", "visits/export.csv?")}>CSV 내려받기</a>
      </div>

      {q.isLoading ? <Busy /> : q.error ? <Failure error={q.error} retry={q.refetch} /> : (
        <>
          {q.data?.items.length === 0 && <p>이 기간에 방문 일정이 없습니다.</p>}
          <div className="visit-grid">
            {days.map((d, i) => {
              const dateRows = q.data?.items.filter((v) => v.dueOn === d) ?? [],
                h = q.data?.holidays[d],
                weekend = i % 7 >= 5;
              return (
                <section
                  className={"visit-day" + (weekend || h?.length ? " rest" : "") +
                    (d === day ? " selected" : "") + (d < day ? " before-anchor" : "")}
                  key={d}
                >
                  <button
                    data-day={d}
                    tabIndex={d === (days.includes(focusDay) ? focusDay : from) ? 0 : -1}
                    aria-label={d + " " + ["월", "화", "수", "목", "금", "토", "일"][i % 7] + "요일 · 방문 " + dateRows.length + "건" + (d === options.today ? " · 오늘" : "")}
                    onClick={() => {
                      setDay(d);
                      setFocus(d);
                    }}
                    onKeyDown={(e) => {
                      const jump: Record<string, number> = {
                        ArrowRight: 1,
                        ArrowLeft: -1,
                        ArrowDown: 7,
                        ArrowUp: -7,
                      };
                      if (!(e.key in jump)) return;
                      e.preventDefault();
                      const n = plusDays(d, jump[e.key]);
                      keyboardTarget.current = n;
                      setFocus(n);
                      setDay(n);
                    }}
                  >
                    {d.slice(5)} {["월", "화", "수", "목", "금", "토", "일"][i % 7]}
                  </button>
                  {h === null ? <small>공휴일 미확인</small> : h && <small>{h.join(" · ")}</small>}
                  {dateRows.length > 0 && items(dateRows, back)}
                </section>
              );
            })}
          </div>
        </>
      )}
      {me.role==="owner"&&<ClosedDays/>}
      <ExtraList back={back} label="날짜 미정" path={rangeUrl(from, to, { ...filters, bucket: "undated" })} />
      <ExtraList
        back={back}
        label="지난 미완료"
        path={rangeUrl(from, to, { ...filters, bucket: "overdue" })}
      />
    </div>
  );
}
function formFields(e: FormEvent<HTMLFormElement>) {
  e.preventDefault();
  return Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
}
export function VisitRecord({ id, me }: { id: string; me: ErpStaff }) {
  const [next,setNext]=useState<NextVisit>();
  const fresh = id === "new",
    opts = useErpQuery<Options>("visits/options"),
    q = useErpQuery<Detail>("visits/" + id, !fresh),
    report=useErpQuery<ReportInfo>("visits/"+id+"/check",!fresh);
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    [error, setError] = useState<unknown>(),
    [busy, setBusy] = useState(false);
  const [key] = useState(() => crypto.randomUUID()),
    [action, setAction] = useState("postpone"),
    [siteId, setSite] = useState(new URLSearchParams(location.search).get("siteId") ?? ""),
    [unknownChoice, setUnknown] = useState<boolean>(),
    [chosenDate, setChosenDate] = useState<string>();
  const [overlap, setOverlap] = useState(""), [contract, setContract] = useState("");
  const back = new URLSearchParams(location.search).get("back") ?? "";
  const backLink = "/erp/visits" + (back ? "?" + new URLSearchParams(back).toString() : "");
  if (visitsPreparing(opts.error) || visitsPreparing(q.error)) return <p>현장 일정 준비 중입니다.</p>;
  if (opts.isLoading || (!fresh && q.isLoading)) return <Busy />;
  if (opts.error || q.error) {
    return (
      <Failure
        error={opts.error || q.error}
        retry={() => {
          void opts.refetch();
          if (!fresh) void q.refetch();
        }}
      />
    );
  }
  const v = q.data, o = opts.data!, site = o.sites.find((s) => s.id === siteId);
  const unknown = unknownChoice ?? (!!v && v.dueOn === null);
  const dayInput = chosenDate ?? v?.dueOn ?? calendarDay(new URLSearchParams(back).get("date"), o.today);
  const dateChanged = (unknown ? null : dayInput) !== v?.dueOn;
  async function save(e: FormEvent<HTMLFormElement>) {
    const f = formFields(e);
    if (busy) return;
    const times = { dueOn: f.dueOn || null, startsAt: f.startsAt || null, endsAt: f.endsAt || null };
    const acceptance = overlap ? { overlapKey: overlap, overlapReason: f.overlapReason } : {};
    const followsVisitId = new URLSearchParams(location.search).get("follow");
    const body = fresh
      ? {
        requestKey: key,
        siteId,
        ...(followsVisitId && { followsVisitId }),
        ...times,
        ...(contract && { contractId: contract }),
        ...(f.siteConfirmReason && { siteConfirmReason: f.siteConfirmReason }),
        ...(f.purpose && { purpose: f.purpose }),
        ...(f.assignedTo && { assignedTo: f.assignedTo }),
        ...acceptance,
      }
      : {
        expectedVersion: v!.version,
        action,
        ...(action === "postpone" && { ...times, ...(f.reason && {reason:f.reason}), ...acceptance }),
        ...(action === "assign" && { assignedTo: f.assignedTo, ...acceptance }),
        ...(action === "complete" && { actualOn: f.actualOn }),
        ...(["miss", "cancel"].includes(action) && { reason: f.reason }),
      };
    setBusy(true);
    setError(undefined);
    try {
      const saved = await send<{ id: string;next?:NextVisit }>(
        fresh ? "visits" : "visits/" + id,
        fresh ? "POST" : "PATCH",
        body,
      );
      setUnknown(undefined);setChosenDate(undefined);setOverlap("");if(saved.next)setNext(saved.next);
      await refresh();
      if (fresh) go("/erp/visits/" + saved.id + (back ? "?back=" + encodeURIComponent(back) : ""));
    } catch (e) {
      setError(e);
      setOverlap(e instanceof ErpError ? e.fields.overlapKey ?? "" : "");
      if (!fresh && e instanceof ErpError && e.status === 409 && !e.fields.overlapKey) await q.refetch();
    } finally {
      setBusy(false);
    }
  }
  const slotInputs = (
    <>
      {!fresh && (
        <label className="visit-undated">
          <input
            type="checkbox"
            checked={unknown}
            onChange={(e) => setUnknown(e.target.checked)}
          />날짜 미정
        </label>
      )}
      {!unknown && (
        <>
          <label>
            예정일<input
              key={v?.version}
              type="date"
              name="dueOn"
              required
              value={dayInput} onChange={e=>setChosenDate(e.target.value)}
            />
          </label>
          <label>
            시작 시각<input
              key={v?.version}
              type="time"
              name="startsAt"
              defaultValue={v?.startsAt?.slice(0, 5)}
            />
          </label>
          <label>
            종료 시각<input
              key={v?.version}
              type="time"
              name="endsAt"
              defaultValue={v?.endsAt?.slice(0, 5)}
            />
          </label>
        </>
      )}
    </>
  );
  function historyValue(field: string, value: unknown) {
    if (value == null) return "미정";
    if (field === "state") return visitLabels[value as keyof typeof visitLabels] ?? "상태 변경";
    if (field === "assignedTo") return o.staff.find((s) => s.id === value)?.name ?? "다른 직원";
    return String(value);
  }
  const employee = (
    <label>
      담당 직원<select
        key={contract || v?.assignedTo}
        name="assignedTo"
        defaultValue={v?.assignedTo ??
          o.contracts.find((c) => c.id === contract && o.staff.some((s) => s.id === c.assignedTo))
            ?.assignedTo ??
          me.id}
      >
        {o.staff.map((x) => <option value={x.id} key={x.id}>{x.name}</option>)}
      </select>
    </label>
  );
  return (
    <div className="visit-page erp-record">
      <Breadcrumbs
        links={[{ text: "현장 일정", href: backLink }, { text: fresh ? "방문 등록" : v!.site }]}
      />
      <article className="erp-record-sheet panel">
        <header>
          <h1>{fresh ? "방문 등록" : v!.site}</h1>
          {v && <strong>{visitLabels[v.state]}</strong>}
        </header>
        {v && (
          <>
            <p>{v.client} · {v.staffName} · {v.dueOn ?? "날짜 미정"} · {time(v)}</p>
            {v.address
              ? (
                <div className="visit-controls">
                  {mapLinks(v.address).map(([label, url]) => (
                    <a key={label} href={url} rel="noreferrer" target="_blank">{label}</a>
                  ))}
                </div>
              )
              : (
                <p>
                  주소 미등록 · <ErpLink href={"/erp/sites/" + v.siteId + "?edit=1"}>현장 주소 편집</ErpLink>
                </p>
              )}
            <ErpLink href={"/erp/sites/" + v.siteId}>현장 관리 대상</ErpLink>
            {v.contractId && <ErpLink href={"/erp/contracts/" + v.contractId}>연결 계약</ErpLink>}
            {v.purpose && <p>{v.purpose}</p>}
            {v.reason && <p>사유 · {v.reason}</p>}
            {!!v.reasons?.length && <details>
              <summary>변경 사유 이력 {v.reasons.length}건</summary>
              {v.reasons.map(r => <p key={r.version + "/" + r.kind}>
                {new Date(r.at).toLocaleDateString("ko-KR", {timeZone:"Asia/Seoul"})} · {r.author} · {r.kind === "overlap" ? "겹침 수락" : r.kind === "keep" ? "기존 방문 유지" : r.kind === "separate" ? "새 회차 별도 생성" : visitLabels[r.kind]} · {r.reason}
              </p>)}
            </details>}
            {v.completedAt && (
              <p>
                실제 방문일 {v.actualOn} · 완료{" "}
                {new Date(v.completedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
              </p>
            )}
            {v.state === "missed" && (
              <ErpLink href={"/erp/visits/new?siteId=" + v.siteId + "&follow=" + v.id}>
                후속 방문 잡기
              </ErpLink>
            )}
            {v.nominalOn&&<p>규칙의 원예정일 · {v.nominalOn}</p>}{v.assignmentReview&&<p>배정 확인 필요</p>}{v.reviewReason&&<p>방문 대조 · {v.reviewReason}</p>}
              {v.holiday?.closed&&<p>휴무 확인 · {v.holiday.names.join(" · ")} {v.holiday.previous&&"앞 영업일 제안 "+v.holiday.previous}</p>}{v.holiday?.unknown&&<p>공휴일 미확인</p>}
              {next&&<NextAppointment next={next}/>}{report.data?.history ? <VisitReportPanel id={id} data={report.data} owner={me.role==="owner"} state={v.state}/> : report.isLoading ? <Busy/> : report.error && !visitsPreparing(report.error) ? <Failure error={report.error} retry={report.refetch}/> : <p>방문 보고서 · 도입 전</p>}
              <VisitRequests id={id}/><VisitExtrasPanel id={id}/>
          </>
        )}
        {(fresh || v?.state === "scheduled" || v?.state === "postponed") && (
          <form
            className="visit-form"
            onSubmit={save}
            onChange={(e) => {
              if ((e.target as HTMLInputElement).name !== "overlapReason") setOverlap("");
            }}
          >
            {fresh
              ? (
                <>
                  <label>
                    현장<select
                      required
                      value={siteId}
                      onChange={(e) => {
                        setSite(e.target.value);
                        setContract("");
                      }}
                    >
                      <option value="">선택</option>
                      {o.sites.map((s) => <option value={s.id} key={s.id}>{s.client} · {s.name}</option>)}
                    </select>
                  </label>
                  {site && (
                    <label>
                      계약<select value={contract} onChange={(e) => setContract(e.target.value)}>
                        <option value="">계약 없이 등록</option>
                        {o.contracts.filter((c) =>
                          c.siteId === site.id ||
                          (!c.siteId && c.clientId === site.clientId && c.kind === "once" &&
                            me.role === "owner")
                        ).map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.kind === "once" ? "단건" : "정기"} · {c.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {contract && !o.contracts.find((c) => c.id === contract)?.siteId && (
                    <label>
                      현장 연결 확인 사유<input name="siteConfirmReason" required />
                    </label>
                  )}
                  {slotInputs}
                  {me.role === "owner" && employee}
                  <label>
                    방문 목적<input name="purpose" maxLength={300} />
                  </label>
                </>
              )
              : (
                <>
                  <label>
                    작업<select
                      value={action}
                      onChange={(e) => {
                        setAction(e.target.value);
                        setUnknown(false);
                      }}
                    >
                      <option value="postpone">날짜 바꾸기·연기</option>
                      {me.role === "owner" && <option value="assign">재배정</option>}
                      {!report.data?.history && <option value="complete">완료</option>}
                      <option value="miss">미방문</option>
                      <option value="cancel">취소</option>
                    </select>
                  </label>
                  {action === "postpone" && slotInputs}
                  {action === "assign" && employee}
                  {action === "complete" && (
                    <label>
                      실제 방문일<input
                        type="date"
                        name="actualOn"
                        defaultValue={o.today}
                        min={v?.createdOn}
                        max={o.today}
                        required
                      />
                    </label>
                  )}
                  {((action === "postpone" && dateChanged) || ["cancel", "miss"].includes(action)) && (
                    <label>
                      사유<input required name="reason" maxLength={500} />
                    </label>
                  )}
                </>
              )}
            {overlap && (
              <label>
                겹침을 확인한 사유<input required name="overlapReason" maxLength={500} />
              </label>
            )}
            {!!error && <Failure error={error} />}
            <button disabled={busy}>
              {busy ? "저장 중…" : overlap ? "겹침 확인 후 저장" : fresh ? "방문 등록" : "변경 저장"}
            </button>
          </form>
        )}
      </article>
      {v && (
        <section className="panel">
          <h2>활동 기록</h2>
          {v.history.map((h, i) => (
            <p key={i}>
              {new Date(h.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} · {h.author??"자동 일정"} · {h.note}
              {h.changes &&
                Object.entries(h.changes).map(([k, [a, b]]) => (
                  <small key={k}>
                    · {({
                      assignedTo: "담당",
                      state: "상태",
                      dueOn: "예정일",
                      startsAt: "시작",
                      endsAt: "종료",
                    } as Record<string, string>)[k] ?? k} {historyValue(k, a)} → {historyValue(k, b)}
                  </small>
                ))}
            </p>
          ))}
        </section>
      )}
    </div>
  );
}
