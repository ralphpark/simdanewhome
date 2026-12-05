import { type FormEvent, useState } from "react";
import { channelLabels, requestLabels, requestStates } from "@shared/erp-requests";
import { visitLabels } from "@shared/erp-visits";
import type { ErpStaff } from "@shared/erp-schema";
import type { ServiceRequests } from "../../../server/erp/service-requests";
import type { VisitService } from "../../../server/erp/visits";
import type { Surveys } from "../../../server/erp/surveys";
import type { FieldPhotos } from "../../../server/erp/field-photos";
import { Breadcrumbs, Busy, Failure } from "./components";
import { ErpKanban } from "./ErpKanban";
import { ErpError, useErpQuery, useRefresh, useWorkspaceRequest, visitsPreparing } from "./api";
import { ErpLink, go, useDirty } from "./navigation";
import { Cameras } from "./VisitReports";
import { preparePhoto } from "./field-photo";
type Rows = Awaited<ReturnType<ServiceRequests["list"]>>;
type Options = Awaited<ReturnType<VisitService["options"]>>;
type Detail = Awaited<ReturnType<ServiceRequests["detail"]>>;
const base = "service-requests", home = "/erp/" + base;
const message = (e: unknown) => e instanceof Error ? e.message : "다시 시도해 주세요.";
const formatDate = (stamp: string) => new Date(stamp).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
function useCommand() {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [overlap, setOverlap] = useState("");
  async function run(path: string, body: unknown, success?: (id: string) => void) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await send<{ id: string }>(path, "POST", body);
      setOverlap("");
      await refresh();
      success?.(r.id);
    } catch (e) {
      setError(message(e));
      if (e instanceof ErpError && e.status === 409) {
        setOverlap(e.fields.overlapKey ?? "");
        await refresh();
      }
    } finally {
      setBusy(false);
    }
  }
  return { run, busy, error, overlap };
}
export function UrgentRequests() {
  const q = useErpQuery<Rows>(base + "?urgent=1");
  if (visitsPreparing(q.error) || q.data?.length === 0) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  return (
    <section className="panel">
      <h2>긴급 고객 요청 {q.data.length}건</h2>
      {q.data.map((r) => (
        <p key={r.id}>
          <ErpLink href={home + "/" + r.id}>{r.site} · {requestLabels[r.state]}</ErpLink>
        </p>
      ))}
    </section>
  );
}
export function RequestsBoard() {
  const q = useErpQuery<Rows>(base), [stage, select] = useState<typeof requestStates[number]>("received");
  return (
    <div className="visit-page">
      <Breadcrumbs links={[{ text: "현장 일정", href: "/erp/visits" }, { text: "고객 요청" }]} />
      <header>
        <h1>현장 요청함</h1>
        <ErpLink href={home + "/new"}>요청 접수</ErpLink>
        <a href={"/api/erp/" + base + "/export.csv?state=" + stage}>{requestLabels[stage]} CSV</a>
      </header>
      <ErpKanban
        noun="고객 요청"
        stages={requestStates}
        labels={requestLabels}
        selected={stage}
        select={select}
        rows={(q.data ?? []).map((r) => ({ ...r, stage: r.state }))}
        moves={() => []}
        onMove={() => {}}
        loading={q.isLoading}
        error={q.error}
        retry={q.refetch}
        render={(r) => (
          <>
            <ErpLink href={home + "/" + r.id}>{r.site} · {channelLabels[r.channel]} 접수</ErpLink>
            <p>{r.priority === "urgent" && "긴급 · "}{r.staff} · {formatDate(r.receivedAt)}</p>
          </>
        )}
      />
    </div>
  );
}
export function RequestNew({ me }: { me: ErpStaff }) {
  const opts = useErpQuery<Options>("visits/options"),
    [channel, setChannel] = useState<keyof typeof channelLabels>(
      new URLSearchParams(location.search).has("source") ? "web" : "phone",
    ),
    cmd = useCommand(),
    [key] = useState(() => crypto.randomUUID());
  const previous = new URLSearchParams(location.search).get("previous"),
    old = useErpQuery<Detail>(base + "/" + previous, !!previous),
    sources = useErpQuery<Awaited<ReturnType<ServiceRequests["sources"]>>>(
      base + "/sources",
      !previous && channel === "web",
    );
  if (opts.error || old.error) {
    return (
      <Failure
        error={opts.error ?? old.error}
        retry={() => {
          void opts.refetch();
          if (previous) void old.refetch();
        }}
      />
    );
  }
  if (!opts.data || previous && !old.data) return <Busy />;
  const options = opts.data;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget), site = options.sites.find((s) => s.id === f.get("site"));
    if (!site) return;
    const [sourceKind, sourceId] = String(f.get("source") ?? "").split("/");
    void cmd.run(base, {
      key,
      siteId: site.id,
      clientId: site.clientId,
      assignedTo: f.get("assigned"),
      body: f.get("body"),
      priority: f.get("priority"),
      channel,
      ...(previous ? { previousId: previous } : sourceId ? { sourceKind, sourceId } : {}),
    }, (id) => go(home + "/" + id));
  }
  return (
    <article className="panel visit-page">
      <Breadcrumbs links={[{ text: "현장 요청함", href: home }, { text: previous ? "재접수" : "요청 접수" }]} />
      <h1>{previous ? "요청 재접수" : "고객 요청 접수"}</h1>
      <form className="visit-form" onSubmit={submit}>
        <label>
          거래처 · 현장<select
            name="site"
            defaultValue={old.data?.r.siteId ?? new URLSearchParams(location.search).get("site") ?? ""}
            required
          >
            <option value="">선택</option>
            {options.sites.filter((s) => !previous || s.id === old.data?.r.siteId).map((s) => (
              <option key={s.id} value={s.id}>{s.client} · {s.name}</option>
            ))}
          </select>
        </label>
        <label>
          담당<select name="assigned" defaultValue={me.id}>
            {options.staff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label>
          접수 경로<select value={channel} onChange={(e) => setChannel(e.target.value as typeof channel)}>
            {Object.entries(channelLabels).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        {channel === "web" && !previous && (
          <label>
            홈페이지 원 문의<select
              required
              name="source"
              key={sources.data?.length}
              defaultValue={new URLSearchParams(location.search).get("source") ?? ""}
            >
              <option value="">문의 선택</option>
              {sources.data?.map((s) => (
                <option key={s.kind + s.id} value={s.kind + "/" + s.id}>{s.title}</option>
              ))}
            </select>
            {sources.error
              ? <Failure error={sources.error} retry={sources.refetch} />
              : sources.isLoading
              ? <Busy />
              : !sources.data?.length
              ? "옮길 문의가 없습니다."
              : null}
          </label>
        )}
        <label>
          내용<textarea name="body" maxLength={2000} required />
        </label>
        <label>
          긴급도<select name="priority">
            <option value="normal">일반</option>
            <option value="urgent">긴급</option>
          </select>
        </label>
        <button disabled={cmd.busy}>접수</button>
        {cmd.error && <p role="alert">{cmd.error}</p>}
      </form>
    </article>
  );
}
function RequestPhotos({ id, closed }: { id: string; closed: boolean }) {
  const path = base + "/" + id + "/photos",
    q = useErpQuery<Awaited<ReturnType<FieldPhotos["inspect"]>>>(path),
    send = useWorkspaceRequest(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [pending, setPending] = useState<{ key: string; file: File }>();
  useDirty(!!pending);
  async function upload(p: NonNullable<typeof pending>) {
    setPending(p);
    setBusy(true);
    try {
      await send(path, "POST", {
        meta: { key: p.key, itemId: null, stage: "before", caption: "요청 사진", include: false },
        ...await preparePhoto(p.file),
      });
      setPending(undefined);
      setError("");
      await q.refetch();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const ready = q.data.photos.filter((p) => p.state === "ready");
  return (
    <section className="field-report">
      <h2>요청 사진 {ready.length}/3</h2>
      {ready.map((p, i) => (
        <a href={"/api/erp/" + path + "/" + p.id} key={p.id} target="_blank" rel="noreferrer">
          <img width="100" alt={"요청 사진 " + (i + 1)} src={"/api/erp/" + path + "/" + p.id + "?small=1"} />
        </a>
      ))}
      {!closed && ready.length < 3 && (q.data.enabled
        ? (
          <Cameras
            disabled={busy || !!pending}
            pick={(file) => void upload({ file, key: crypto.randomUUID() })}
          />
        )
        : <p>사진 업로드 꺼짐</p>)}
      {pending && !busy && (
        <>
          <button onClick={() => void upload(pending)}>전송 재시도</button>
          <button
            onClick={() => setPending(undefined)}
          >
            선택 취소
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
export function RequestRecord({ id }: { id: string }) {
  const path = base + "/" + id,
    q = useErpQuery<Detail>(path),
    cmd = useCommand(),
    [key, setKey] = useState(() => crypto.randomUUID());
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const { r, site, history, options, owner, editable } = q.data;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget), body = Object.fromEntries(f);
    void cmd.run(path, {
      ...body,
      version: r.version,
      ...(body.action === "schedule" &&
        {
          key,
          startsAt: body.startsAt || null,
          endsAt: body.endsAt || null,
          ...(cmd.overlap && { overlapKey: cmd.overlap }),
        }),
    }, body.action === "schedule" ? () => setKey(crypto.randomUUID()) : undefined);
  }
  return (
    <article className="record-page visit-page">
      <Breadcrumbs links={[{ text: "현장 요청함", href: home }, { text: site.name }]} />
      <header>
        <h1>{site.name} 고객 요청</h1>
        <strong>{r.priority === "urgent" && "긴급 · "}{requestLabels[r.state]}</strong>
      </header>
      <section className="panel">
        <p>{site.client} · {channelLabels[r.channel]} · {formatDate(r.receivedAt)}</p>
        <p>접수 직원 {q.data.names[r.createdBy]} · 담당 {q.data.names[r.assignedTo]}</p>
        <p>{r.body ?? "본문 보관 만료"}</p>
        {r.previousId && <ErpLink href={home + "/" + r.previousId}>이전 요청</ErpLink>}
        {history.map((v) => (
          <p key={v.id}>
            <ErpLink href={"/erp/visits/" + v.id}>
              {v.day ?? "날짜 미정"} · {visitLabels[v.state]}
              {v.released && " · 이전 연결"}
            </ErpLink>
          </p>
        ))}
        {r.result && <p>처리 결과 · {r.result}</p>}
        {r.remoteReason && <p>비방문 처리 사유 · {r.remoteReason}</p>}
        {r.replySummary && (
          <p>
            {channelLabels[r.channel]} 회신 · {formatDate(r.repliedAt!)} · {q.data.names[r.repliedBy!]} ·{" "}
            {r.replySummary}
          </p>
        )}
        {r.closeReason && <p>종결 사유 · {r.closeReason}</p>}
      </section>
      <RequestPhotos id={id} closed={r.state === "closed" || !editable} />
      {editable && r.state === "received" && (
        <section className="panel">
          <h2>방문 잡기</h2>
          {!!options.length && (
            <form className="visit-form" onSubmit={submit}>
              <input type="hidden" name="action" value="link" />
              <label>
                같은 현장의 열린 방문<select name="visitId" required>
                  {options.map((v) => (
                    <option key={v.id} value={v.id}>{v.day ?? "날짜 미정"} · {v.time ?? "시간 미정"}</option>
                  ))}
                </select>
              </label>
              <button disabled={cmd.busy}>방문 연결</button>
            </form>
          )}
          <form className="visit-form" onSubmit={submit}>
            <input type="hidden" name="action" value="schedule" />
            <label>
              새 방문 날짜<input type="date" name="date" required />
            </label>
            <label>
              시작<input type="time" name="startsAt" />
            </label>
            <label>
              종료<input type="time" name="endsAt" />
            </label>
            {cmd.overlap && (
              <label>
                겹침 수락 사유<input name="overlapReason" required />
              </label>
            )}
            <button disabled={cmd.busy}>새 방문 등록</button>
          </form>
        </section>
      )}
      {editable && (r.state === "received" || r.state === "scheduled") && (
        <form className="panel visit-form" onSubmit={submit}>
          <input type="hidden" name="action" value="resolve" />
          <label>
            요청 처리 결과<textarea name="result" maxLength={1500} required />
          </label>
          {r.state === "received" && (
            <label>
              방문 없이 처리한 사유<input name="remoteReason" required maxLength={500} />
            </label>
          )}
          <button disabled={cmd.busy}>처리 완료</button>
        </form>
      )}
      {editable && r.state === "resolved" && (
        <form className="panel visit-form" onSubmit={submit}>
          <input type="hidden" name="action" value="close" />
          <input type="hidden" name="replyVia" value={r.channel} />
          <label>
            {channelLabels[r.channel]} 회신 요약<input name="replySummary" required maxLength={500} />
          </label>
          <button disabled={cmd.busy}>회신 기록 후 종결</button>
        </form>
      )}
      {owner && r.state !== "closed" && (
        <details>
          <summary>회신 불가 또는 철회</summary>
          <form className="visit-form" onSubmit={submit}>
            <input type="hidden" name="action" value="exception" />
            <label>
              대표 종결 사유<input name="reason" required maxLength={500} />
            </label>
            <button disabled={cmd.busy}>사유 기록 후 종결</button>
          </form>
        </details>
      )}
      {r.state === "closed" && <ErpLink href={home + "/new?previous=" + id}>재접수</ErpLink>}
      {cmd.error && <p role="alert">{cmd.error}</p>}
    </article>
  );
}
const surveyStates = {
  reserved: "승인 대기",
  released: "예약 해제",
  open: "초대",
  answered: "응답 완료",
  revoked: "회수",
  expired: "만료",
};
export function SurveyResults({ id }: { id?: string }) {
  const [action, setAction] = useState("record");
  const q = useErpQuery<Awaited<ReturnType<Surveys["dashboard"]>>>("surveys" + (id ? "/" + id : "")),
    opts = useErpQuery<Options>("visits/options", !id),
    cmd = useCommand();
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const d = q.data;
  const manage = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void cmd.run("surveys/manage", Object.fromEntries(new FormData(e.currentTarget)));
  };
  return (
    <article className="visit-page">
      <Breadcrumbs
        links={[{ text: "현장 일정", href: "/erp/visits" }, { text: "설문 결과", href: "/erp/surveys" }]}
      />
      <h1>방문 만족도</h1>
      {!id && <a href="/api/erp/surveys/export.csv">설문 집계 CSV</a>}
      <p>
        응답 {d.responses}건 · 평균 {d.average === null ? "응답 없음" : d.average.toFixed(1) + "점"}{" "}
        · 메일 접수 미확인 {d.unconfirmed}건
      </p>
      {!d.rows.length && <p>등록된 초대가 없습니다.</p>}
      {d.rows.map((s) => (
        <section className="panel" key={s.id}>
          <ErpLink href={"/erp/surveys/" + s.id}>{s.site} · {s.day} · {surveyStates[s.state]}</ErpLink>
          {id && (
            <>
              <p>{s.score && s.score + "점"} {s.comment}</p>
              <ErpLink href={"/erp/visits/" + s.visitId}>방문 상세</ErpLink>
              {s.state === "open" && (
                <button
                  disabled={cmd.busy}
                  onClick={() => void cmd.run("surveys/manage", { action: "revoke", id: s.id })}
                >
                  설문 링크 회수
                </button>
              )}
            </>
          )}
        </section>
      ))}
      {!id && (
        <section className="panel">
          <h2>현장별 수신 거부</h2>
          {!d.enabled && <p>설문 기능이 꺼져 있습니다.</p>}
          <form className="visit-form" onSubmit={manage}>
            <label>
              처리<select name="action" value={action} onChange={(e) => setAction(e.target.value)}>
                <option value="record">수신 거부 등록</option>
                <option value="release">수신 거부 해제</option>
              </select>
            </label>
            <label>
              현장<select name="siteId" required>
                <option value="">선택</option>
                {opts.data?.sites.map((s) => <option key={s.id} value={s.id}>{s.client} · {s.name}</option>)}
              </select>
            </label>
            <label>
              수신 주소<input name="address" type="email" required />
            </label>
            {action === "release" && (
              <label>
                해제 근거<input required name="reason" maxLength={500} />
              </label>
            )}
            <button disabled={cmd.busy || !d.enabled}>
              {action === "record" ? "수신 거부 등록" : "수신 거부 해제"}
            </button>
          </form>
          {d.optOuts.map((o) => (
            <p key={o.id}>{o.site} · 거부 등록 {formatDate(o.recorded)} · 지문 {o.fingerprint}</p>
          ))}
        </section>
      )}
      {cmd.error && <p role="alert">{cmd.error}</p>}
    </article>
  );
}

export function VisitRequests({ id }: { id: string }) {
  const q = useErpQuery<Awaited<ReturnType<ServiceRequests["forVisit"]>>>("visits/" + id + "/service-requests");
  if (visitsPreparing(q.error)) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  if (!q.data.length) return null;
  return (
    <section className="panel">
      <h2>연결한 고객 요청</h2>
      {q.data.map((r) => (
        <p key={r.id}>
          <ErpLink href={home + "/" + r.id}>
            {channelLabels[r.channel]} · {requestLabels[r.state]}
            {r.releasedAt && " · 이전 연결"}
          </ErpLink>
        </p>
      ))}
    </section>
  );
}
