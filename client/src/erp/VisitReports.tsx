import { type FormEvent, useEffect, useState } from "react";
import type { VisitReports } from "../../../server/erp/visit-reports";
import type { ReportSending } from "../../../server/erp/visit-report-send";
import { type CheckInput, checks, type PhotoMeta, results } from "@shared/erp-visit-report";
import { ErpError, useErpQuery, useRefresh, useWorkspaceRequest, visitsPreparing } from "./api";
import { Busy, Failure } from "./components";
import { ErpLink, useDirty } from "./navigation";
import { preparePhoto } from "./field-photo";
import { NextAppointment, type NextVisit } from "./VisitRules";
export type ReportInfo = Awaited<ReturnType<VisitReports["info"]>> & { smtp: boolean };
type Draft = NonNullable<ReportInfo["check"]>;
type Pending = {
  meta: PhotoMeta;
  file: File;
  bytes?: Awaited<ReturnType<typeof preparePhoto>>;
  message?: string;
  exclude: string;
  retry?: boolean;
};
const modes: Record<string, string> = {
  pending: "수동 전달 대기",
  sending: "메일 접수 확인 중",
  accepted: "메일 서버 접수",
  manual_done: "수동 전달 완료",
  failed: "전송 실패",
  review: "접수 확인 필요",
  off: "메일 꺼짐",
  consumed: "승인 사용",
  closed: "닫힘",
  rejected: "반려",
  approved: "승인",
  stored: "사본 저장됨",
  paused: "사본 확인 필요",
  uploading: "사본 확인 중",
};
const err = (e: unknown) => e instanceof Error ? e.message : "다시 시도해 주세요.";
export function Cameras({ pick, disabled }: { pick: (f: File) => void; disabled: boolean }) {
  return (
    <div className="field-cameras">
      {[true, false].map((camera) => (
        <label key={String(camera)}>
          {camera ? "사진 찍기" : "앨범에서 고르기"}
          <input
            type="file"
            accept="image/*"
            capture={camera ? "environment" : undefined}
            disabled={disabled}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) pick(f);
              e.target.value = "";
            }}
          />
        </label>
      ))}
    </div>
  );
}
export function VisitReportPanel(
  { id, data, owner, state }: { id: string; data: ReportInfo; owner: boolean; state: string },
) {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [next, setNext] = useState<NextVisit>();
  async function start(amend?: number) {
    setBusy(true);
    setError("");
    try {
      await send("visits/" + id + "/check/start", "POST", { amend });
      await refresh();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }
  const editable = data.check && !data.check.frozen &&
    (["scheduled", "postponed"].includes(state) || state === "done" && owner);
  return (
    <section className="field-report">
      <h2>방문 점검·보고서</h2>
      {!data.check && ["scheduled", "postponed"].includes(state) && (
        <button
          disabled={busy}
          onClick={() => void start()}
        >
          점검 시작
        </button>
      )}
      {editable && data.check && (
        <Editor
          id={id}
          data={data}
          initial={data.check}
          completed={state === "done"}
          finished={setNext}
        />
      )}
      {next && <NextAppointment next={next} />}
      {!data.history.length && state === "done" && <p>점검 도입 전 완료한 방문입니다.</p>}
      {data.history.map((r, n) => (
        <section key={r.id}>
          <h3>보고서 {r.rev}판</h3>
          {r.purged
            ? (
              <p>
                보관 기간
                만료{data.drive.some((c) => c.reportId === r.id && c.errorClass === "retention_stored") &&
                  " · 보관 만료 — 드라이브에서 직접 삭제"}
              </p>
            )
            : (
              <>
                {r.hash && (
                  <>
                    <a href={"/api/erp/visit-reports/" + r.id + "/pdf"} target="_blank" rel="noreferrer">
                      PDF 미리보기
                    </a>{" "}
                    · <a href={"/api/erp/visit-reports/" + r.id + "/pdf?download=1"} download>내려받기</a>
                  </>
                )}
                <p>
                  {data.drive.some((c) => c.reportId === r.id)
                    ? data.drive.filter((c) =>
                      c.reportId === r.id
                    ).map((
                      c,
                    ) => ({
                      stored: "사본 저장됨",
                      review: "사본 확인 필요",
                      paused: "사본 확인 필요",
                      uploading: "사본 확인 중",
                      pending: "사본 대기",
                    }[c.state]))
                      .join(" · ")
                    : "ERP 보관"}
                </p>
                {n === 0 && data.check?.frozen && owner && (
                  <button
                    disabled={busy}
                    onClick={() => void start(r.rev)}
                  >
                    새 판으로 정정
                  </button>
                )}
                {n === 0 && data.check?.frozen && r.hash && <SendForm key={r.id} id={r.id} data={data} />}
                {data.approvals.filter((a) => a.reportId === r.id).map((a) => (
                  <p key={a.id}>
                    {a.state==="pending"&&(owner||a.requestedByMe)&&<button disabled={busy} onClick={async()=>{
                      if(!confirm("보고서 발송 요청을 철회할까요?"))return;
                      setBusy(true);try{await send("report-approvals/"+a.id+"/withdraw","POST",{});await refresh();}catch(e){setError(err(e));}finally{setBusy(false);}
                    }}>발송 요청 철회</button>}
                    {owner
                      ? <ErpLink href={"/erp/report-approvals/" + a.id}>발송 결재</ErpLink>
                      : "발송 결재"} · {a.result
                      ? (a.result === "review" && a.mode === "manual"
                        ? "수동 전달 확인 필요"
                        : modes[a.result])
                      : a.state === "pending"
                      ? "승인 대기"
                      : modes[a.state]}
                    {a.mode === "manual" && a.result === "pending" && (
                      <>
                        <span>· 승인된 수신처 {data.manual.find((m) => m.id === a.id)?.recipient}</span>{" "}
                        <a href={"/api/erp/visit-reports/" + r.id + "/pdf?download=1"} download>
                          승인된 PDF 내려받기
                        </a>
                        <button
                          disabled={busy}
                          onClick={async () => {
                            if (!confirm("승인된 PDF를 수신자에게 전달했습니까?")) return;
                            setBusy(true);
                            try {
                              await send("report-approvals/" + a.id + "/manual", "POST");
                              await refresh();
                            } catch (e) {
                              setError(err(e));
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          수동 전달 기록
                        </button>
                      </>
                    )}
                  </p>
                ))}
              </>
            )}
        </section>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
function Editor(
  { id, data, initial, completed, finished }: {
    id: string;
    data: ReportInfo;
    initial: Draft;
    completed: boolean;
    finished: (n: NextVisit) => void;
  },
) {
  const send = useWorkspaceRequest(), refresh = useRefresh(), base = "visits/" + id + "/check";
  const [d, set] = useState(initial),
    [dirty, setDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [message, msg] = useState(""),
    [conflict, setConflict] = useState<Draft>();
  const [queue, setQueue] = useState<Pending[]>([]),
    [saveKey, saveId] = useState(() => crypto.randomUUID()),
    [finishKey, finishId] = useState(() => crypto.randomUUID());
  const [actual, date] = useState(completed ? (data.actualOn ?? data.today) : data.today),
    [reason, note] = useState(""),
    [connection, select] = useState("");
  const settings = useErpQuery<
    {
      accounts: {
        id: string;
        label: string;
        folderName: string;
        state: string;
        errorClass?: string | null;
      }[];
    }
  >("drive/connections");
  useDirty(dirty || queue.length > 0);
  function edit(patch: Partial<Draft>) {
    set((v) => ({ ...v, ...patch }));
    setDirty(true);
    saveId(crypto.randomUUID());
    finishId(crypto.randomUUID());
  }
  async function save() {
    const body: CheckInput = {
      items: d.items.map(({ id, answers }) => ({ id, answers })),
      version: d.version,
      key: saveKey,
      included: d.included,
      excluded: d.excluded,
      internalNote: d.internalNote,
      customerNote: d.customerNote,
      nextAdvice: d.nextAdvice,
      noPhotoReason: d.noPhotoReason,
      generalReason: d.generalReason,
    };
    const saved = await send<Draft>(base, "PATCH", body);
    set(saved);
    setDirty(false);
    return saved;
  }
  async function run(complete: boolean) {
    if (busy) return;
    setBusy(true);
    msg("");
    try {
      if (complete && queue.length) throw Error("대기 중인 사진을 전송하거나 제외 사유를 남겨 주세요.");
      const saved = dirty ? await save() : d;
      if (complete) {
        const result = await send<{ next: NextVisit }>(base + "/finish", "POST", {
          version: saved.version,
          key: finishKey,
          actualOn: actual,
          reason,
          connectionId: connection || null,
        });
        finished(result.next);
      }
      await refresh();
    } catch (e) {
      msg(err(e));
      if (e instanceof ErpError && e.status === 409) {
        const info = await send<ReportInfo>(base);
        if (info.check && info.check.version !== d.version) setConflict(info.check);
      }
    } finally {
      setBusy(false);
    }
  }
  function patch(key: string, update: Partial<Pending>) {
    setQueue((q) => q.map((p) => p.meta.key === key ? { ...p, ...update } : p));
  }
  async function upload(p: Pending) {
    if (busy) return;
    setBusy(true);
    try {
      const bytes = p.bytes ?? await preparePhoto(p.file);
      patch(p.meta.key, { bytes });
      const row = await send<{ id: string }>("visits/" + id + "/photos", "POST", { meta: p.meta, ...bytes });
      if (p.meta.include) edit({ included: Array.from(new Set([...d.included, row.id])) });
      setQueue((q) => q.filter((v) => v.meta.key !== p.meta.key));
      await refresh();
    } catch (e) {
      patch(p.meta.key, { message: err(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="visit-form">
      {d.items.some((i) => !i.id) && (
        <ErpLink href={"/erp/sites/" + data.siteId}>
          현장 관리 대상 등록
        </ErpLink>
      )}
      <p role="status">
        {dirty ? "미전송 변경 있음" : "저장됨"} · {d.version}판 ·{" "}
        {new Date(d.savedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
      </p>
      <fieldset disabled={busy}>
        <legend>대상별 점검</legend>
        {d.items.map((item, n) => (
          <details key={item.id ?? "site"} open={d.items.length === 1 || undefined}>
            <summary>{item.name} · {item.quantity} · {item.location ?? "위치 미등록"}</summary>
            {Object.entries(checks).map(([k, label]) => {
              const key = k as keyof typeof checks, a = item.answers[key];
              function change(value: Partial<typeof a>) {
                edit({
                  items: d.items.map((i, j) =>
                    j === n ? { ...i, answers: { ...i.answers, [key]: { ...a, ...value } } } : i
                  ),
                });
              }
              return (
                <div key={key}>
                  <label>
                    {label}
                    <select
                      value={a.result}
                      onChange={(e) => change({ result: e.target.value as typeof a.result })}
                    >
                      {Object.entries(results).map(([v, t]) => <option value={v} key={v}>{t}</option>)}
                    </select>
                  </label>
                  <label>
                    {label} 사유·관찰<input
                      maxLength={200}
                      value={a.reason}
                      onChange={(e) => change({ reason: e.target.value })}
                    />
                    <small>고객 보고서에 표시됩니다.</small>
                  </label>
                </div>
              );
            })}
          </details>
        ))}
      </fieldset>
      <fieldset disabled={busy}>
        <legend>방문 기록</legend>
        {([
          ["generalReason", "현장 전체 점검 사유"],
          ["internalNote", "내부 메모"],
          ["customerNote", "고객용 조치"],
          ["nextAdvice", "다음 관리 안내"],
          ["noPhotoReason", "사진이 없는 이유"],
        ] as const).filter(([key]) => key !== "generalReason" || d.items.some((i) => !i.id)).map((
          [k, label],
        ) => (
          <label key={k}>
            {label}
            <textarea value={d[k]} onChange={(e) => edit({ [k]: e.target.value })} />
          </label>
        ))}
      </fieldset>
      <h3>현장 사진</h3>
      {data.photoEnabled
        ? (
          <Cameras
            disabled={busy || new Set([...queue.filter(p => !p.message).map(p => p.meta.key),
              ...data.photos.filter(p => !p.releasedAt && !d.excluded.some(e => e.key === p.key)).map(p => p.key)]).size >= 8}
            pick={(file) =>
              setQueue(
                (q) => [...q, {
                  file,
                  meta: {
                    key: crypto.randomUUID(),
                    itemId: null,
                    stage: "after",
                    caption: "",
                    include: false,
                  },
                  exclude: "",
                }],
              )}
          />
        )
        : <p>사진 업로드 꺼짐</p>}
      {queue.map((p) => (
        <fieldset key={p.meta.key} disabled={busy}>
          <legend>미전송 사진</legend>
          <label>
            대상<select
              value={p.meta.itemId ?? ""}
              disabled={!!p.bytes || p.retry}
              onChange={(e) => patch(p.meta.key, { meta: { ...p.meta, itemId: e.target.value || null } })}
            >
              <option value="">현장 전체</option>
              {d.items.filter((i) => i.id).map((i) => <option key={i.id} value={i.id!}>{i.name}</option>)}
            </select>
          </label>
          <label>
            촬영 구분<select
              disabled={!!p.bytes || p.retry}
              value={p.meta.stage}
              onChange={(e) =>
                patch(p.meta.key, { meta: { ...p.meta, stage: e.target.value as PhotoMeta["stage"] } })}
            >
              <option value="before">작업 전</option>
              <option value="after">작업 후</option>
            </select>
          </label>
          <label>
            사진 설명<input
              disabled={!!p.bytes || p.retry}
              maxLength={150}
              value={p.meta.caption}
              onChange={(e) => patch(p.meta.key, { meta: { ...p.meta, caption: e.target.value } })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              disabled={!!p.bytes || p.retry}
              checked={p.meta.include}
              onChange={(e) => patch(p.meta.key, { meta: { ...p.meta, include: e.target.checked } })}
            />고객 보고서에 포함
          </label>
          {p.message && <p role="alert">{p.message}</p>}
          <button onClick={() => void upload(p)}>{p.message ? "다시 전송" : "사진 전송"}</button>
          <label>
            제외 사유<input
              value={p.exclude}
              onChange={(e) => patch(p.meta.key, { exclude: e.target.value })}
            />
            <small>고객 보고서에 표시됩니다.</small>
          </label>
          <button
            disabled={!p.exclude.trim()}
            onClick={() => {
              edit({ excluded: [...d.excluded, { key: p.meta.key, reason: p.exclude }] });
              setQueue((q) => q.filter((v) => v !== p));
            }}
          >
            사진 제외
          </button>
        </fieldset>
      ))}
      {data.photos.filter((p) => p.state === "ready").map((p) => (
        <label key={p.id}>
          <img
            loading="lazy"
            src={"/api/erp/visits/" + id + "/photos/" + p.id + "?small=1"}
            alt={p.caption || "현장 사진"}
            width="100"
          />
          <span>저장됨 · {p.stage === "before" ? "작업 전" : "작업 후"} {p.caption}</span>
          <input
            type="checkbox"
            checked={d.included.includes(p.id)}
            disabled={busy}
            onChange={(e) =>
              edit({
                included: e.target.checked ? [...d.included, p.id] : d.included.filter((x) => x !== p.id),
              })}
          />고객 보고서에 포함
        </label>
      ))}
      {data.photos.filter((p) =>
        p.state === "reserved" && !d.excluded.some((x) => x.key === p.key) &&
        !queue.some((x) => x.meta.key === p.key)
      ).map((p) => (
        <fieldset key={p.key} disabled={busy}>
          <legend>미전송 예약</legend>
          <label>같은 사진을 다시 선택<input type="file" accept="image/*" onChange={e => {
            const file = e.target.files?.[0];
            if (file) setQueue(q => [...q, { file, retry: true, exclude: "",
              meta: { key: p.key, itemId: p.itemId, stage: p.stage, caption: p.caption, include: p.include } }]);
          }} /></label>
          <label>제외 사유<input
            onBlur={(e) => {
              if (e.target.value.trim()) {
                edit({
                  excluded: [...d.excluded, { key: p.key, reason: e.target.value }],
                });
              }
            }}
          />
          <small>고객 보고서에 표시됩니다.</small>
          </label>
        </fieldset>
      ))}
      <button disabled={busy || !!conflict} onClick={() => void run(false)}>점검 임시 저장</button>
      <label>
        실제 방문일<input
          type="date"
          max={data.today}
          disabled={completed || busy}
          value={actual}
          onChange={(e) => {
            date(e.target.value);
            finishId(crypto.randomUUID());
          }}
        />
      </label>
      {(completed || actual !== data.today) && (
        <label>
          {completed ? "정정 사유" : "늦게 입력한 사유"}
          <input
            value={reason}
            onChange={(e) => {
              note(e.target.value);
              finishId(crypto.randomUUID());
            }}
          />
        </label>
      )}
      <label>
        드라이브 사본<select
          value={connection}
          onChange={(e) => {
            select(e.target.value);
            finishId(crypto.randomUUID());
          }}
        >
          <option value="">ERP 보관</option>
          {settings.data?.accounts?.filter((a) => a.folderName && a.state === "active").map((a) => (
            <option key={a.id} value={a.id}>{a.label} · {a.folderName}</option>
          ))}
        </select>
      </label>
      <button disabled={busy || !!conflict || !!queue.length} onClick={() => void run(true)}>
        {completed ? "보고서 새 판 확정" : "점검 완료·보고서 만들기"}
      </button>
      {message && <p role="alert">{message}</p>}
      {conflict && (
        <section>
          <h3>서버에 저장된 {conflict.version}판</h3>
          <p>{conflict.customerNote} · {conflict.internalNote} · {conflict.nextAdvice}</p>
          {conflict.items.map((i) => (
            <p key={i.id ?? "site"}>
              {i.name} · {Object.values(i.answers).map((a) => results[a.result] + " " + a.reason).join(" / ")}
            </p>
          ))}
          <button
            onClick={() => {
              set(conflict);
              setDirty(false);
              setConflict(undefined);
            }}
          >
            서버 내용 사용
          </button>
          <button
            disabled={conflict.frozen}
            onClick={() => {
              edit({ version: conflict.version });
              setConflict(undefined);
            }}
          >
            내 변경을 다시 저장할 준비
          </button>
        </section>
      )}
    </div>
  );
}
function SendForm({ id, data }: { id: string; data: ReportInfo }) {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [sent, setSent] = useState<{ skipped: string }>(),
    [key, setKey] = useState(() => crypto.randomUUID());
  const [address,setAddress]=useState(""),[mode,setMode]=useState("manual"),[surveyReason,setSurveyReason]=useState("수신 주소와 전달 방식을 확인해 주세요.");
  useEffect(()=>{
    let live=true;setSurveyReason("설문 조건 확인 중");
    if(mode!=="smtp"||!address){setSurveyReason(mode==="manual"?"수동 전달은 PDF만 전달합니다.":"업무 수신 주소를 입력해 주세요.");return;}
    const timer=setTimeout(()=>{void send<{reason:string}>("visit-reports/"+id+"/survey-preview","POST",{address,mode}).then(r=>{if(live)setSurveyReason(r.reason);}).catch(()=>{if(live)setSurveyReason("설문 조건을 확인할 수 없습니다.");});},250);
    return ()=>{live=false;clearTimeout(timer);};
  },[address,mode,id,send]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    setSent(undefined);
    const includeSurvey = mode === "smtp" && !surveyReason && f.has("includeSurvey");
    try {
      const response=await send<{surveyReason?:string}>("visit-reports/" + id + "/send", "POST", {
        ...Object.fromEntries(f),
        key,
        verified: true,
        includeSurvey,
      });
      setKey(crypto.randomUUID());
      setSent({ skipped: response.surveyReason || (!includeSurvey ? surveyReason || "설문 링크를 선택하지 않았습니다." : "") });
      await refresh();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details>
      <summary>발송 결재 요청</summary>
      <form className="visit-form" onSubmit={submit} onChange={() => { setKey(crypto.randomUUID()); setSent(undefined); setError(""); }}>
        <label>
          현장 업무 수신 주소<input type="email" name="recipient" onChange={e=>setAddress(e.target.value)} list={"candidate-" + id} required />
        </label>
        <datalist id={"candidate-" + id}>
          {data.candidate && <option value={data.candidate}>서명 견적 수신 후보</option>}
        </datalist>
        <label>
          주소 확인 경로<input name="source" required maxLength={150} />
        </label>
        <label>
          회신 주소<input name="replyTo" type="email" required />
        </label>
        <label>
          제목<input name="subject" defaultValue="[심다] 현장 방문 보고서" required />
        </label>
        <label>
          전달 방식<select name="mode" onChange={e=>setMode(e.target.value)}>
            <option value="manual">PDF 수동 전달</option>
            {data.smtp && <option value="smtp">이메일</option>}
          </select>
        </label>
        <label>
          <input type="checkbox" required />현장 업무 수신처와 사진 제공 범위를 확인했습니다
        </label>
        {surveyReason?<p>{surveyReason}</p>:<label><input name="includeSurvey" type="checkbox" defaultChecked/>만족도 링크 포함 · 대표 승인 후 발송</label>}
        <button disabled={busy}>이 판의 발송 승인 요청</button>
        {sent && <div role="status"><p>승인 요청 접수</p>{sent.skipped && <p>설문 생략 사유 · {sent.skipped}</p>}</div>}
        {error && <p role="alert">{error}</p>}
      </form>
    </details>
  );
}
export function ReportApproval({ id }: { id: string }) {
  const base = "report-approvals/" + id,
    q = useErpQuery<Awaited<ReturnType<ReportSending["detail"]>>>(base),
    send = useWorkspaceRequest(),
    refresh = useRefresh();
  const [reason, set] = useState(""),
    [seen, check] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const a = q.data;
  async function decide(approve: boolean) {
    setBusy(true);
    try {
      await send(base + "/" + (approve ? "approve" : "reject"), "POST", {
        proof: a.proof,
        reason,
        reconfirmed: seen,
      });
      await refresh();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="field-report panel">
      <h1>방문 보고서 발송 결재</h1>
      <ErpLink href={"/erp/visits/" + a.visitId}>방문 열기</ErpLink>
      <p>{a.rev}판 · {a.mode === "smtp" ? "이메일" : "수동 전달"} · {a.includeSurvey?"방문 만족도 설문 포함 · 별점과 한 줄 의견":a.surveyReason||"설문 미포함"}</p>
      <a href={"/api/erp/visit-reports/" + a.reportId + "/pdf"} target="_blank" rel="noreferrer">
        결재 대상 PDF 보기
      </a>
      <p>수신 {a.recipient} · 확인 경로 {a.source}</p>
      <p>회신 {a.replyTo} · 제목 {a.subject}</p>
      {a.state === "pending"
        ? (
          <div className="visit-form">
            <label>
              <input type="checkbox" checked={seen} onChange={(e) => check(e.target.checked)} />이 판의 PDF와
              수신처를 다시 확인했습니다
            </label>
            <label>
              자기승인·반려 사유<input value={reason} onChange={(e) => set(e.target.value)} />
            </label>
            <button disabled={busy || !seen || a.self && !reason.trim()} onClick={() => void decide(true)}>
              발송 승인
            </button>
            <button disabled={busy || !seen || !reason.trim()} onClick={() => void decide(false)}>
              반려
            </button>
          </div>
        )
        : <p>{modes[a.delivery ?? a.state]} {a.reason}</p>}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
export function AssetPhoto({ id }: { id: string }) {
  const base = "assets/" + id + "/photos",
    q = useErpQuery<Pick<ReportInfo, "photos"> & { enabled: boolean }>(base),
    send = useWorkspaceRequest(),
    refresh = useRefresh();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [pending, setPending] = useState<{ file: File; key: string }>();
  useDirty(!!pending);
  if (visitsPreparing(q.error)) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const p = q.data.photos.find(p => p.state === "ready") ?? q.data.photos[0];
  async function upload(f: File, key: string) {
    setBusy(true);
    try {
      await send(base, "POST", {
        meta: { key, itemId: null, stage: "after", caption: "대표 사진", include: false },
        ...await preparePhoto(f),
      });
      setPending(undefined);
      setError("");
      await refresh();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="field-report">
      {p?.state === "ready"
        ? (
          <>
            <img src={"/api/erp/" + base + "/" + p.id + "?small=1"} alt="대상 대표 사진" width="100" />
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await send(base + "/" + p.id, "DELETE");
                  await refresh();
                } catch (e) {
                  setError(err(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              대표 사진 사용 종료
            </button>
          </>
        )
        : q.data.enabled
        ? (
          <>
            <Cameras
              disabled={busy}
              pick={(f) => {
                const key = p?.key ?? crypto.randomUUID();
                setPending({ file: f, key });
                void upload(f, key);
              }}
            />
            {pending && (
              <button
                disabled={busy}
                onClick={() => void upload(pending.file, pending.key)}
              >
                다시 전송
              </button>
            )}
          </>
        )
        : <p>사진 업로드 꺼짐</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
