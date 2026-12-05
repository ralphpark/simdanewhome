import {ContractVisitRules} from "./VisitRules";
import {DriveFiles} from "./Drive";
import { type FormEvent, useState } from "react";
import { ErpLink } from "./navigation";
import { Busy, Failure } from "./components";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { billStatusLabels } from "@shared/erp-options";
import "./contracts.css";
import { lineAmounts } from "@shared/erp-billing";
import type { SubscriptionService } from "../../../server/erp/subscriptions";
type Detail = Awaited<ReturnType<SubscriptionService["detail"]>>;
type List = Awaited<ReturnType<SubscriptionService["list"]>>;
type Result = Awaited<ReturnType<SubscriptionService["makeDraft"]>>;
const won = (v: number) => v.toLocaleString("ko-KR") + "원";
export function ContractList() {
  const q = useErpQuery<List>("contracts"), [tab, setTab] = useState("전체");
  if (q.isPending) return <Busy />;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  const rows = q.data.filter((r) =>
    tab === "전체" || (tab === "정기관리" ? r.kind === "monthly" : r.kind === "once")
  );
  return (
    <main className="crm-page contract-page">
      <h1>계약·구독</h1>
      <nav className="crm-moves" aria-label="계약 유형">
        {["전체", "정기관리", "단건"].map((v) => (
          <button
            key={v}
            aria-pressed={v === tab}
            onClick={() => setTab(v)}
          >
            {v}
          </button>
        ))}
      </nav>
      <a
        download
        href={"/api/erp/contracts/export.csv" +
          (tab === "전체" ? "" : "?kind=" + (tab === "정기관리" ? "monthly" : "once"))}
      >
        CSV 내보내기
      </a>
      <ul className="contract-list">
        {rows.map((v) => (
          <li key={v.id}>
            <ErpLink href={"/erp/contracts/" + v.id}>{v.title}</ErpLink>
            <p>{v.client} · {v.site ?? "현장 미지정"} · {v.status}</p>
            <small>
              {v.number} · {v.revision}판 {v.monthlyTotal != null && " · 월 " + won(v.monthlyTotal)}
            </small>
          </li>
        ))}
      </ul>
      {!rows.length && <p>해당하는 서명 계약이 없습니다.</p>}
    </main>
  );
}
export function ContractRecord({ id, staffId, owner }: { id: string; staffId: string; owner: boolean }) {
  const q = useErpQuery<Detail>("contracts/" + id);
  if (q.isPending) return <Busy />;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  return <Sheet key={id} d={q.data} owner={owner} staffId={staffId} />;
}
function Sheet({ d, owner, staffId }: { d: Detail; owner: boolean; staffId: string }) {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    q = d.terms,
    p = d.period,
    monthly = q.serviceKind === "monthly";
  const [date, setDate] = useState(monthly ? (d.nextMonth ?? d.today).slice(0, 7) : "");
  const [reason, setReason] = useState(""),
    [link, setLink] = useState(""),
    [result, setResult] = useState<Result | null>(null);
  const blankLines = () => q.lines.map((l) => ({ name: l.name, amount: "" }));
  const [agreed, setAgreed] = useState(blankLines);
  const lines = agreed.map((l) => ({ name: l.name, supplyAmount: Number(l.amount) }));
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [stopOn, setStopOn] = useState(d.today),
    [stopReason, setStopReason] = useState(""),
    [replacement, setReplacement] = useState("");
  const [editingStop, setEditingStop] = useState(false);
  const options = useErpQuery<List>("contracts", editingStop);
  const permitted = owner || staffId === d.assignedTo;
  const review = result?.review, candidates = result?.candidates ?? [], partial = !!review?.includes("일부 월");
  async function run(fn: () => Promise<string>) {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const text = await fn();
      await refresh();
      setMessage(text);
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const next = await send<Result>("contracts/" + d.id + "/bill-drafts", "POST", {
        supplyDate: monthly ? date + "-01" : date,
        ...(reason.trim() && { reason }),
        ...(review && { candidateIds: candidates.map((v) => v.id) }),
        ...(link && { linkBillId: link }),
        ...(partial && !link && { lines }),
      });
      setResult(next);
      return next.review ?? (next.created ? "청구 초안을 만들었습니다." : "기존 청구에 연결했습니다.");
    });
  }
  const signedLink = "/erp/quotes/" + d.quoteId + "?revision=" + d.revision;
  const adjusted = lineAmounts(lines, q.taxType);
  return (
    <main className="crm-page contract-page">
      <ErpLink href="/erp/contracts">계약 목록</ErpLink>
      <h1>{q.title}</h1>
      <p>{q.clientName} · {q.siteName ?? "현장 미지정"} · {d.status ?? (monthly ? "활성화 대기" : "단건")}</p>
      <ErpLink href={signedLink}>{d.quoteNo} · 서명 견적 {d.revision}판</ErpLink>
      {permitted && (
        <p>
          <a href={"/api/erp/signature-requests/" + d.requestId + "/completed"} download>서명 완료본 PDF</a>
        </p>
      )}
      <section>
        <h2>서명한 조건</h2>
        <p>{q.serviceTerms.description}</p>
        <ul>
          {q.lines.map((l, i) => (
            <li key={i}>
              {l.name} · {l.quantity}
              {l.unit} × {won(l.unitSupply)} · 할인 {won(l.discount)} · 공급가 {won(l.supplyAmount)}
            </li>
          ))}
        </ul>
        <p>{q.tax == null ? "면세" : "부가세 " + won(q.tax)} · {monthly ? "월 합계" : "총액"} {won(q.total)}</p>
        {monthly && (
          <>
            <p>
              방문 {q.serviceTerms.visitCycle} · {q.serviceTerms.startOn} ~{" "}
              {p?.currentEndOn ?? q.serviceTerms.endOn}
            </p>
            <p>
              {q.serviceTerms.autoRenew
                ? "자동 갱신 " + q.serviceTerms.renewMonths + "개월 · 해지 통보 " + q.serviceTerms.noticeDays +
                  "일 전"
                : "자동 갱신 해제"}
              {p?.stopOn && " · 공급 중단 " + p.stopOn}
            </p>
            {p ? <p>다음 미연결 공급월 {d.nextMonth?.slice(0, 7) ?? "없음"}</p> : permitted && (
              <button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const v = await send<{ active: boolean }>("contracts/" + d.id + "/activate", "POST", {});
                    return v.active ? "정기관리 구독을 활성화했습니다." : "계약 조건 확인이 필요합니다.";
                  })}
              >
                구독 만들기
              </button>
            )}
          </>
        )}
      </section>
      {permitted && monthly && p && !d.archivedAt && <ContractVisitRules id={d.id} owner={owner}/>}
      {permitted && (monthly ? !!p : !d.charges.length) && (
        <form onSubmit={submit}>
          <h2>{monthly ? "월 청구" : "단건 청구"}</h2>
          <label>
            {monthly ? "공급월" : "확인한 실제 공급일"}
            <input
              required
              type={monthly ? "month" : "date"}
              max={monthly ? d.today.slice(0, 7) : d.today}
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                setAgreed(blankLines());
                setResult(null);
                setLink("");
                setReason("");
              }}
            />
          </label>
          <label>
            확인 근거<input
              value={reason}
              maxLength={500}
              required={!!review}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          {review && <p>{review}</p>}
          {owner && candidates.length > 0 && (
            <label>
              대조 결과<select value={link} onChange={(e) => setLink(e.target.value)}>
                <option value="">별개 거래로 확인하여 새 초안 생성</option>
                {candidates.map((v) => (
                  <option
                    key={v.id}
                    value={v.id}
                    disabled={!!v.contractId || (!!v.siteId && v.siteId !== d.siteId) ||
                      v.status === "cancelled"}
                  >
                    {v.no} · {v.total != null ? won(v.total) : "금액 미정"} · {billStatusLabels[v.status]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {partial && !link && (
            <fieldset>
              <legend>합의한 품목별 공급가</legend>
              {agreed.map((v, i) => (
                <div key={i}>
                  <label>
                    품목 {i + 1}
                    <input
                      required
                      maxLength={100}
                      value={v.name}
                      onChange={(e) =>
                        setAgreed(agreed.map((l, k) => k === i ? { ...l, name: e.target.value } : l))}
                    />
                  </label>
                  <label>
                    공급가 (원)<input
                      required
                      type="number"
                      min="1"
                      step="1"
                      value={v.amount}
                      onChange={(e) =>
                        setAgreed(agreed.map((l, k) => k === i ? { ...l, amount: e.target.value } : l))}
                    />
                  </label>
                  <button
                    type="button"
                    disabled={agreed.length === 1}
                    onClick={() => setAgreed(agreed.filter((_, k) => k !== i))}
                  >
                    {i + 1}번 품목 삭제
                  </button>
                </div>
              ))}
              <button
                type="button"
                disabled={agreed.length >= 16}
                onClick={() => setAgreed([...agreed, { name: "", amount: "" }])}
              >
                품목 추가
              </button>
              <p>합계 {adjusted.total === null ? "금액 확인 필요" : won(adjusted.total)}</p>
            </fieldset>
          )}
          <button disabled={busy || (!owner && !!review?.includes("대조"))}>
            {link ? "기존 청구 연결" : "청구 초안 만들기"}
          </button>
        </form>
      )}
      <section>
        <h2>연결된 청구</h2>
        {!d.charges.length && <p>연결된 청구가 없습니다.</p>}
        {d.charges.map((b) => (
          <p key={b.billId}>
            <ErpLink href={"/erp/bills/" + b.billId}>{b.no}</ErpLink> · {b.month.slice(0, 7)} ·{" "}
            {billStatusLabels[b.status]}
          </p>
        ))}
      </section>
      {owner && p && !p.stopOn && (
        <section>
          <button aria-expanded={editingStop} onClick={() => setEditingStop(!editingStop)}>
            해지·교체 등록
          </button>
          {editingStop && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await send("contracts/" + d.id + "/end", "POST", {
                    stopOn,
                    reason: stopReason,
                    ...(replacement && { replacementId: replacement }),
                  });
                  return "공급 중단일을 기록했습니다.";
                });
              }}
            >
              <label>
                공급 중단일 (이날부터 미공급)<input
                  required
                  type="date"
                  value={stopOn}
                  onChange={(e) => setStopOn(e.target.value)}
                />
              </label>
              <label>
                해지·교체 근거<input
                  required
                  maxLength={500}
                  value={stopReason}
                  onChange={(e) => setStopReason(e.target.value)}
                />
              </label>
              <label>
                교체 계약<select value={replacement} onChange={(e) => setReplacement(e.target.value)}>
                  <option value="">해지</option>
                  {options.data?.filter((v) =>
                    v.id !== d.id && v.kind === "monthly" && v.client === q.clientName && v.site === q.siteName
                  ).map((v) => <option key={v.id} value={v.id}>{v.number} · {v.title}</option>)}
                </select>
              </label>
              <button disabled={busy}>중단일 확정</button>
            </form>
          )}
        </section>
      )}
      <DriveFiles entity="contract" id={d.id} archived={!!d.archivedAt}/>
      <p role="status">{message}</p>
      <details>
        <summary>계약 이력</summary>
        {d.history.map((v) => (
          <p key={v.event + v.effectiveOn}>
            {v.effectiveOn} · {v.note}
            {v.newEnd && " · " + v.oldEnd + " → " + v.newEnd}
          </p>
        ))}
      </details>
    </main>
  );
}
