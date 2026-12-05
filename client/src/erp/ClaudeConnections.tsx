import { confirmActions, type WriteTool } from "@shared/erp-mcp-confirm";
import { useEffect, useState } from "react";
import { Busy, Failure } from "./components";
import { errorText, useErpQuery, useWorkspaceRequest } from "./api";

const address = "https://simda.kr/api/mcp";
type Connection = {
  id: string;
  staffName: string;
  client: string;
  scopes: string[];
  grantedAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};
type Activity = { staffName: string; at: string; tool: string; action:string; count: number | null };
const authEvents: Record<string, string> = {
  oauth_consent_granted: "연결 동의",
  oauth_code_exchanged: "인가 코드 교환",
  oauth_reuse_revoked: "재사용 감지로 연결 폐기",
  oauth_staff_connection_revoked: "대표가 직원 연결 끊기",
};
const format = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  dateStyle: "short",
  timeStyle: "short",
});
const time = (iso: string | null) => iso ? format.format(new Date(iso)) : "사용 기록 없음";
export function OAuthReturn({ flow }: { flow: string }) {
  const valid = /^[\w-]{43}$/.test(flow);
  useEffect(() => {
    if (valid) window.location.replace("/api/oauth/authorize?flow=" + encodeURIComponent(flow));
  }, [flow, valid]);
  return (
    <p role="status">
      {valid
        ? "Claude 연결 승인 화면을 여는 중입니다."
        : "연결 요청이 올바르지 않습니다. Claude에서 다시 시작해 주세요."}
    </p>
  );
}
export function ClaudeConnections({ role }: { role: "member" | "owner" }) {
  const query = useErpQuery<{ items: Connection[]; activity: Activity[] }>("me/claude-connections?view=" + role);
  const send = useWorkspaceRequest(), [pending, setPending] = useState(""), [message, setMessage] = useState("");
  async function revoke(c: Connection) {
    if (!window.confirm(`${c.staffName}님의 ${c.client} 연결을 끊을까요?`)) return;
    setPending(c.id);
    setMessage("");
    try {
      await send("me/claude-connections/" + c.id + "/revoke", "POST", {});
      await query.refetch();
      setMessage("연결을 끊었습니다.");
    } catch (e) {
      setMessage(errorText(e));
    } finally {
      setPending("");
    }
  }
  return (
    <main className="panel erp-claude">
      <h1>Claude 연결</h1>
      <p>
        Claude의 커넥터 설정에서 ‘사용자 지정 커넥터 추가’를 선택하고 아래 주소를 입력하세요. Claude의 공개 ID를
        선택한 뒤 본인 ERP 계정으로 로그인해 조회 범위를 확인하세요.
      </p>
      <label>
        커넥터 주소 <input readOnly value={address} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <p>작성 미리보기를 추가하려면 기존 연결을 끊고 Claude에서 다시 연결하세요. 동의 화면에서 ‘메모·청구 초안·승인 요청 미리보기’를 선택하세요.</p>
      <h2>{role === "owner" ? "직원별 연결된 Claude" : "내 연결된 Claude"}</h2>
      <p>끊으면 다음 요청부터 ERP 조회가 차단됩니다. 이미 대화에 전달한 결과는 Claude에 남습니다.</p>
      {query.isPending ? <Busy /> : query.isError ? <Failure error={query.error} retry={query.refetch} /> : (
        <>
          {!query.data.items.length && <p>연결된 Claude가 없습니다.</p>}
          <ul>
            {query.data.items.map((c) => (
              <li key={c.id}>
                <strong>{c.staffName} · {c.client}</strong>
                <div>{c.scopes.includes("erp:payple:read") ? "ERP 조회 · 페이플 예치금" : "ERP 조회"}{c.scopes.includes("erp:visits:read") && " · 현장 일정"}{c.scopes.includes("erp:subscriptions:read") && " · 구독 조회"}{c.scopes.includes("erp:quotes:read") && " · 견적"}{c.scopes.includes("erp:crm:read") && " · 영업 기회·할 일"}{c.scopes.includes("erp:request") && " · 작성 미리보기"}</div>
                <div>연결 {time(c.grantedAt)} · 만료 {time(c.expiresAt)}</div>
                <div>최근 사용 {time(c.lastUsedAt)}</div>
                <button
                  type="button"
                  disabled={!!pending}
                  onClick={() => void revoke(c)}
                >
                  연결 끊기
                </button>
              </li>
            ))}
          </ul>
          <h2>최근 Claude 활동</h2>
          {!query.data.activity.length && <p>기록된 Claude 활동이 없습니다.</p>}
          <ul>
            {query.data.activity.map((a, i) => (
              <li key={i}>
                {time(a.at)} · {a.staffName} · {authEvents[a.tool] ?? (Object.hasOwn(confirmActions,a.tool) ? confirmActions[a.tool as WriteTool]+(a.action==="create"?" 확정":" 미리보기") : a.tool)}
                {!authEvents[a.tool] && (a.count === null ? " · 반환 건수 없음" : ` · ${a.count}건`)}
              </li>
            ))}
          </ul>
        </>
      )}
      <p role="status">{message}</p>
    </main>
  );
}
