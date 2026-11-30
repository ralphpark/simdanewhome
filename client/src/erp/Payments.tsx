import { paymentActivityText } from "./fields";
import { useRef, useState } from "react";
import {
  type BillChoice,
  type BillPayment,
  type Deposit,
  type FinanceReport,
  type MatchDetail,
  matchStates,
  maximumFeeWon,
  type PaymentSettings,
  reasons,
  releaseReasons,
} from "@shared/erp-payments";
import { billStatusLabels } from "@shared/erp-options";
import { AppIcon } from "./AppIcon";
import { Busy, Failure, SmartButton } from "./components";
import { ErpLink } from "./navigation";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";

const won = (v: number | null) => v === null ? "산출 대기" : v.toLocaleString("ko-KR") + "원";
const monthNow = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7);
const reasonNames: Record<string, string> = {
  ...releaseReasons,
  bill_rejected: "청구 반려",
  bill_withdrawn: "승인 철회",
  bill_failed: "발행 실패",
};
function usePaymentAction() {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    pending = useRef(false),
    last = useRef({ finger: "", key: "" });
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  async function save(path: string, data: object, method = "POST", receipt = true) {
    if (pending.current) return false;
    const finger = JSON.stringify([path, data]);
    if (last.current.finger !== finger) last.current = { finger, key: crypto.randomUUID() };
    pending.current = true;
    setBusy(true);
    setNotice("");
    try {
      const result = await send<{ count?: number }>(
        path,
        method,
        receipt ? { ...data, requestKey: last.current.key } : data,
      );
      last.current = { finger: "", key: "" };
      setNotice(typeof result.count === "number" ? "자동 연결 " + result.count + "건" : "처리했습니다.");
      await refresh();
      return true;
    } catch (e) {
      setNotice(errorText(e));
      await refresh();
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { save, busy, notice };
}
function DataRange({ r }: { r: Pick<FinanceReport, "startOn" | "lastTradedOn" | "historical" | "unknown"> }) {
  return (
    <small>
      은행 자료 {r.startOn ?? "대기"} ~ {r.lastTradedOn ?? "대기"} · 과거 수납 미확인{" "}
      {r.historical}건 · 금액·거래처 확인 필요 {r.unknown}건
    </small>
  );
}
export function TodayFinance() {
  const q = useErpQuery<FinanceReport>("finance/today");
  return (
    <section className="payment-today">
      <ErpLink href="/erp/receivables">
        이번 공급월 미수 <strong>{q.error ? "조회 실패" : q.data ? won(q.data.total) : "조회 중…"}</strong>
      </ErpLink>
      {q.data && <DataRange r={q.data} />}
    </section>
  );
}
export function ClientFinance({ id }: { id: string }) {
  const q = useErpQuery<FinanceReport>("receivables/clients/" + id);
  return (
    <SmartButton
      title="이번 공급월 미수"
      value={q.error ? "조회 실패" : q.data ? won(q.data.total) : "조회 중…"}
      href={"/erp/receivables/" + id}
      icon={<AppIcon app="receivables" size={32} />}
    />
  );
}
export function ReceivablesPage({ clientId }: { clientId?: string }) {
  const [month, setMonth] = useState(
    new URLSearchParams(location.search).get("month")?.match(/^\d{4}-(0[1-9]|1[0-2])$/)?.[0] ?? monthNow(),
  );
  const q = useErpQuery<FinanceReport>(
    (clientId ? "receivables/clients/" + clientId : "receivables") + "?month=" + month,
    !!month,
  );
  const r = q.data;
  return (
    <section className="bank-page">
      <header>
        <h1>{clientId ? "거래처 미수" : "미수금"}</h1>
        <nav>
          <ErpLink href="/erp/bank/matching">입금 짝 맞추기</ErpLink>
          {clientId && <ErpLink href={"/erp/receivables?month=" + month}>전체 거래처</ErpLink>}
        </nav>
      </header>
      <label>
        공급월<input type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
      </label>
      {q.error ? <Failure error={q.error} /> : !r ? <p>{month ? "조회 중…" : "공급월을 선택해 주세요."}</p> : (
        <>
          <h2>{r.clients.find((c) => c.id === clientId)?.name} 현재 미수 {won(r.total)}</h2>
          <DataRange r={r} />
          <p>
            발행 완료 집계 {r.included}건 · 발행 전 {r.unissued}건 · 취소 {r.cancelled}건 · 이관 확인 {r.review}건
          </p>
          {!clientId && (
            <ul className="bank-rows">
              {r.clients.map((c) => (
                <li key={c.id}>
                  <ErpLink href={"/erp/receivables/" + c.id + "?month=" + month}>
                    {c.name} · {won(c.total)} ({c.count}건)
                  </ErpLink>
                </li>
              ))}
            </ul>
          )}
          <h2>청구별 내역</h2>
          {!r.bills.length && <p>이 공급월의 발행 완료 청구가 없습니다.</p>}
          <ul className="bank-rows">
            {r.bills.map((b) => (
              <li key={b.id}>
                <ErpLink href={"/erp/bills/" + b.id}>
                  {b.billNo ?? "청구 상세"} · {b.clientName ?? "거래처 미연결"}
                </ErpLink>
                <p>
                  {b.category === "included"
                    ? won(b.remaining)
                    : b.category === "historical"
                    ? "과거 수납 확인 필요"
                    : "금액·거래처 확인 필요"}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
export function BillPayments({ id, owner, issued }: { id: string; owner: boolean; issued: boolean }) {
  const q = useErpQuery<BillPayment>("bills/" + id + "/payments"), a = usePaymentAction();
  if (!q.data) return q.error ? <Failure error={q.error} /> : <Busy />;
  const r = q.data;
  return (
    <section className="bill-panel">
      <h2>입금 연결</h2>
      <p>{r.needsCheck ? "과거 수납 확인 필요" : issued ? "청구 잔액" : "발행 전 잔액"} {won(r.remaining)}</p>
      {r.checkedAt && <small>과거 수납 대조 완료</small>}
      <ul>
        {r.links.map((l) => (
          <li key={l.id}>
            <ErpLink href={"/erp/bank/matching?deposit=" + l.bankId}>{l.tradedOn} · {won(l.amount)}</ErpLink>
            {l.fee > 0 && " · 수수료 " + won(l.fee)} · {l.releasedAt
              ? "해제 · " + (reasonNames[l.releaseReason ?? ""] ?? "정정")
              : l.method === "auto"
              ? "자동 연결"
              : "수동 연결"}
          </li>
        ))}
      </ul>
      {!r.links.length && <p>연결한 입금이 없습니다.</p>}
      {owner && r.needsCheck && (
        <button
          disabled={a.busy}
          onClick={() =>
            window.confirm("실제 수납 이력을 대조하고 이 청구를 미수 집계에 포함할까요?") &&
            a.save("bills/" + id + "/check-payment-history", { paymentVersion: r.paymentVersion })}
        >
          수납 대조 완료
        </button>
      )}
      {a.notice && <p role="status">{a.notice}</p>}
    </section>
  );
}
function MatchSettings() {
  const q = useErpQuery<PaymentSettings>("bank/matches/settings");
  return (
    <details>
      <summary>대표 수납 설정</summary>
      {q.error
        ? <Failure error={q.error} />
        : q.data
        ? <SettingsForm key={q.data.version} cfg={q.data} />
        : <Busy />}
    </details>
  );
}
function SettingsForm({ cfg }: { cfg: PaymentSettings }) {
  const a = usePaymentAction(),
    [enabled, setEnabled] = useState(cfg.autoEnabled),
    [feeLimit, setFeeLimit] = useState(String(cfg.feeLimitWon)),
    [phrases, setPhrases] = useState(cfg.partnerPhrases.join("\n"));
  return (
    <fieldset disabled={a.busy} className="bank-controls">
      <legend>입금 연결 규칙</legend>
      <label>
        <input
          type="checkbox"
          checked={enabled}
          disabled={!cfg.startOn}
          onChange={(e) => setEnabled(e.target.checked)}
        />첫 자료 대조 완료 · 증거가 있는 건 자동 확정
      </label>
      <label>
        입금 한 건의 수수료 한도 (원)<input
          inputMode="numeric"
          value={feeLimit}
          onChange={(e) => setFeeLimit(e.target.value)}
        />
      </label>
      <label>
        자동 연결에서 제외할 페이플 파트너 상호 (한 줄에 하나)<textarea
          value={phrases}
          onChange={(e) => setPhrases(e.target.value)}
        />
      </label>
      <button
        disabled={!/^\d+$/.test(feeLimit) || !Number.isSafeInteger(Number(feeLimit))}
        onClick={() =>
          a.save(
            "bank/matches/settings",
            {
              version: cfg.version,
              feeLimitWon: Number(feeLimit),
              autoEnabled: enabled,
              partnerPhrases: phrases.split("\n").map((p) => p.trim()).filter(Boolean),
            },
            "PATCH",
            false,
          )}
      >
        설정 저장
      </button>
      {cfg.autoEnabled && (
        <button onClick={() => a.save("bank/matches/auto", {}, "POST", false)}>기존 자료 자동 대조</button>
      )}
      <p role="status">{a.notice}</p>
    </fieldset>
  );
}
type DraftLine = { bill: BillChoice; amount: string; fee: string };
function Allocate(
  { detail, search, setSearch }: { detail: MatchDetail; search: string; setSearch: (v: string) => void },
) {
  const a = usePaymentAction(), [lines, setLines] = useState<DraftLine[]>([]);
  const remaining = detail.bank.remaining;
  function choose(ids: string[]) {
    let available = remaining;
    const draft: DraftLine[] = [];
    for (const id of ids) {
      const bill = detail.choices.find((c) => c.id === id);
      if (!bill) continue;
      const amount = Math.min(available, bill.remaining ?? 0);
      available -= amount;
      draft.push({ bill, amount: amount ? String(amount) : "", fee: "" });
    }
    setLines(draft);
  }
  function edit(id: string, key: "amount" | "fee", v: string) {
    setLines((prev) => prev.map((l) => l.bill.id === id ? { ...l, [key]: v } : l));
  }
  const sum = lines.reduce((n, l) => n + Number(l.amount), 0);
  const feeMaximum = (line: DraftLine) =>
    maximumFeeWon(lines.length, Number(line.amount), remaining, line.bill.remaining ?? 0, detail.feeLimitWon);
  const valid = lines.length > 0 && sum <= remaining &&
    lines.every((l) =>
      /^\d+$/.test(l.amount) && Number(l.amount) > 0 && /^\d*$/.test(l.fee) &&
      Number(l.amount) <= (l.bill.remaining ?? 0) && Number(l.fee) <= feeMaximum(l)
    );
  return (
    <fieldset className="bank-controls" disabled={a.busy}>
      <legend>청구에 배분</legend>
      <small>
        수수료는 미배분 입금 전액을 청구 한 건에 넣을 때만 입력할 수 있습니다. 설정 한도 {won(detail.feeLimitWon)}
      </small>
      {detail.proposals.length > 0 && (
        <ul className="bank-rows">
          {detail.proposals.map((p) => (
            <li key={p.billIds.join("/")}>
              <p>{p.billIds.map((id) => detail.choices.find((c) => c.id === id)?.billNo ?? "청구").join(" + ")}</p>
              <button onClick={() => choose(p.billIds)}>{p.reason} · 선택</button>
              {p.feeCandidate > 0 && <small>수수료 후보 {won(p.feeCandidate)} · 증빙 확인 후 직접 입력</small>}
            </li>
          ))}
        </ul>
      )}
      <label>
        청구번호·거래처·제목으로 찾기<input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      <label>
        나누어 담을 청구<select
          value=""
          onChange={(e) => {
            const bill = detail.choices.find((c) => c.id === e.target.value);
            if (bill) {
              setLines(
                (prev) => [...prev, {
                  bill,
                  amount: String(Math.min(Math.max(0, remaining - sum), bill.remaining ?? 0) || ""),
                  fee: "",
                }],
              );
            }
          }}
        >
          <option value="">청구 선택</option>
          {detail.choices.filter((c) => !lines.some((l) => l.bill.id === c.id)).map((c) => (
            <option key={c.id} value={c.id}>
              {c.billNo} · {c.clientName} · {billStatusLabels[c.status]} · {won(c.remaining)}
            </option>
          ))}
        </select>
      </label>
      {detail.moreChoices && <small>검색어로 청구 범위를 좁혀 주세요.</small>}
      {lines.map((l) => (
        <div key={l.bill.id}>
          <b>{l.bill.billNo} · {l.bill.clientName}</b>
          <div className="bank-filters">
            <label>
              실제 입금 배분액 (원)<input
                inputMode="numeric"
                value={l.amount}
                onChange={(e) => edit(l.bill.id, "amount", e.target.value)}
              />
            </label>
            <label>
              확인한 수수료 (원)<input
                inputMode="numeric"
                value={l.fee}
                placeholder="0"
                disabled={feeMaximum(l) === 0 && !l.fee}
                aria-invalid={Number(l.fee) > feeMaximum(l)}
                onChange={(e) => edit(l.bill.id, "fee", e.target.value)}
              />
            </label>
          </div>
          <button onClick={() => setLines((prev) => prev.filter((x) => x.bill.id !== l.bill.id))}>
            선택 해제
          </button>
        </div>
      ))}
      {lines.length > 0 && <p>실제 배분 {won(sum)} · 미배분 {won(remaining - sum)}</p>}
      <button
        className="bank-primary"
        disabled={!valid}
        onClick={async () => {
          if (
            await a.save("bank/matches/confirm", {
              bankId: detail.bank.id,
              bankVersion: detail.bank.bankVersion,
              lines: lines.map((l) => ({
                billId: l.bill.id,
                paymentVersion: l.bill.paymentVersion,
                contentVersion: l.bill.contentVersion,
                amount: Number(l.amount),
                fee: Number(l.fee),
              })),
            })
          ) setLines([]);
        }}
      >
        배분 확정
      </button>
      <p role="status">{a.notice}</p>
    </fieldset>
  );
}
function MatchRecord({ id, owner }: { id: string; owner: boolean }) {
  const [search, setSearch] = useState(""),
    [why, setWhy] = useState<keyof typeof releaseReasons>("wrong_bill"),
    [classification, setClassification] = useState<keyof typeof reasons>("internal");
  const q = useErpQuery<MatchDetail>(
      "bank/transactions/" + id + "/candidates?search=" + encodeURIComponent(search),
      true,
      true,
    ),
    a = usePaymentAction();
  if (!q.data) return q.error ? <Failure error={q.error} /> : <Busy />;
  const d = q.data, b = d.bank;
  return (
    <>
      <h2>{b.tradedOn} · {b.partyLabel ?? "상대방 미표기"}</h2>
      <p>{b.direction === "out" ? "출금" : "입금"} {won(b.amount)} · {b.paypleWithdrawal ? "청구 아님(페이플 출금)" : b.hasPaypleCandidate ? "페이플 출금 후보" : b.state}</p>
      {d.memo && <small>{d.memo}</small>}
      {b.direction === "in" && b.state !== "청구 아님" && (
        <p>실제 배분 {won(b.amount - b.remaining)} · 미배분 {won(b.remaining)}</p>
      )}
      {d.excluded && <p>페이플·파트너 표기가 있어 대표가 청구를 직접 확인해야 합니다.</p>}
      {b.direction === "in" && (owner || !d.excluded) && b.remaining > 0 && b.state !== "청구 아님" &&
        !d.links.some((l) => !l.releasedAt && l.fee > 0) && (
        <Allocate key={b.id + "-" + b.bankVersion} detail={d} search={search} setSearch={setSearch} />
      )}
      {d.links.length > 0 && (
        <section>
          <h3>배분 이력</h3>
          <label>
            해제 사유<select value={why} onChange={(e) => setWhy(e.target.value as typeof why)}>
              {Object.entries(releaseReasons).filter(([k]) => owner || k !== "refund").map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </label>
          <ul className="bank-rows">
            {d.links.map((l) => (
              <li key={l.id}>
                <ErpLink href={"/erp/bills/" + l.billId}>{l.billNo ?? "청구 상세"}</ErpLink> · {won(l.amount)}
                {l.fee > 0 && " · 수수료 " + won(l.fee)}
                <p>
                  {l.releasedAt
                    ? "해제 · " + (reasonNames[l.releaseReason ?? ""] ?? "정정")
                    : l.method === "auto"
                    ? "자동 연결"
                    : "수동 연결"}
                </p>
                {!l.releasedAt && (owner || !d.excluded) && (
                  <button
                    disabled={a.busy}
                    onClick={() =>
                      window.confirm("이 청구와 입금의 연결을 해제할까요?") &&
                      a.save("bank/matches/release", {
                        bankId: b.id,
                        bankVersion: b.bankVersion,
                        matchId: l.id,
                        paymentVersion: l.paymentVersion,
                        reason: why,
                      })}
                  >
                    연결 해제
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {owner && b.direction === "out" && (
        <section>
          <h3>환불 해제 후보</h3>
          {!d.refunds.length && <p>같은 거래처·금액의 연결이 없습니다.</p>}
          {d.refunds.map((r) => (
            <button
              key={r.link.id}
              disabled={a.busy}
              onClick={() =>
                window.confirm("환불 증빙을 확인하고 기존 입금 연결을 해제할까요?") &&
                a.save("bank/matches/release", {
                  bankId: r.link.bankId,
                  bankVersion: r.bankVersion,
                  paymentVersion: r.paymentVersion,
                  matchId: r.link.id,
                  reason: "refund",
                })}
            >
              {r.billNo} · {won(r.link.amount)} 연결 해제
            </button>
          ))}
        </section>
      )}
      {owner && b.direction === "in" && !d.links.some((l) => !l.releasedAt) && (
        <fieldset disabled={a.busy}>
          <legend>청구 아님 분류</legend>
          {d.paypleCandidate && (
            <div>
              <strong>페이플 출금 후보</strong>
              <p>관리자 참조 {d.paypleCandidate.manualRef} · 통장 표시 {d.paypleCandidate.printContent} · {won(b.amount)}</p>
              <button onClick={() => a.save("bank/transactions/" + id + "/classify", {
                bankId: id, bankVersion: b.bankVersion, reason: "payple_withdrawal", withdrawalId: d.paypleCandidate!.id,
              })}>페이플 출금으로 확정</button>
            </div>
          )}
          {b.state !== "청구 아님" && (
            <label>
              분류 사유<select
                value={classification}
                onChange={(e) => setClassification(e.target.value as typeof classification)}
              >
                {Object.entries(reasons).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
          )}
          <button
            onClick={() =>
              a.save("bank/transactions/" + id + "/classify", {
                bankId: id,
                bankVersion: b.bankVersion,
                reason: b.state === "청구 아님" ? null : classification,
              })}
          >
            {b.state === "청구 아님" ? "분류 해제" : "청구 아님 확정"}
          </button>
        </fieldset>
      )}
      {d.events.length > 0 && (
        <details>
          <summary>최근 활동</summary>
          <ul className="bank-rows">
            {d.events.map((event) => (
              <li key={event.id}>
                {new Date(event.at).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} · {event.actor} ·{" "}
                {paymentActivityText(event.note)}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p role="status">{a.notice}</p>
    </>
  );
}
export function Matching({ owner }: { owner: boolean }) {
  const [id, setId] = useState(new URLSearchParams(location.search).get("deposit") ?? ""),
    [state, setState] = useState(""),
    [direction, setDirection] = useState("in"),
    [page, setPage] = useState(1);
  const q = useErpQuery<{ items: Deposit[]; hasMore: boolean }>(
    "bank/matching?direction=" + direction + "&page=" + page +
      (state ? "&state=" + encodeURIComponent(state) : ""),
    !id,
  );
  if (id) {
    return (
      <>
        <button onClick={() => setId("")}>거래 목록으로</button>
        <MatchRecord key={id} id={id} owner={owner} />
      </>
    );
  }
  return (
    <>
      {owner && <MatchSettings />}
      <div className="bank-filters">
        <label>
          짝 상태<select
            value={state}
            onChange={(e) => {
              setState(e.target.value);
              setPage(1);
            }}
          >
            <option value="">전체</option>
            {matchStates.map((s) => <option key={s}>{s}</option>)}
          </select>
        </label>
        {owner && (
          <label>
            거래 방향<select
              value={direction}
              onChange={(e) => {
                setDirection(e.target.value);
                setPage(1);
              }}
            >
              <option value="in">입금</option>
              <option value="out">환불 출금 확인</option>
            </select>
          </label>
        )}
      </div>
      {q.error ? <Failure error={q.error} /> : !q.data ? <Busy /> : (
        <>
          <ul className="bank-rows">
            {q.data.items.map((b) => (
              <li key={b.id}>
                <button onClick={() => setId(b.id)}>
                  {b.tradedOn} · {b.partyLabel ?? "상대방 미표기"} · {won(b.amount)}
                </button>
                <p>
                  {b.paypleWithdrawal ? "청구 아님(페이플 출금)" : b.hasPaypleCandidate ? "페이플 출금 후보" : b.state}
                  {b.direction === "in" && b.state !== "청구 아님" && " · 미배분 " + won(b.remaining)}
                </p>
              </li>
            ))}
          </ul>
          {!q.data.items.length && <p>이 조건에 맞는 거래가 없습니다.</p>}
          {(page > 1 || q.data.hasMore) && (
            <nav className="bank-pager">
              <button disabled={page === 1} onClick={() => setPage(page - 1)}>이전</button>
              <span>{page}쪽</span>
              <button disabled={!q.data.hasMore} onClick={() => setPage(page + 1)}>다음</button>
            </nav>
          )}
        </>
      )}
    </>
  );
}
