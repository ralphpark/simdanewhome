import { useState } from "react";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { Busy, Failure } from "./components";
import { ErpLink } from "./navigation";
import { deliveryLabels, purposeLabels, type SendSnapshot, signLabels } from "@shared/erp-sign";
import type { SigningService } from "../../../server/erp/sign-service";
type Progress = Awaited<ReturnType<SigningService["detail"]>>;
function useSigningAction() {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    refresh = useRefresh(),
    send = useWorkspaceRequest();
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, act, send };
}
export function SignaturePanel(
  { id, revision, version, canRequest, staffId, owner, defaultReplyTo }: {
    id: string;
    revision: number;
    version: number;
    canRequest: boolean;
    staffId: string;
    owner: boolean;
    defaultReplyTo: string;
  },
) {
  const progress = useErpQuery<Progress>("quotes/" + id + "/signing"),
    [link, setLink] = useState(""),
    [mode, setMode] = useState(""),
    [replyTo, setReplyTo] = useState(defaultReplyTo),
    [key, setKey] = useState(() => crypto.randomUUID());
  const { busy, error, act, send } = useSigningAction();
  if (progress.isPending) return <Busy />;
  if (progress.error) return <Failure error={progress.error} />;
  const modeValue = mode || (progress.data.smtp ? "smtp" : "manual");
  return (
    <section>
      <h2>발송 결재·서명</h2>
      {error && <p role="alert">{error}</p>}
      {!progress.data.smtp && <p>자동 메일 꺼짐 · 승인 후 수동 전달할 수 있습니다.</p>}
      {!progress.data.company && <p>회사 보관 메일 꺼짐</p>}
      {progress.data.pending.filter((p) => p.revision === revision).map((p) => (
        <p key={p.id}>
          발송 승인 대기 중 {owner && <ErpLink href={"/erp/quote-approvals/" + p.id}>결재 내용 보기</ErpLink>}
          {(owner || p.requester === staffId) && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await send("quote-approvals/" + p.id + "/withdraw", "POST", {});
                })}
            >
              요청 철회
            </button>
          )}
        </p>
      ))}
      {canRequest && !progress.data.pending.some((p) => p.revision === revision) &&
        !progress.data.requests.some((v) => v.state === "signed") && (
        <div className="crm-moves">
          <label>
            회신 담당 이메일<input
              type="email"
              maxLength={254}
              value={replyTo}
              onChange={(e) => setReplyTo(e.target.value)}
            />
          </label>
          <label>
            전달 방식{" "}
            <select value={modeValue} onChange={(e) => setMode(e.target.value)}>
              <option value="manual">수동 전달</option>
              {progress.data.smtp && <option value="smtp">요청 메일</option>}
            </select>
          </label>
          <button
            disabled={busy}
            onClick={() =>
              act(async () => {
                await send("quotes/" + id + "/send-approval", "POST", {
                  revision,
                  expectedVersion: version,
                  mode: modeValue,
                  replyTo,
                  requestKey: key,
                });
                setKey(crypto.randomUUID());
              })}
          >
            발송 승인 요청
          </button>
        </div>
      )}
      {owner && <ErpLink href="/erp/approvals">승인함 열기</ErpLink>}
      {link && (
        <label>
          한 번만 표시하는 고객 링크<input readOnly value={link} onFocus={(e) => e.target.select()} />
          <button
            onClick={() =>
              act(async () => {
                await navigator.clipboard.writeText(link);
              })}
          >
            링크 복사
          </button>
          <button onClick={() => setLink("")}>숨기기</button>
        </label>
      )}
      {progress.data.requests.filter((v) => v.revision === revision).map((v) => (
        <article key={v.id}>
          <p>
            {signLabels[v.state]} · 열람 {v.viewCount}회 · 만료{" "}
            {new Date(v.expiresAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
          </p>
          {v.deliveries.map((d) => (
            <div key={d.purpose}>
              {purposeLabels[d.purpose]} · {deliveryLabels[d.state]}
              {owner && progress.data.smtp && d.purpose !== "invitation" &&
                (d.purpose === "signed_customer" || v.hasArchiveTarget) &&
                ["failed", "off", "pending","review"].includes(d.state) && (
                <button
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const review=d.state==="review";
                      if(review && !window.confirm("수신처에 미수신을 확인했습니까? 같은 메일 번호로 다시 보냅니다."))return;
                      await send("signature-requests/" + v.id + "/retry", "POST", { purpose: d.purpose, ...(review&&{confirmedAttempt:d.attempts}) });
                    })}
                >
                  {d.state==="review"?"미수신 확인 후 다시 보내기":"메일 다시 처리"}
                </button>
              )}
            </div>
          ))}
          {v.owner === staffId && v.mode === "manual" && v.state === "preparing" && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  const r = await send<{ link: string }>("signature-requests/" + v.id + "/link", "POST", {});
                  setLink(r.link);
                })}
            >
              승인된 링크 한 번 열기
            </button>
          )}
          {v.owner === staffId && v.mode === "manual" && v.state === "open" &&
            v.deliveries.some((d) => d.purpose === "invitation" && d.state === "pending") && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await send("signature-requests/" + v.id + "/manual-done", "POST", {});
                  setLink("");
                })}
            >
              고객에게 전달함
            </button>
          )}
          {(owner || v.requester === staffId) && ["preparing", "open"].includes(v.state) && (
            <button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await send("quote-approvals/" + v.approvalId + "/withdraw", "POST", {});
                  setLink("");
                })}
            >
              초대 회수
            </button>
          )}
          {v.state === "signed" && progress.data.contractId && <ErpLink href={"/erp/contracts/"+progress.data.contractId}>계약·청구 보기</ErpLink>}
          {v.state === "signed" && progress.data.canDownload && (
            <a href={"/api/erp/signature-requests/" + v.id + "/completed"} download>완료본 PDF 내려받기</a>
          )}
        </article>
      ))}
    </section>
  );
}
export function QuoteApproval({ id }: { id: string }) {
  const q = useErpQuery<{ snapshot: SendSnapshot; state: string; self: boolean; reason?: string }>(
    "quote-approvals/" + id,
  );
  const [reason, setReason] = useState(""),
    [checked, setChecked] = useState(false),
    { busy, error, act, send } = useSigningAction();
  if (q.isPending) return <Busy />;
  if (q.error) return <Failure error={q.error} />;
  const { snapshot: s, self, state } = q.data;
  const decide = (action: string) =>
    act(async () => {
      await send("approvals/" + id + "/" + action, "POST", {
        expectedVersion: s.version,
        ...(reason.trim() && { reason: reason.trim() }),
        ...(checked && { reconfirmed: true }),
      });
    });
  return (
    <main className="crm-page">
      <ErpLink href="/erp/approvals">승인함</ErpLink>
      <h1>견적 발송 결재</h1>
      <h2>{s.title}</h2>
      <ErpLink href={"/erp/quotes/" + s.quoteId + "?revision=" + s.revision}>
        {s.quoteNo} · {s.revision}판 원본
      </ErpLink>
      <p>{s.clientName} · {s.recipient}</p>
      <p>회신 담당 {s.replyTo}</p>
      <p>
        {s.serviceKind === "monthly" ? "월 합계" : "총액"} {s.total.toLocaleString("ko-KR")}원 · 유효일{" "}
        {s.validUntil}
      </p>
      <p>
        {s.mode === "manual" ? "수동 전달" : "서명 요청 메일"} · 서명 후 고객과{" "}
        {s.company ?? "회사 보관 메일 꺼짐"}에 완료본 송부
      </p>
      <small>원본 SHA-256 {s.hash}</small>
      {error && <p role="alert">{error}</p>}
      {state === "pending"
        ? (
          <div>
            <label>
              사유<input maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            {self && (
              <label>
                <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />이 판의
                수신처·금액·전달 방식을 재확인했습니다.
              </label>
            )}
            <button disabled={busy || (self && (!checked || !reason.trim()))} onClick={() => decide("approve")}>
              발송 승인
            </button>
            <button disabled={busy || !reason.trim()} onClick={() => decide("reject")}>반려</button>
          </div>
        )
        : <p>{state === "consumed" ? "발송 승인됨" : state === "rejected" ? "반려" : "종료"} {q.data.reason}</p>}
    </main>
  );
}
