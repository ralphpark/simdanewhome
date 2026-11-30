import { PaypleCard } from "./Payple";
import { Matching } from "./Payments";
import { useEffect, useState } from "react";
import {
  accountAliases,
  importAliases,
  bankColumns,
  MAX_BANK_BYTES,
  type BankColumn,
  type BankInput,
  type BankItem,
  type BankPreview,
  type BankSummary,
  type BankReviewItem,
  type ColumnMap,
} from "@shared/erp-bank";
import { Busy, Failure } from "./components";
import { ErpError, errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { ErpLink, useDirty } from "./navigation";
import "./bank.css";

type Page<T> = { items: T[]; hasMore: boolean };
const won = (n: number) => n.toLocaleString("ko-KR") + "원";
const statusNames = { new: "신규", duplicate: "중복", conflict: "충돌" } as const;
const columnKeys = Object.keys(bankColumns) as BankColumn[];
const labels = { matching: "짝 맞추기", ledger: "은행 원장", import: "거래표 가져오기", history: "가져오기 기록" };
const paths = { matching: "/erp/bank/matching", ledger: "/erp/bank", import: "/erp/bank/import", history: "/erp/bank/history" };

function Pages({ page, next, change }: { page: number; next: boolean; change: (page: number) => void }) {
  if (page === 1 && !next) return null;
  return (
    <nav aria-label="페이지" className="bank-pager">
      <button disabled={page <= 1} onClick={() => change(page - 1)}>
        이전
      </button>
      <span>{page}쪽</span>
      <button disabled={!next} onClick={() => change(page + 1)}>
        다음
      </button>
    </nav>
  );
}
function Ledger({ owner }: { owner: boolean }) {
  const [filters, setFilters] = useState({ from: "", to: "", direction: "", alias: "" });
  const [page, setPage] = useState(1);
  const params = new URLSearchParams({ page: String(page) });
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const periodError = Boolean(filters.from && filters.to && filters.from > filters.to);
  const result = useErpQuery<Page<BankItem>>("bank/transactions?" + params, !periodError);
  function filter(name: keyof typeof filters, value: string) {
    setPage(1);
    setFilters((previous) => ({ ...previous, [name]: value }));
  }
  return (
    <>
      <div className="bank-filters">
        <label>
          시작일
          <input type="date" value={filters.from} onChange={(e) => filter("from", e.target.value)} />
        </label>
        <label>
          종료일
          <input type="date" value={filters.to} onChange={(e) => filter("to", e.target.value)} />
        </label>
        <label>
          계좌 별칭
          <select value={filters.alias} onChange={(e) => filter("alias", e.target.value)}>
            <option value="">전체 계좌</option>
            {accountAliases.map((alias) => (
              <option key={alias}>{alias}</option>
            ))}
          </select>
        </label>
        {owner && (
          <label>
            방향
            <select value={filters.direction} onChange={(e) => filter("direction", e.target.value)}>
              <option value="">입금·출금</option>
              <option value="in">입금</option>
              <option value="out">출금</option>
            </select>
          </label>
        )}
      </div>
      {periodError ? (
        <p role="alert">종료일을 시작일 이후로 지정해 주세요.</p>
      ) : result.error ? (
        <Failure error={result.error} />
      ) : !result.data ? (
        <Busy />
      ) : (
        <>
          <ul className="bank-rows">
            {result.data.items
              .filter((r) => owner || r.direction === "in")
              .map((r) => (
                <li key={r.id}>
                  <div className="bank-line">
                    <strong>{r.partyLabel ?? "상대방 표기 없음"}</strong>
                    <b>
                      {r.direction === "in" ? "입금" : "출금"} {won(r.amount)}
                    </b>
                  </div>
                  <small>
                    {r.tradedOn} {r.tradedTime} · {r.accountAlias}
                  </small>
                  {r.memoMasked && <p>{r.memoMasked}</p>}
                  {owner && r.balanceAfter != null && <small>거래 후 잔액 {won(r.balanceAfter)}</small>}
                </li>
              ))}
          </ul>
          {!result.data.items.length && <p>이 조건에 맞는 거래가 없습니다.</p>}
          <Pages page={page} next={result.data.hasMore} change={setPage} />
        </>
      )}
    </>
  );
}
function History({ owner }: { owner: boolean }) {
  const [page, setPage] = useState(1);
  const result = useErpQuery<Page<BankSummary>>("bank/imports?page=" + page);
  if (result.error) return <Failure error={result.error} />;
  if (!result.data) return <Busy />;
  return (
    <>
      {!owner && <p>본인이 확인한 입금 전용 기록입니다.</p>}
      {!result.data.items.length && <p>확정한 가져오기 기록이 없습니다.</p>}
      <ul className="bank-rows">
        {result.data.items.map((b) => (
          <li key={b.id}>
            <div className="bank-line">
              <strong>{b.sourceLabel}</strong>
              <span>{b.accountAlias}</span>
            </div>
            <small>
              {b.periodFrom} ~ {b.periodTo}
            </small>
            <p>
              신규 {b.insertedCount}건 · 중복 {b.duplicateCount}건 · 제외 {b.skippedCount}건
            </p>
            <p>
              저장된 입금 {won(b.insertedInWon)}
              {owner && b.insertedOutWon != null && " · 출금 " + won(b.insertedOutWon)}
            </p>
            <small>
              확인 {b.confirmedByName} · {new Date(b.confirmedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
            </small>
          </li>
        ))}
      </ul>
      <Pages page={page} next={result.data.hasMore} change={setPage} />
    </>
  );
}
function ReviewQueue({ owner }: { owner: boolean }) {
  const [page, setPage] = useState(1),
    [selected, setSelected] = useState<BankReviewItem>();
  const result = useErpQuery<Page<BankReviewItem>>("bank/reviews?page=" + page);
  if (selected)
    return (
      <>
        <button onClick={() => setSelected(undefined)}>검수 목록으로</button>
        <p>
          {selected.submittedByName} 제출 · {selected.accountAlias}
        </p>
        <Import key={selected.id} owner={owner} reviewId={selected.id} onResolved={() => setSelected(undefined)} />
      </>
    );
  if (result.error) return <Failure error={result.error} />;
  if (!result.data) return <Busy />;
  return (
    <section aria-label="대표 검수 요청">
      <h2>대표 검수 요청</h2>
      {result.data.items.length === 0 && <p>검수 요청이 없습니다.</p>}
      <ul className="bank-rows">
        {result.data.items.map((r) => (
          <li key={r.id}>
            <div className="bank-line">
              <strong>
                {r.accountAlias} · {{ pending: "검수 대기", approved: "확정", rejected: "반려" }[r.status]}
              </strong>
              {owner && r.status === "pending" && <button onClick={() => setSelected(r)}>검수 열기</button>}
            </div>
            <small>
              {r.submittedByName} 제출 · {new Date(r.submittedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
            </small>
          </li>
        ))}
      </ul>
      <Pages page={page} next={result.data.hasMore} change={setPage} />
    </section>
  );
}
function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new ErpError(400, "파일을 읽지 못했습니다."));
    reader.readAsDataURL(file);
  });
}
const initial = (): BankInput => ({
  alias: "주거래",
  kind: "paste",
  content: "",
  decisions: {},
  acceptChain: false,
  requestKey: crypto.randomUUID(),
});
function Import({ owner, reviewId, onResolved }: { owner: boolean; reviewId?: string; onResolved?: () => void }) {
  const send = useWorkspaceRequest(),
    refresh = useRefresh();
  const [input, setInput] = useState(initial);
  const [preview, setPreview] = useState<BankPreview>();
  const [reviewed, setReviewed] = useState<BankInput>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [done, setDone] = useState("");
  const [page, setPage] = useState(1);
  const reviewPath = "bank/reviews/" + reviewId;
  useEffect(() => {
    if (!reviewId) return;
    const controller = new AbortController();
    setBusy(true);
    send<BankPreview>(reviewPath + "/preview", "POST", {}, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setPreview(result);
        setReviewed(initial());
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(errorText(e));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [reviewId, reviewPath, send]);
  useDirty(Boolean(input.content));
  function source(next: Partial<BankInput>) {
    setInput({ ...initial(), alias: input.alias, ...next });
    setPreview(undefined);
    setReviewed(undefined);
    setError("");
    setDone("");
    setPage(1);
  }
  function edit(next: Partial<BankInput>) {
    setInput((previous) => ({ ...previous, ...next }));
    setReviewed(undefined);
    setError("");
  }
  async function fileSelected(file?: File) {
    if (!file) return;
    source({});
    setBusy(true);
    try {
      if (file.size > MAX_BANK_BYTES) throw new ErpError(413, "파일을 2 MiB 이하로 나누어 주세요.");
      if (!/\.(xlsx|csv|tsv)$/i.test(file.name)) throw new ErpError(400, "XLSX 또는 CSV·TSV로 저장해 주세요.");
      const content = await readFile(file);
      source({ kind: /\.xlsx$/i.test(file.name) ? "xlsx" : "csv", encoded: true, content });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function inspect() {
    setBusy(true);
    setReviewed(undefined);
    setError("");
    setDone("");
    try {
      const result = reviewId
        ? await send<BankPreview>(reviewPath + "/preview", "POST", {
            decisions: input.decisions,
            acceptChain: input.acceptChain,
          })
        : await send<BankPreview>("bank/imports/preview", "POST", input);
      setPreview(result);
      setReviewed(input);
      setPage(1);
    } catch (e) {
      setPreview(undefined);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function confirm() {
    const token = preview?.token ?? preview?.reviewToken;
    if (!reviewed || !token) return;
    setBusy(true);
    setError("");
    try {
      let message = "가져오기를 확인했습니다.";
      let warning:string|undefined;
      if (reviewId) {
        const result=await send<{warning?:string}>(reviewPath + "/approve", "POST", {
          decisions: reviewed.decisions,
          acceptChain: reviewed.acceptChain,
          token,
        });
        warning=result.warning;
      } else if (preview?.reviewToken) {
        const { status } = await send<{ status: BankReviewItem["status"] }>("bank/reviews", "POST", {
          ...reviewed,
          token,
        });
        message = {
          pending: "대표 검수를 요청했습니다.",
          approved: "대표가 이미 확정한 요청입니다.",
          rejected: "대표가 반려한 요청입니다.",
        }[status];
      } else {
        const result=await send<{warning?:string}>("bank/imports/confirm", "POST", { ...reviewed, token });
        warning=result.warning;
      }
      source({});
      setDone(warning?message+" "+warning:message);
      onResolved?.();
      void refresh();
    } catch (e) {
      if (e instanceof ErpError && e.status === 409) setReviewed(undefined);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function rejectReview() {
    if (!reviewId || !window.confirm("이 가져오기 요청을 반려할까요?")) return;
    setBusy(true);
    setError("");
    try {
      await send(reviewPath + "/reject", "POST", {});
      await refresh();
      onResolved?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  function mapHeader(index: number, value: string) {
    const mapping: ColumnMap = { ...(input.mapping ?? preview?.mapping) };
    for (const key of columnKeys) if (mapping[key] === index) delete mapping[key];
    if (columnKeys.includes(value as BankColumn)) mapping[value as BankColumn] = index;
    const discarded = (input.discarded ?? preview?.discarded ?? []).filter((i) => i !== index);
    if (value === "discard") discarded.push(index);
    edit({ mapping, discarded, decisions: {}, acceptChain: false });
  }
  const submit = (
    <button type="button" className="bank-primary" disabled={(!input.content && !reviewId) || busy} onClick={inspect}>
      미리보기
    </button>
  );
  return (
    <>
      {done && (
        <p role="status">
          {done} <ErpLink href={paths.history}>기록 보기</ErpLink>
        </p>
      )}
      {!reviewId && (
        <fieldset disabled={busy} className="bank-controls">
          <legend>가져올 자료</legend>
          <label>
            계좌 별칭
            <select
              value={input.alias}
              onChange={(e) =>
                source({
                  ...input,
                  alias: e.target.value as BankInput["alias"],
                  decisions: {},
                  requestKey: crypto.randomUUID(),
                })
              }
            >
              {importAliases.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label>
            파일 선택
            <input
              type="file"
              accept=".xlsx,.csv,.tsv"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                void fileSelected(file);
              }}
            />
          </label>
          {input.kind !== "paste" && (
            <p role="status">{input.kind === "xlsx" ? "엑셀" : "CSV·TSV"} 파일을 선택했습니다.</p>
          )}
          <label>
            CSV·TSV 붙여넣기
            <textarea
              rows={4}
              value={input.kind === "paste" ? input.content : ""}
              placeholder="머리글을 포함해 거래표를 붙여넣으세요"
              onChange={(e) => source({ content: e.target.value })}
            />
          </label>
          {submit}
        </fieldset>
      )}
      {reviewId && !preview && !busy && submit}
      {busy && <p role="status">자료를 처리하고 있습니다.</p>}
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      {preview && (
        <fieldset disabled={busy} className="bank-controls">
          <legend>가져오기 미리보기</legend>
          {!reviewId && (
            <details open={preview.issues.length > 0 || undefined}>
              <summary>머리글과 열 지정</summary>
              <label>
                머리글 행
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={input.headerRow ?? preview.headerRow}
                  onChange={(e) =>
                    edit({
                      headerRow: Number(e.target.value),
                      mapping: undefined,
                      discarded: [],
                      decisions: {},
                      acceptChain: false,
                    })
                  }
                />
              </label>
              <div className="bank-filters">
                {preview.headers.map((h, i) => (
                  <label key={i}>
                    {i + 1}열 · {h}
                    <select
                      value={
                        columnKeys.find((key) => (input.mapping ?? preview.mapping)[key] === i) ??
                        ((input.discarded ?? preview.discarded).includes(i) ? "discard" : "")
                      }
                      onChange={(e) => mapHeader(i, e.target.value)}
                    >
                      <option value="">선택해 주세요</option>
                      {columnKeys.map((k) => (
                        <option key={k} value={k}>
                          {bankColumns[k]}
                        </option>
                      ))}
                      <option value="discard">버리기</option>
                    </select>
                  </label>
                ))}
              </div>
            </details>
          )}
          {preview.sensitiveDiscarded.length > 0 && (
            <p role="status">
              버리기로 지정한 출금·잔액 열 · {preview.sensitiveDiscarded.map((i) => preview.headers[i]).join(", ")}
            </p>
          )}
          {preview.issues.length > 0 && (
            <ul role="alert">
              {preview.issues.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
          {preview.period.length > 0 && (
            <div className="bank-summary">
              <strong>
                {preview.period.join(" ~ ")} · {preview.rows.length}건
              </strong>
              <p>
                입금 {won(preview.incoming)}
                {owner && preview.outgoing != null && " · 출금 " + won(preview.outgoing)}
              </p>
              <p>
                {(Object.keys(statusNames) as (keyof typeof statusNames)[])
                  .map((k) => statusNames[k] + " " + preview.rows.filter((r) => r.status === k).length + "건")
                  .join(" · ")}
              </p>
              <p>
                저장 예정 {preview.insertCount}건 · 제외 {preview.skippedCount}건
              </p>
              <p>
                가져올 입금 {won(preview.addedIn)}
                {owner && preview.addedOut != null && " · 출금 " + won(preview.addedOut)}
              </p>
              {owner && (<>
                {preview.capture && <p>슬랙 캡처 · 파일 {preview.slackFileId} · 엑셀 기간 중복 제외 {preview.sheetExcluded}건</p>}
                <p>잔액 검산 · {{ ok: "일치", unknown: "확인할 자료 부족", mismatch: "불일치" }[preview.chain]}</p>
              </>)}
            </div>
          )}
          <ul className="bank-rows">
            {preview.rows.slice((page - 1) * 25, page * 25).map((r) => (
              <li key={r.sourceRow}>
                <div className="bank-line">
                  <strong>
                    {r.sourceRow}행 · {statusNames[r.status]}
                  </strong>
                  <b>
                    {r.direction === "in" ? "입금" : "출금"} {won(r.amount)}
                  </b>
                </div>
                <small>
                  {r.tradedOn} {r.tradedTime} · {r.partyLabel ?? "상대방 표기 없음"}
                </small>
                {r.memoMasked && <p>{r.memoMasked}</p>}
                {owner && r.balanceAfter != null && <small>거래 후 잔액 {won(r.balanceAfter)}</small>}
                {r.status === "conflict" && (
                  <>
                    {r.candidates.map((c, i) => (
                      <p key={i}>기존 거래 · {c}</p>
                    ))}
                    <label>
                      원본 대조 결과
                      <select
                        value={input.decisions[r.sourceRow] ?? ""}
                        onChange={(e) => {
                          const decisions = { ...input.decisions },
                            value = e.target.value;
                          if (value === "skip" || value === "separate") decisions[r.sourceRow] = value;
                          else delete decisions[r.sourceRow];
                          edit({ decisions });
                        }}
                      >
                        <option value="">선택해 주세요</option>
                        <option value="skip">기존 거래로 제외</option>
                        <option value="separate">별개 거래로 등록</option>
                      </select>
                    </label>
                  </>
                )}
              </li>
            ))}
          </ul>
          <Pages page={page} next={page * 25 < preview.rows.length} change={setPage} />
          {owner && (preview.chain === "mismatch" || preview.capture && preview.chain !== "ok") && (
            <label>
              <input
                type="checkbox"
                checked={input.acceptChain}
                onChange={(e) => edit({ acceptChain: e.target.checked })}
              />{" "}
              {preview.capture ? "거래일·입금자명·금액·잔액을 캡처 원본과 대조했습니다" : "잔액 불일치를 원본과 대조했습니다"}
            </label>
          )}
          {Object.keys(input.decisions).length > 0 && (
            <button type="button" onClick={() => edit({ decisions: {} })}>
              충돌 선택 초기화
            </button>
          )}
          {preview.existingId && <p>이미 확인한 자료입니다. 기존 기록을 사용합니다.</p>}
          {reviewed && preview.expiresAt && (
            <small>
              확인 기한 {new Date(preview.expiresAt).toLocaleTimeString("ko-KR", { timeZone: "Asia/Seoul" })} (한국
              시각)
            </small>
          )}
          <div className="bank-actions">
            {submit}
            <button
              type="button"
              className="bank-primary"
              disabled={!reviewed || !(preview.token || preview.reviewToken) || busy}
              onClick={confirm}
            >
              {preview.needsOwner ? "대표 검수 요청" : "확인하고 가져오기"}
            </button>
            {reviewId && (
              <button type="button" onClick={rejectReview}>
                반려
              </button>
            )}
          </div>
        </fieldset>
      )}
    </>
  );
}
export function BankPage({ view, owner }: { view?: string; owner: boolean }) {
  const tab = view ?? "ledger";
  if (tab !== "matching" && tab !== "ledger" && tab !== "import" && tab !== "history") return <p>은행 화면을 찾을 수 없습니다.</p>;
  return (
    <section className="bank-page">
      <header>
        <h1>{labels[tab]}</h1>
        <nav aria-label="은행 화면">
          {(Object.keys(paths) as (keyof typeof paths)[]).map((k) => (
            <ErpLink key={k} href={paths[k]} aria-current={tab === k ? "page" : undefined}>
              {labels[k]}
            </ErpLink>
          ))}
        </nav>
      </header>
      {owner && tab==="ledger" && <PaypleCard/>}
      {tab === "matching" ? <Matching owner={owner}/> : tab === "import" ? (
        <Import owner={owner} />
      ) : tab === "history" ? (
        <>
          <ReviewQueue owner={owner} />
          <h2>확정한 가져오기</h2>
          <History owner={owner} />
        </>
      ) : (
        <Ledger owner={owner} />
      )}
    </section>
  );
}
