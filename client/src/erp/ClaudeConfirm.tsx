import { useEffect, useState } from "react";
import { confirmActions, type ConfirmDetail } from "@shared/erp-mcp-confirm";
import { errorText, useRefresh, useWorkspaceRequest } from "./api";
import {visitHandoff} from "@shared/erp-visits";
import { ErpLink } from "./navigation";

type Review = { detail: ConfirmDetail; csrf: string; expiresAt: string };
type Saved = { saved: true; already?: true };
type Confirmation = Review | Saved;
const won = (value: number | null) => value === null ? "미상" : value.toLocaleString("ko-KR") + "원";
export function ClaudeConfirm({ id, ticket }: { id: string; ticket?: string }) {
  const send = useWorkspaceRequest();
  const refresh = useRefresh();
  const [result, setResult] = useState<Confirmation>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    if (!ticket) return;
    const abort = new AbortController();
    send<Confirmation>("claude-confirm/review", "POST", { id, ticket }, abort.signal)
      .then((value) => {
        if (!abort.signal.aborted) setResult(value);
      })
      .catch((err) => {
        if (!abort.signal.aborted) setError(errorText(err));
      });
    return () => abort.abort();
  }, [id, ticket, send]);
  async function commit() {
    if (!result || !("csrf" in result) || !ticket || busy) return;
    setBusy(true);
    try {
      setResult(await send<Saved>("claude-confirm/commit", "POST", { id, ticket, csrf: result.csrf }));
      void refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ConfirmationPanel
      result={result}
      busy={busy}
      commit={commit}
      error={error || (!ticket ? "Claude 대화에서 원래 확정 링크를 다시 열어 주세요." : "")}
    />
  );
}

export function ConfirmationPanel({ result, error, busy, commit }: {
  result?: Confirmation;
  error: string;
  busy: boolean;
  commit: () => void;
}) {
  const saved = result && "saved" in result ? result : undefined;
  const review = result && "detail" in result ? result : undefined;
  const view = review?.detail, bill = view?.summary;
  return (
    <main className="panel erp-claude erp-confirm">
      <h1>{view ? confirmActions[view.tool] + " 확인" : "Claude 요청 확인"}</h1>
      {saved
        ? <p role="status">{saved.already ? "이미 저장된 요청입니다(최초 결과)" : "ERP에서 확정했습니다."}</p>
        : (
          <>
            {error ? <p role="alert">{error === visitHandoff ? <>일정이 겹치거나 시간이 미정입니다. <ErpLink href="/erp/visits/new">ERP에서 확정해 주세요.</ErpLink></> : error}</p> : !view ? <p role="status">내용을 확인하는 중입니다.</p> : (
              <>
                <dl>
                  <dt>
                    {bill
                      ? "거래처"
                      : view.entity
                      ? { client: "거래처", site: "현장", channel: "채널", bill: "청구" }[view.entity]
                      : "대상"}
                  </dt>
                  <dd>
                    <strong>
                      <bdi>{view.target}</bdi>
                    </strong>
                  </dd>
                  {view.quote && <><dt>품목과 계산</dt><dd>{view.quote.lines.map((l,i)=><div key={i}>{l.name} · {l.quantity}{l.unit} × {won(l.unitSupply)} − {won(l.discount)} = {won(l.supplyAmount)}</div>)}</dd><dt>공급가 / 세액</dt><dd>{won(view.quote.supply)} / {view.quote.tax===null?"면세":won(view.quote.tax)}</dd><dt>{view.quote.serviceKind==="monthly"?"월 합계":"합계"}</dt><dd>{won(view.quote.total)}</dd><dt>유효일</dt><dd>{view.quote.validUntil}</dd></>}
                  {bill && (
                    <>
                      <dt>합계</dt>
                      <dd>
                        <strong>{won(bill.totalAmount)}</strong>
                      </dd>
                      <dt>계산서 수신처</dt>
                      <dd>
                        <strong>
                          <bdi>{bill.recipient ?? "미등록"}</bdi>
                        </strong>
                      </dd>
                      <dt>과세 구분</dt>
                      <dd>
                        {bill.taxType === null ? "미정" : bill.taxType === "TAX_FREE" ? "면세" : "과세"}
                      </dd>
                      <dt>공급가액 · 세액</dt>
                      <dd>
                        {won(bill.supplyAmount)} ·{" "}
                        {bill.taxType === "TAX_FREE" ? "해당 없음" : won(bill.taxAmount)}
                      </dd>
                      <dt>공급월 · 작성일</dt>
                      <dd>{bill.supplyMonth?.slice(0, 7)} · {bill.writtenOn}</dd>
                    </>
                  )}
                  {view.dueOn && <><dt>{view.tool==="create_visit"?"방문 날짜":"할 일 기한"}</dt><dd>{view.dueOn}</dd></>}
                  {view.source && <><dt>출처 · 예상 금액</dt><dd>{view.source} · {won(view.expectedWon??null)}</dd></>}
                  {view.billNo && (
                    <>
                      <dt>청구 번호 · 버전</dt>
                      <dd>
                        <bdi>{view.billNo}</bdi> · {view.version}
                      </dd>
                    </>
                  )}
                  <dt>대상 번호</dt>
                  <dd>{view.targetId}</dd>
                  {view.title && (
                    <>
                      <dt>제목</dt>
                      <dd>
                        <bdi>{view.title}</bdi>
                      </dd>
                    </>
                  )}
                  {view.site && (
                    <>
                      <dt>현장</dt>
                      <dd>
                        <bdi>{view.site}</bdi>
                      </dd>
                    </>
                  )}
                  {view.industry && (
                    <>
                      <dt>업종</dt>
                      <dd>
                        <bdi>{view.industry}</bdi>
                      </dd>
                    </>
                  )}
                  {view.note && (
                    <>
                      <dt>메모</dt>
                      <dd className="whitespace-pre-wrap">
                        <bdi>{view.note}</bdi>
                      </dd>
                    </>
                  )}
                  {view.approver && (
                    <>
                      <dt>승인 요청을 받을 대표</dt>
                      <dd>
                        <bdi>{view.approver}</bdi>
                      </dd>
                    </>
                  )}
                </dl>
                {bill?.items && (
                  <ol>
                    {bill.items.map((line, i) => (
                      <li key={i}>
                        <bdi>{line.name}</bdi> · <span>공급가액 {won(line.supplyAmount)}</span>
                      </li>
                    ))}
                  </ol>
                )}
                {!!view.duplicates?.length && (
                  <p>
                    유사한 발행 완료 청구 {view.duplicates.length}건 ·{" "}
                    {view.duplicates.map((name, i) => (
                      <span key={i}>
                        {i > 0 && ", "}
                        <bdi>{name}</bdi>
                      </span>
                    ))}
                  </p>
                )}
                <p>
                  확정 기한{" "}
                  {new Date(review!.expiresAt).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul" })}
                </p>
                <p className="bill-warning">
                  <strong>
                    이 요청은 Claude 대화에서 만들어졌습니다. 직접 요청하지 않았다면 확정하지 마세요.
                  </strong>
                </p>
                <button type="button" disabled={busy} onClick={commit}>
                  {busy ? "확정 중…" : confirmActions[view.tool]}
                </button>
              </>
            )}
          </>
        )}
      <p>
        <ErpLink href="/erp">{saved ? "업무 공간으로" : "닫기"}</ErpLink>
      </p>
    </main>
  );
}
