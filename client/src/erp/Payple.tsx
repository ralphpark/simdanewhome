import { useEffect, useRef, useState } from "react";
import { type HubEnvironment, merchant, stateText, type WithdrawalSnapshot } from "@shared/erp-payple";
import type { PaypleBalance } from "../../../server/erp/payple-balance";
import type { PaypleWithdrawals } from "../../../server/erp/payple-withdrawals";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { Busy, Failure } from "./components";
import { ErpLink, go } from "./navigation";

type Balance = Awaited<ReturnType<PaypleBalance["summary"]>>;
type Item = Awaited<ReturnType<PaypleWithdrawals["list"]>>[number];
const won = (n: number) => n.toLocaleString("ko-KR") + "원";
const time = (v: string) => new Date(v).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false });
const envText = (v: HubEnvironment) => v === "live" ? "운영" : "테스트";
const heading = (r: Item) =>
  r.state === "consumed" && r.row.completedAt ? "관리자 완료 기록" : stateText[r.state];

function useAction() {
  const send = useWorkspaceRequest(), refresh = useRefresh();
  const pending = useRef(false), retry = useRef({ body: "", key: "" });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  async function run(path: string, body: object, method = "POST", keyed = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    const signature = JSON.stringify([path, body]);
    if (retry.current.body !== signature) retry.current = { body: signature, key: crypto.randomUUID() };
    try {
      const result = await send<{ id?: string }>(
        path,
        method,
        keyed ? { ...body, requestKey: retry.current.key } : body,
      );
      retry.current = { body: "", key: "" };
      setMessage(path.endsWith("/refresh") ? "99 서버에 조회를 요청했습니다." : "저장했습니다.");
      await refresh();
      return result;
    } catch (e) {
      setMessage(errorText(e));
      await refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { run, busy, feedback: message && <p role="status">{message}</p> };
}

export function PaypleCard(
  { environment = "live", detail = false }: { environment?: HubEnvironment; detail?: boolean },
) {
  const q = useErpQuery<Balance>("payple/balance?environment=" + environment), action = useAction();
  const { refetch } = q;
  useEffect(() => {
    if (!q.data?.pending) return;
    const id = setInterval(() => void refetch(), 5000);
    return () => clearInterval(id);
  }, [refetch, q.data?.pending]);
  const data = q.data;
  return (
    <section className="bill-panel">
      <h2>페이플 예치금 · {envText(environment)}</h2>
      {q.error ? <Failure error={q.error} retry={refetch} /> : !data ? <Busy /> : (
        <>
          <strong>{data.success ? won(data.success.balance) : "잔액 미확인"}</strong>
          <p>
            {data.status}
            {!data.review && data.success && (data.success.balance < 0
              ? " · 부족"
              : environment === "live" && data.threshold !== null && data.success.balance < data.threshold
              ? " · 주의"
              : "")}
            {data.stale && " · 갱신 지연"}
            {data.pending && " · 조회 대기"}
            {data.last && !data.last.ok && " · " + data.last.code}
          </p>
          {data.review && (
            <div>
              <p>
                급락 조회액 <strong>{won(data.review.result.balance)}</strong> ·{" "}
                {time(data.review.result.asOf)} (한국시간)
              </p>
              <button
                disabled={action.busy}
                onClick={() => void action.run("payple/balance/" + data.review!.id + "/confirm", {})}
              >
                페이플 관리자 잔액과 대조 완료
              </button>
            </div>
          )}
          {data.success && <p>잔액 기준 {time(data.success.asOf)} (한국시간)</p>}
          {detail && data.success && (
            <p>누적 정산 {won(data.success.settled)} · 누적 이체 {won(data.success.transferred)}</p>
          )}
          {detail && data.last && <p>마지막 조회 응답 {time(data.last.checkedAt)} · {data.last.code}</p>}
          <div className="billing-actions">
            <button
              disabled={action.busy || data.pending}
              onClick={() => void action.run("payple/refresh", { environment, merchant }, "POST", true)}
            >
              지금 조회
            </button>
            {!detail && <ErpLink href="/erp/payple">꺼내기 신청·기록</ErpLink>}
          </div>
          {action.feedback}
        </>
      )}
    </section>
  );
}

function WithdrawalForm({ environment, item }: { environment: HubEnvironment; item?: Item }) {
  const owners = useErpQuery<{ id: string; name: string }[]>("payple/owners"), action = useAction();
  const s = item?.snapshot as WithdrawalSnapshot | undefined;
  const [amount, setAmount] = useState(String(s?.amount ?? "")),
    [reason, setReason] = useState(s?.reason ?? "");
  const [assigned, setAssigned] = useState(s?.assignedTo ?? "");
  const [code, setCode] = useState(() =>
    s?.printContent ?? "심다" + crypto.randomUUID().slice(0, 4).toUpperCase()
  );
  const owner = assigned || owners.data?.[0]?.id || "";
  return (
    <form
      className="bill-panel"
      onSubmit={async (e) => {
        e.preventDefault();
        const res = await action.run(
          item ? "payple/withdrawals/" + item.id + "/revise" : "payple/withdrawals",
          {
            merchant,
            environment,
            accountAlias: "주거래",
            amount: Number(amount),
            reason,
            assignedTo: owner,
            printContent: code,
            ...(s && { expectedVersion: s.version }),
          },
          "POST",
          true,
        );
        if (res?.id) go("/erp/payple/" + res.id);
      }}
    >
      <h2>{item ? "변경 후 다시 신청" : "꺼내기 신청"}</h2>
      <p>{merchant} · {envText(environment)} · 국민은행 주거래</p>
      <div className="bank-filters">
        <label>
          신청 금액(원)<input
            type="number"
            min="1"
            step="1"
            required
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label>
          통장 표시 6자<input
            required
            maxLength={6}
            pattern="심다[A-Z0-9]{4}"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
          />
        </label>
        <label>
          지정 승인자<select required value={owner} onChange={(e) => setAssigned(e.target.value)}>
            {owners.data?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        </label>
        <label>
          신청 사유<input
            required
            maxLength={300}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
      </div>
      {owners.error && <Failure error={owners.error} retry={owners.refetch} />}
      <button disabled={action.busy || !owner}>결재 요청</button>
      {action.feedback}
    </form>
  );
}

function Preferences({ data }: { data: Balance }) {
  const action = useAction();
  const [threshold, setThreshold] = useState(String(data.threshold ?? "")),
    [field, setField] = useState(data.bankField ?? "");
  const [dropWon, setDropWon] = useState(String(data.dropWon)),
    [dropPercent, setDropPercent] = useState(String(data.dropPercent));
  return (
    <details className="bill-panel">
      <summary>운영 부족 경고와 국민은행 대조 설정</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run("payple/settings", {
            threshold: threshold === "" ? null : Number(threshold),
            bankField: field || null,
            dropWon: Number(dropWon),
            dropPercent: Number(dropPercent),
          }, "PATCH");
        }}
      >
        <div className="bank-filters">
          <label>
            주의 기준(원, 선택)<input
              type="number"
              min="0"
              step="1"
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
            />
          </label>
          <label>
            급락 확인 기준(원)<input
              type="number"
              required
              min="0"
              step="1"
              value={dropWon}
              onChange={(e) => setDropWon(e.target.value)}
            />
          </label>
          <label>
            직전 확인 잔액 대비 하락률(%)<input
              type="number"
              required
              min="0"
              max="100"
              step="1"
              value={dropPercent}
              onChange={(e) => setDropPercent(e.target.value)}
            />
          </label>
          <p>하락액과 하락률이 두 기준을 모두 넘으면 대표에게 확인을 요청합니다.</p>
          <label>
            실제 국민은행 6자 표시를 확인한 칸<select
              value={field}
              onChange={(e) => setField(e.target.value)}
            >
              <option value="">원본 확인 대기</option>
              <option value="memo">적요</option>
              <option value="party">보낸 분·받는 분</option>
            </select>
          </label>
        </div>
        <button disabled={action.busy}>설정 저장</button>
        {action.feedback}
      </form>
    </details>
  );
}

function WithdrawalDetail({ item, staffId }: { item: Item; staffId: string }) {
  const action = useAction(), s = item.snapshot as WithdrawalSnapshot, r = item.row;
  const [reason, setReason] = useState(""),
    [confirm, setConfirm] = useState(false),
    [editing, setEditing] = useState(false);
  const [ref, setRef] = useState(""),
    [amount, setAmount] = useState(""),
    [completed, setCompleted] = useState("");
  const path = "payple/withdrawals/" + item.id + "/", self = item.requestedBy === staffId;
  const act = (name: string, body: object = {}) =>
    action.run(path + name, { expectedVersion: s.version, ...body });
  return (
    <section className="bill-panel">
      <h1>페이플 꺼내기 결재</h1>
      <ErpLink href="/erp/payple">예치금으로</ErpLink>
      <p>{envText(s.environment)} · {s.merchant} · 국민은행 {s.accountAlias}</p>
      <h2>{won(s.amount)} · {heading(item)}</h2>
      <p>
        통장 표시 <strong>{s.printContent}</strong> · 신청 버전 {s.version}
      </p>
      <p>{s.reason} · 신청 {time(item.requestedAt)}</p>
      {(item.closedReason || item.decisionReason) && (
        <p>처리 사유 · {item.closedReason || item.decisionReason}</p>
      )}
      {item.decidedAt && <p>결정 시각 {time(item.decidedAt)}</p>}
      {item.state === "pending" && item.assignedTo === staffId && (
        <>
          <label>
            자기승인·반려 사유{" "}
            <input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {self && (
            <label>
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />{" "}
              금액·수취 계좌·6자 문구를 다시 확인했습니다
            </label>
          )}
          <div className="billing-actions">
            <button
              disabled={action.busy || (self && (!confirm || !reason.trim()))}
              onClick={() =>
                void act("approve", { ...(reason && { reason }), ...(self && { reconfirmed: true }) })}
            >
              승인
            </button>
            <button disabled={action.busy || !reason.trim()} onClick={() => void act("reject", { reason })}>
              반려
            </button>
          </div>
        </>
      )}
      {item.state === "approved" && (
        <button disabled={action.busy} onClick={() => void act("start")}>실행 시작 · 승인 사용</button>
      )}
      {["approved", "pending"].includes(item.state) && (
        <button
          disabled={action.busy}
          onClick={() => void act("withdraw")}
        >
          신청 철회
        </button>
      )}
      {item.state !== "consumed" && s.version === r.version && (
        <button onClick={() => setEditing(!editing)}>신청 내용 변경</button>
      )}
      {editing && <WithdrawalForm item={item} environment={s.environment} />}
      {item.state === "consumed" && !r.completedAt && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act("record", {
              manualRef: ref,
              netWon: Number(amount),
              completedAt: new Date(completed + "+09:00").toISOString(),
            });
          }}
        >
          <p>
            페이플 관리자에서 국민은행 {s.accountAlias}·{won(s.amount)}·통장 표시{" "}
            <strong>{s.printContent}</strong>를 확인하고 직접 꺼내세요. 처리 결과가 불분명하면 관리자 이력을
            먼저 확인하세요.
          </p>
          <div className="bank-filters">
            <label>
              관리자 완료 참조<input
                required
                maxLength={100}
                value={ref}
                onChange={(e) => setRef(e.target.value)}
              />
            </label>
            <label>
              실지급액(원)<input
                type="number"
                required
                min="1"
                step="1"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <label>
              완료 시각(한국시간)<input
                type="datetime-local"
                step="1"
                required
                value={completed}
                onChange={(e) => setCompleted(e.target.value)}
              />
            </label>
          </div>
          <button disabled={action.busy}>완료 결과 기록</button>
        </form>
      )}
      {item.state === "consumed" && r.completedAt && (
        <p>
          관리자 완료 · {r.manualRef} · {won(r.netWon!)} · {time(r.completedAt)}
          <br />
          {r.bankId
            ? (
              <ErpLink href={"/erp/bank/matching?deposit=" + r.bankId}>
                국민은행 입금 · 청구 아님(페이플 출금)
              </ErpLink>
            )
            : r.candidateBankId
            ? (
              <ErpLink href={"/erp/bank/matching?deposit=" + r.candidateBankId}>
                페이플 출금 후보 · 대표 확정 대기
              </ErpLink>
            )
            : s.environment === "test"
            ? "테스트 · 통장 대조 제외"
            : "국민은행 입금 확인 필요"}
        </p>
      )}
      {action.feedback}
    </section>
  );
}
export function PayplePage({ id, staffId }: { id?: string; staffId: string }) {
  const [environment, setEnvironment] = useState<HubEnvironment>("live");
  const item = useErpQuery<Item | null>("payple/withdrawals/" + id, !!id);
  const list = useErpQuery<Item[]>("payple/withdrawals?environment=" + environment, !id);
  const cfg = useErpQuery<Balance>("payple/balance?environment=live", !id && environment === "live");
  if (id) {
    return item.error
      ? <Failure error={item.error} retry={item.refetch} />
      : item.data === null
      ? <p>결재를 찾을 수 없습니다.</p>
      : item.data
      ? <WithdrawalDetail item={item.data} staffId={staffId} />
      : <Busy />;
  }
  return (
    <section className="bank-page">
      <h1>페이플 예치금</h1>
      <label>
        환경{" "}
        <select value={environment} onChange={(e) => setEnvironment(e.target.value as HubEnvironment)}>
          <option value="live">운영</option>
          <option value="test">테스트</option>
        </select>
      </label>
      <PaypleCard environment={environment} detail />
      <WithdrawalForm key={environment} environment={environment} />
      <h2>꺼내기 신청·결과</h2>
      {list.error
        ? <Failure error={list.error} retry={list.refetch} />
        : !list.data
        ? <Busy />
        : list.data.length
        ? (
          <ul className="bank-rows">
            {list.data.map((i) => (
              <li key={i.id}>
                <ErpLink href={"/erp/payple/" + i.id}>
                  {time(i.requestedAt)} · {won((i.snapshot as WithdrawalSnapshot).amount)} · {heading(i)}
                </ErpLink>
              </li>
            ))}
          </ul>
        )
        : <p>접수된 신청이 없습니다.</p>}
      {environment === "live" && cfg.data && <Preferences data={cfg.data} />}
    </section>
  );
}
