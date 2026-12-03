import { useEffect, useRef, useState } from "react";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { ErpLink } from "./navigation";
import type { DriveService } from "../../../server/erp/drive";
import "./drive.css";
type Settings = Awaited<ReturnType<DriveService["settings"]>>;
type Account = Settings["accounts"][number];
type Entity = Parameters<DriveService["attach"]>[1];
type PickerToken = Awaited<ReturnType<DriveService["picker"]>>;
const settings = "drive/connections";
const badges = { active: "활성", folder: "폴더 다시 선택", reconnect: "재연결 필요", disconnected: "해제됨" };
const copyStates = {
  pending: "저장 대기",
  uploading: "접수 확인 중",
  stored: "저장 완료",
  review: "사본 확인 필요",
  paused: "저장 보류",
};
function useAction() {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState(""), refresh = useRefresh();
  const running = useRef(false);
  return {
    busy,
    message,
    run: async (fn: () => Promise<string | void>) => {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      setMessage("");
      try {
        setMessage((await fn()) || "저장했습니다.");
      } catch (e) {
        setMessage(errorText(e));
      } finally {
        await refresh();
        running.current = false;
        setBusy(false);
      }
    },
  };
}
function Pick(
  { account, folder, onSelect, disabled }: {
    account: Account;
    folder?: boolean;
    disabled?: boolean;
    onSelect: (id: string) => Promise<void>;
  },
) {
  const send = useWorkspaceRequest(),
    [open, setOpen] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null),
    frame = useRef<HTMLIFrameElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const cb = useRef(onSelect);
  cb.current = onSelect;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController(), channel = new MessageChannel(), d = dialog.current!;
    let used = false;
    d.showModal();
    const close = () => {
      d.close();
      setOpen(false);
    };
    const fail = () => {
      setError("Google 파일 선택기를 열 수 없습니다. 잠시 후 다시 시도해 주세요.");
      close();
    };
    const timer = window.setTimeout(fail, 25000);
    channel.port1.onmessage = async ({ data }) => {
      if (controller.signal.aborted || used) return;
      if (data?.ready) {
        clearTimeout(timer);
        return;
      }
      if (data?.cancel) {
        close();
        return;
      }
      if (!data?.id || !/^[A-Za-z0-9_-]{1,200}$/.test(data.id)) {
        fail();
        return;
      }
      used = true;
      close();
      setBusy(true);
      try {
        await cb.current(data.id);
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    };
    const iframe = frame.current!;
    iframe.onload = async () => {
      if (iframe.contentWindow?.location.pathname !== "/erp-drive-picker.html") return;
      iframe.onload = null;
      try {
        const token = await send<PickerToken>(
          settings + "/" + account.id + "/picker",
          "POST",
          {},
          controller.signal,
        );
        if (!controller.signal.aborted) {
          iframe.contentWindow?.postMessage(
            { type: "open-erp-picker", ...token, folder: !!folder },
            location.origin,
            [channel.port2],
          );
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(errorText(e));
          close();
        }
      }
    };
    iframe.src = "/erp-drive-picker.html";
    return () => {
      controller.abort();
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      iframe.onload = null;
      d.close();
      trigger.current?.focus();
    };
  }, [open, account.id, folder, send]);
  return (
    <>
      <button
        type="button"
        ref={trigger}
        disabled={disabled}
        aria-disabled={disabled || busy}
        aria-busy={busy}
        onClick={() => {
          if (busy) return;
          setError("");
          setOpen(true);
        }}
      >
        {folder ? "저장 폴더 선택" : "드라이브 파일 붙이기"}
      </button>
      {error && <p role="alert">{error}</p>}
      {open && (
        <dialog
          ref={dialog}
          className="drive-picker"
          aria-label={account.label + " 드라이브 선택"}
          onCancel={() => setOpen(false)}
        >
          <header>
            <strong>{account.label}</strong>
            <button type="button" onClick={() => setOpen(false)}>닫기</button>
          </header>
          <iframe ref={frame} title="Google 드라이브 파일 선택기" />
        </dialog>
      )}
    </>
  );
}
function AccountCard({ a, owner, folders }: { a: Account; owner: boolean; folders: boolean }) {
  const send = useWorkspaceRequest(),
    action = useAction(),
    refresh = useRefresh(),
    path = settings + "/" + a.id;
  const [label, setLabel] = useState(a.label), [team, setTeam] = useState(a.audience === "team");
  async function connect() {
    const v = await send<{ url: string }>("drive/authorize", "POST", { connectionId: a.id });
    location.assign(v.url);
  }
  return (
    <article className="erp-record-sheet">
      <h2>
        {a.label} <small>{badges[a.state]}</small>
      </h2>
      <p>
        {a.mine ? "내 계정" : "팀 계정"} · {a.mine ? a.email : "공용 폴더"} · {a.folderName || "폴더 미지정"}
      </p>
      {a.mine && (
        <>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                await send(path, "PATCH", { label, audience: team ? "team" : "private" });
              });
            }}
          >
            <label>
              계정 별칭<input
                required
                maxLength={80}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            {owner && (
              <label>
                <input type="checkbox" checked={team} onChange={(e) => setTeam(e.target.checked)} />{" "}
                팀에서 PDF 저장에 사용
              </label>
            )}
            <button disabled={action.busy}>설정 저장</button>
          </form>
          {["active", "folder"].includes(a.state) && (
            <>
              {folders && (
                <Pick
                  account={a}
                  folder
                  disabled={action.busy}
                  onSelect={async (folderId) => {
                    await send(path + "/folder", "POST", { folderId });
                    await refresh();
                  }}
                />
              )}
              <button
                disabled={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await send(path + "/folder", "POST", { folderId: null });
                  })}
              >
                심다 ERP 폴더 사용
              </button>
            </>
          )}
          {(a.state === "reconnect" || a.state === "disconnected") && (
            <button
              disabled={action.busy}
              onClick={() => void action.run(connect)}
            >
              이 계정 다시 연결
            </button>
          )}
          {a.state !== "disconnected" && (
            <button
              disabled={action.busy}
              onClick={() => {
                if (confirm("이 계정 연결을 해제하고 예약 저장을 멈출까요?")) {
                  void action.run(async () => {
                    const { result } = await send<{ result: string }>(path + "/disconnect", "POST");
                    return result === "revoked"
                      ? "Google 접근 권한을 해제했습니다."
                      : "ERP 연결을 해제했습니다.";
                  });
                }
              }}
            >
              연결 해제
            </button>
          )}
          {a.revokeResult === "unconfirmed" && (
            <p>
              Google 권한 해제를 확인하지 못했습니다. Google 계정의 서드 파티 연결에서 심다 ERP 접근 권한을
              삭제해 주세요.
            </p>
          )}
          {a.revokeResult === "revoked" && <p>Google 권한 해제 완료</p>}
        </>
      )}
      <p role="status">{action.message}</p>
    </article>
  );
}
export function DriveSettings({ owner }: { owner: boolean }) {
  const q = useErpQuery<Settings>(settings), send = useWorkspaceRequest(), action = useAction();
  const result = new URLSearchParams(location.search).get("result");
  return (
    <main className="drive-page crm-page">
      <h1>연결된 드라이브</h1>
      {result === "failed" && (
        <p role="alert">연결을 마치지 못했습니다. 선택한 Google 계정과 저장 폴더를 확인해 주세요.</p>
      )}
      {result === "folder" && (
        <p role="status">
          Google 계정이 연결되었습니다. 저장 폴더를 다시 선택해 주세요.
        </p>
      )}
      {result === "reconnect" && <p role="alert">Google 계정을 다시 연결해 주세요.</p>}
      {result === "connected" && <p role="status">Google 계정을 연결했습니다.</p>}
      {q.error
        ? <p role="alert">{errorText(q.error)}</p>
        : !q.data
        ? <p>연결 확인 중…</p>
        : !q.data.enabled
        ? <p>드라이브 연결 꺼짐</p>
        : (
          <>
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  const v = await send<{ url: string }>("drive/authorize", "POST", {});
                  location.assign(v.url);
                })}
            >
              Google 계정 추가
            </button>
            {!q.data.accounts.length && <p>연결한 계정이 없습니다.</p>}
            {q.data.accounts.map((a) => (
              <AccountCard key={a.id} a={a} owner={owner} folders={q.data.allowPickedFolder} />
            ))}
          </>
        )}
      <p role="status">{action.message}</p>
    </main>
  );
}
export function DriveFiles(
  { entity, id, archived = false, canAttach = true }: {
    entity: Entity;
    id: string;
    archived?: boolean;
    canAttach?: boolean;
  },
) {
  const cfg = useErpQuery<Settings>(settings),
    path = "drive/files/" + entity + "/" + id,
    send = useWorkspaceRequest(),
    refresh = useRefresh(),
    action = useAction();
  const q = useErpQuery<Awaited<ReturnType<DriveService["attachments"]>>>(path, !!cfg.data?.enabled);
  const [selection, setSelection] = useState("");
  if (cfg.error || !cfg.data?.enabled) {
    return (
      <section className="drive-panel">
        <h2>드라이브 첨부</h2>
        {cfg.error
          ? <p role="alert">{errorText(cfg.error)}</p>
          : <p role="status">{cfg.data ? "드라이브 연결 꺼짐" : "연결 확인 중…"}</p>}
      </section>
    );
  }
  const accounts = cfg.data.accounts.filter((a) => a.mine && ["active", "folder"].includes(a.state));
  const a = accounts.find((v) => v.id === selection) ?? accounts[0];
  return (
    <section className="drive-panel">
      <h2>드라이브 첨부</h2>
      {q.error && <p role="alert">{errorText(q.error)}</p>}
      {q.isPending && <p role="status">첨부 확인 중…</p>}
      {q.data && !q.data.some((v) => !v.archived) && <p>붙인 파일이 없습니다.</p>}
      {q.data?.filter((v) => !v.archived).map((v) => (
        <div key={v.id}>
          <a href={v.url} target="_blank" rel="noopener noreferrer">{v.name}</a> · {v.account}{" "}
          {v.canArchive && !archived && (
            <button
              disabled={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await send(path + "/" + v.id + "/archive", "POST");
                })}
            >
              보관
            </button>
          )}
        </div>
      ))}
      {q.data?.some((v) => v.archived) && (
        <details>
          <summary>보관된 첨부</summary>
          {q.data.filter((v) => v.archived).map((v) => (
            <p key={v.id}>
              <a href={v.url} target="_blank" rel="noopener noreferrer">{v.name}</a> · {v.account}
            </p>
          ))}
        </details>
      )}
      {!archived && canAttach && (a
        ? (
          <>
            <label>
              붙일 내 계정<select value={a.id} onChange={(e) => setSelection(e.target.value)}>
                {accounts.map((v) => <option key={v.id} value={v.id}>{v.label} · {v.email}</option>)}
              </select>
            </label>
            <Pick
              key={a.id}
              account={a}
              onSelect={async (fileId) => {
                await send(path, "POST", { connectionId: a.id, fileId });
                await refresh();
              }}
            />
          </>
        )
        : <ErpLink href="/erp/settings/drive">내 드라이브 연결</ErpLink>)}
      <p role="status">{action.message}</p>
    </section>
  );
}
export function DriveDestination({ id }: { id: string }) {
  const cfg = useErpQuery<Settings>(settings),
    path = "drive/destinations/" + id,
    send = useWorkspaceRequest(),
    action = useAction();
  const q = useErpQuery<Awaited<ReturnType<DriveService["destination"]>>>(path, !!cfg.data?.enabled);
  const [selection, setSelection] = useState<string>();
  if (!cfg.data) return null;
  if (!cfg.data.enabled) return <p>드라이브 저장 꺼짐 · ERP 원본 보관</p>;
  if (!q.data) return q.error ? <p role="alert">{errorText(q.error)}</p> : null;
  const selected = selection ?? q.data.connectionId ?? "";
  return (
    <section className="drive-panel">
      <h2>이 판의 원본·서명 완료본 저장 위치</h2>
      {!q.data.hasDestination && <p>드라이브 저장 꺼짐 · ERP 원본 보관</p>}
      {q.data.folderName && <p>지정 폴더 · {q.data.folderName}</p>}
      {q.data.editable
        ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                await send(path, "POST", { connectionId: selected || null });
                setSelection(undefined);
                if (selected) void send(path + "/save", "POST", {}).then(() => q.refetch(), () => {});
              });
            }}
          >
            <label>
              계정·폴더<select value={selected} onChange={(e) => setSelection(e.target.value)}>
                <option value="">ERP에만 저장</option>
                {cfg.data.accounts.filter((a) => a.state === "active").map((a) => (
                  <option key={a.id} value={a.id}>{a.label} · {a.folderName}</option>
                ))}
              </select>
            </label>
            <button disabled={action.busy}>저장 위치 확정</button>
          </form>
        )
        : (
          <p>
            {cfg.data.accounts.find((a) => a.id === selected)?.label ??
              (q.data.hasDestination ? "지정된 계정" : "ERP에만 저장")}
          </p>
        )}
      {q.data.copies.map((v, i) => (
        <p key={i}>
          {v.kind === "signed" ? "서명 완료본" : "견적 원본"} · {v.label} ·{" "}
          {v.quota ? "드라이브 용량 부족" : copyStates[v.state]}
        </p>
      ))}
      <p role="status">{action.message}</p>
    </section>
  );
}
