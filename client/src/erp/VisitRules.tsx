import { type FormEvent, useState } from "react";
import { Busy, Failure } from "./components";
import { ErpLink } from "./navigation";
import { visitsPreparing, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import type { VisitGeneration } from "../../../server/erp/visit-generation";
import { visitLabels } from "@shared/erp-visits";
import type { RuleInput } from "@shared/erp-visit-rules";

type Info = Awaited<ReturnType<VisitGeneration["info"]>>;
type Preview = Awaited<ReturnType<VisitGeneration["preview"]>>;
export type NextVisit = Awaited<ReturnType<VisitGeneration["afterComplete"]>>;
const cadences = { weekly: "주 1회", biweekly: "격주", "monthly-nth": "매월 지정 주차", manual: "비정기" };
const actions = {
  create: "생성",
  move: "일정·담당 변경",
  restore: "취소 회차 복구",
  cancel: "취소",
  review: "대조 필요",
};
const wk = ["월", "화", "수", "목", "금", "토", "일"];
const weekNumbers = [[1, "첫째"], [2, "둘째"], [3, "셋째"], [4, "넷째"], [-1, "마지막"]] as const;
export function NextAppointment({ next }: { next: NextVisit }) {
  return (
    <p role="status">
      {next.message}
      {next.day && " · "}
      {next.id ? <ErpLink href={"/erp/visits/" + next.id}>{next.day}</ErpLink> : next.day}
    </p>
  );
}
export function ContractVisitRules({ id, owner }: { id: string; owner: boolean }) {
  const base = "contracts/" + id + "/visit-rule", q = useErpQuery<Info>(base);
  if (visitsPreparing(q.error)) return <p>정기 방문 규칙 준비 중입니다.</p>;
  return (
    <section>
      <h2>정기 방문 규칙</h2>
      {q.isPending
        ? <Busy />
        : q.error
        ? <Failure error={q.error} retry={q.refetch} />
        : <RuleForm key={id + "/" + q.data.rule?.id} base={base} d={q.data} owner={owner} />}
    </section>
  );
}
function RuleForm({ base, d, owner }: { base: string; d: Info; owner: boolean }) {
  const prior = d.rule, s = d.suggestion, send = useWorkspaceRequest(), refresh = useRefresh();
  const [kind, setKind] = useState(prior?.cadence ?? s?.cadence ?? ""),
    [twice, setTwice] = useState(prior ? !!prior.secondN : !!s?.secondN);
  const [review, setReview] = useState<{ rule: RuleInput; preview: Preview }>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>();
  const [keep, setKeep] = useState(""), [reason, setReason] = useState("");
  const firstDate = [d.today, d.startOn, d.signedOn, prior?.validFrom ?? ""].sort().at(-1);
  const named = (id: string) => d.people.find((x) => x.id === id)?.name ?? "비활성 직원";
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const f = new FormData(e.currentTarget),
      val = (k: string) => String(f.get(k) ?? ""),
      num = (k: string) => val(k) ? Number(val(k)) : null;
    setError(null);
    setBusy(true);
    try {
      if (review) {
        await send(base + "/confirm", "POST", { rule: review.rule, preview: review.preview.preview });
        setReview(undefined);
        await refresh();
      } else {
        const rule = {
          cadence: kind,
          validFrom: val("validFrom"),
          assignedTo: val("assignedTo") || prior?.assignedTo || d.manager,
          weekday: num("weekday"),
          firstN: num("firstN"),
          secondN: num("secondN"),
          secondWeekday: num("secondWeekday"),
          anchorWeek: val("anchorWeek") || null,
          startsAt: val("startsAt") || null,
          endsAt: val("endsAt") || null,
        } as RuleInput;
        setReview({ rule, preview: await send<Preview>(base + "/preview", "POST", rule) });
      }
    } catch (e) {
      setError(e);
      setReview(undefined);
    } finally {
      setBusy(false);
    }
  }
  function weekdays(name: string, current: number | null | undefined) {
    return (
      <select name={name} required defaultValue={current ?? ""}>
        <option value="">선택</option>
        {wk.map((w, i) => <option key={w} value={i + 1}>{w}요일</option>)}
      </select>
    );
  }
  function ordinal(name: string, current: number | null | undefined) {
    return (
      <select name={name} required defaultValue={current ?? ""}>
        <option value="">선택</option>
        {weekNumbers.map(([n, s]) => <option key={n} value={n}>{s}</option>)}
      </select>
    );
  }
  return (
    <>
      <dl>
        <dt>서명한 방문 주기</dt>
        <dd>{d.source}</dd>
        <dt>현장 선택값</dt>
        <dd>{d.site ?? "현장 미지정"} · {d.siteCycle ?? "미등록"}</dd>
        <dt>계약 기간</dt>
        <dd>{d.startOn} ~ {d.endOn}{d.stopOn && " · 중단 " + d.stopOn}</dd>
        <dt>계약 담당</dt>
        <dd>{named(d.manager)}</dd>
      </dl>
      <NextAppointment next={d.next} />
      {d.rule && (
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await send(base + "/fill", "POST", {});
              await refresh();
            } catch (e) {
              setError(e);
            } finally {
              setBusy(false);
            }
          }}
        >
          방문 일정 다시 계산
        </button>
      )}
      {d.history.length > 0 && (
        <details>
          <summary>확정 이력 {d.history.length}건</summary>
          {d.history.map((r) => <p key={r.rev}>{r.rev}판 · {r.from}부터 {r.until && r.until + " 전까지"}</p>)}
        </details>
      )}
      {d.site
        ? (
          <form className="visit-form" onSubmit={submit} onChange={() => setReview(undefined)}>
            <label>
              반복 주기<select value={kind} required onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="">담당자 선택</option>
                {Object.entries(cadences).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            {kind && kind !== "manual" && (
              <>
                <label>요일{weekdays("weekday", prior?.weekday)}</label>
                {kind === "biweekly" && (
                  <label>
                    기준 주 월요일<input
                      type="date"
                      name="anchorWeek"
                      defaultValue={prior?.anchorWeek ?? ""}
                      required
                    />
                  </label>
                )}
                {kind === "monthly-nth" && (
                  <>
                    <label>첫 회차 주차{ordinal("firstN", prior?.firstN ?? s?.firstN)}</label>
                    <label>
                      <input type="checkbox" checked={twice} onChange={(e) => setTwice(e.target.checked)} />월
                      2회
                    </label>
                    {twice && (
                      <>
                        <label>둘째 회차 주차{ordinal("secondN", prior?.secondN ?? s?.secondN)}</label>
                        <label>둘째 회차 요일{weekdays("secondWeekday", prior?.secondWeekday)}</label>
                      </>
                    )}
                  </>
                )}
                <label>
                  시작 시각<input type="time" name="startsAt" defaultValue={prior?.startsAt?.slice(0, 5)} />
                </label>
                <label>
                  종료 시각<input type="time" name="endsAt" defaultValue={prior?.endsAt?.slice(0, 5)} />
                </label>
              </>
            )}
            <label>
              적용 시작일<input
                name="validFrom"
                type="date"
                min={firstDate}
                defaultValue={firstDate}
                required
              />
            </label>
            {owner
              ? (
                <label>
                  방문 담당<select name="assignedTo" defaultValue={prior?.assignedTo ?? d.manager}>
                    {d.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              )
              : <p>방문 담당 · {named(prior?.assignedTo ?? d.manager)}</p>}
            {review && (
              <div aria-live="polite">
                <h3>처음 세 회차</h3>
                {!review.preview.first.length && <p>생성할 회차가 없습니다.</p>}
                {review.preview.first.map((o) => (
                  <p key={o.key}>
                    {o.day} ·{" "}
                    {review.rule.startsAt ? review.rule.startsAt + "~" + review.rule.endsAt : "시간 미정"}
                    {" "}
                    {o.closed && " · 휴무 확인 " + o.names.join(" · ")} {o.unknown && " · 공휴일 미확인"}{" "}
                    {o.previous && " · 앞 영업일 " + o.previous} {o.overlap && " · 배정 확인 필요"}
                  </p>
                ))}
                <h3>42일 일정 변경</h3>
                <ul>
                  {review.preview.affected.map((a, i) => (
                    <li key={i}>
                      {a.oldDay && a.oldDay !== a.day && a.oldDay + " → "}
                      {a.id
                        ? <ErpLink href={"/erp/visits/" + a.id}>{a.day ?? "날짜 미정"}</ErpLink>
                        : a.day ?? "날짜 미정"} · {actions[a.action]} · {a.reason}
                      {a.oldAssignee && a.assignee && a.oldAssignee !== a.assignee &&
                        " · " + named(a.oldAssignee) + " → " + named(a.assignee)}
                    </li>
                  ))}
                </ul>
                {review.preview.ownerRequired && <p>{!owner && review.preview.otherCount > 0 &&
                  "다른 담당 방문 " + review.preview.otherCount + "건 영향 · "}대표 확인 필요</p>}
              </div>
            )}
            <button disabled={busy || !!review?.preview.ownerRequired && !owner}>
              {review ? "규칙 확정" : "회차 미리보기"}
            </button>
          </form>
        )
        : <p>현장 연결을 확인해 주세요.</p>}
      {d.links.map((l) => (
        <form
          key={l.key + "/" + l.id}
          className="visit-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const reason = new FormData(e.currentTarget).get("reason");
            const button = (e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
            const separate = button?.value === "separate" ? l.separate : undefined;
            setBusy(true);
            try {
              await send(base + "/link", "POST", { visitId: l.id, key: l.key, version: l.version, reason, separate });
              await refresh();
            } catch (err) {
              setError(err);
            } finally {
              setBusy(false);
            }
          }}
        >
          <p>
            {l.day} 회차 · <ErpLink href={"/erp/visits/" + l.id}>기존 방문 확인</ErpLink> ·{" "}
            {visitLabels[l.state]}
          </p>
          <label>
            대조 근거<input name="reason" required maxLength={500} />
          </label>
          <button disabled={busy}>기존 방문에 연결</button>
          {l.separate && <button disabled={busy} value="separate">새 회차도 생성</button>}
        </form>
      ))}
      {!!d.reviews.length && (
        <section>
          <h3>방문 대조</h3>
          {d.reviews.map((v) => (
            <p key={v.id}>
              <ErpLink href={"/erp/visits/" + v.id}>{v.day ?? "날짜 미정"}</ErpLink> · {v.reason}{" "}
              {owner && !v.reason?.startsWith("유지 확인 · ") && (
                <button
                  onClick={() => {
                    setKeep(v.id);
                    setReason("");
                  }}
                >
                  기존 방문 유지
                </button>
              )}
            </p>
          ))}
          {keep && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                try {
                  await send(base + "/keep", "POST", {
                    visitId: keep,
                    version: d.reviews.find((v) => v.id === keep)?.version,
                    reason,
                  });
                  setKeep("");
                  await refresh();
                } catch (err) {
                  setError(err);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label>
                유지 근거<input
                  required
                  maxLength={500}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <button disabled={busy}>유지 확정</button>
            </form>
          )}
        </section>
      )}
      {!!error && <Failure error={error} />}
    </>
  );
}
export function ClosedDays() {
  const q = useErpQuery<{ day: string; name: string }[]>("visit-closed-days"),
    send = useWorkspaceRequest(),
    refresh = useRefresh();
  const [error, setError] = useState<unknown>(), [busy, setBusy] = useState(false);
  async function change(day: string, name?: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await send(
        "visit-closed-days" + (name ? "" : "/" + day),
        name ? "POST" : "DELETE",
        name ? { day, name } : undefined,
      );
      await refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  if (visitsPreparing(q.error)) return null;
  return (
    <details>
      <summary>회사 휴무·임시공휴일</summary>
      {q.error ? <Failure error={q.error} retry={q.refetch} /> : q.isPending ? <Busy /> : !q.data.length ? <p>등록된 회사 휴무 없음</p> : (
        <ul>
          {q.data.map((d) => (
            <li key={d.day}>
              {d.day} · {d.name} <button disabled={busy} onClick={() => void change(d.day)}>해제</button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="visit-form"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          void change(String(f.get("day")), String(f.get("name")));
        }}
      >
        <label>
          휴무일<input name="day" type="date" required />
        </label>
        <label>
          이름<input name="name" maxLength={100} required />
        </label>
        <button disabled={busy}>휴무 저장</button>
      </form>
      {!!error && <Failure error={error} />}
    </details>
  );
}
