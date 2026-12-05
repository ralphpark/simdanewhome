import {AssetPhoto} from "./VisitReports";
import { type FormEvent, useState } from "react";
import { assetKinds, assetStates } from "@shared/erp-visits";
import type { VisitService } from "../../../server/erp/visits";
import { ErpError, visitsPreparing, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { Busy, Failure } from "./components";
import "./visits.css";
type Data = Awaited<ReturnType<VisitService["assets"]>>;
type Asset = Data["items"][number];
export function SiteAssets({ siteId }: { siteId: string }) {
  const [photo,setPhoto]=useState<string>();
  const [state, setState] = useState(""),
    [editor, setEditor] = useState<
      { mode: "new" | "edit" | "replace" | "retire"; asset?: Asset; key: string }
    >();
  const [busy, setBusy] = useState(false), [error, setError] = useState<unknown>();
  const base = "sites/" + siteId + "/assets",
    filter = state ? "?state=" + state : "",
    q = useErpQuery<Data>(base + filter),
    send = useWorkspaceRequest(),
    refresh = useRefresh();
  function open(mode: NonNullable<typeof editor>["mode"], asset?: Asset) {
    setError(undefined);
    setEditor({ mode, asset, key: crypto.randomUUID() });
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editor || busy) return;
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>, a = editor.asset;
    const path = a ? base + "/" + a.id : base,
      values = {
        name: f.name,
        kind: f.kind,
        quantity: Number(f.quantity),
        location: f.location || null,
        installedOn: f.installedOn || null,
        state: f.state,
      };
    setBusy(true);
    setError(undefined);
    try {
      if (editor.mode === "replace") {
        await send(path + "/replace", "POST", {
          expectedVersion: a!.version,
          requestKey: editor.key,
          name: f.name,
          quantity: Number(f.quantity),
          reason: f.reason,
          workedOn: f.workedOn,
        });
      } else if (editor.mode === "retire") {
        await send(path + "/retire", "POST", { expectedVersion: a!.version });
      } else {await send(path, a ? "PATCH" : "POST", {
          ...values,
          ...(a ? { expectedVersion: a.version } : { requestKey: editor.key }),
        });}
      setEditor(undefined);
      await refresh();
    } catch (e) {
      setError(e);
      if (e instanceof ErpError && e.status === 409) {
        await q.refetch();
        setEditor(undefined);
      }
    } finally {
      setBusy(false);
    }
  }
  if (visitsPreparing(q.error)) return null;
  if (q.error instanceof ErpError && [403, 404].includes(q.error.status)) return null;
  const a = editor?.asset;
  return (
    <section className="visit-assets" aria-label="관리 대상">
      <h2>관리 대상</h2>
      <div className="visit-controls">
        <label>
          상태<select value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">전체</option>
            {Object.entries(assetStates).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <button onClick={() => open("new")}>대상 추가</button>
        <a href={"/api/erp/" + base + "/export.csv" + filter}>CSV 내려받기</a>
      </div>
      {q.isLoading
        ? <Busy />
        : q.error
        ? <Failure error={q.error} retry={q.refetch} />
        : q.data?.items.length
        ? q.data.items.map((v) => (
          <article key={v.id}>
            <strong>{v.name} · {v.quantity}개</strong>
            <p>
              {[assetKinds[v.kind], v.location, v.installedOn, assetStates[v.state]].filter(Boolean).join(
                " · ",
              )}
            </p>
            {v.state !== "retired" && (
              <div className="visit-controls">
                <button onClick={()=>setPhoto(photo===v.id?undefined:v.id)}>대표 사진</button>
                <button onClick={() => open("edit", v)}>수정</button>
                <button onClick={() => open("replace", v)}>교체</button>
                <button onClick={() => open("retire", v)}>사용 종료</button>
              </div>
            )}
            {photo===v.id&&<AssetPhoto id={v.id}/>}
          </article>
        ))
        : <p>등록된 관리 대상이 없습니다.</p>}
      {editor && (
        <form className="visit-form" key={editor.key} onSubmit={save}>
          <h3>
            {({ new: "대상 추가", edit: "대상 수정", replace: "교체 등록", retire: "사용 종료 확인" })[
              editor.mode
            ]}
          </h3>
          {editor.mode === "retire" ? <p>{a?.name}의 관리를 종료합니다. 이전 기록은 보관됩니다.</p> : (
            <>
              <label>
                {editor.mode === "replace" ? "새 대상 이름" : "이름"}
                <input name="name" maxLength={120} defaultValue={a?.name} required />
              </label>
              <label>
                수량<input
                  name="quantity"
                  type="number"
                  min="1"
                  max={editor.mode === "replace" ? a?.quantity : 1000000}
                  defaultValue={editor.mode === "replace" ? 1 : a?.quantity ?? 1}
                  required
                />
              </label>
              {editor.mode === "replace"
                ? (
                  <>
                    <label>
                      교체일<input
                        name="workedOn"
                        type="date"
                        required
                        defaultValue={q.data?.today} max={q.data?.today}
                      />
                    </label>
                    <label>
                      교체 사유<input required maxLength={500} name="reason" />
                    </label>
                  </>
                )
                : (
                  <>
                    <label>
                      종류<select name="kind" defaultValue={a?.kind}>
                        {Object.entries(assetKinds).map(([k, v]) => <option value={k} key={k}>{v}</option>)}
                      </select>
                    </label>
                    <label>
                      위치<input name="location" maxLength={200} defaultValue={a?.location ?? ""} />
                    </label>
                    <label>
                      설치일<input name="installedOn" type="date" defaultValue={a?.installedOn ?? ""} />
                    </label>
                    <label>
                      상태<select name="state" defaultValue={a?.state}>
                        {Object.entries(assetStates).filter(([k]) => k !== "retired").map(([k, v]) => (
                          <option key={k} value={k}>{v}</option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
            </>
          )}
          <button disabled={busy}>저장</button>
          <button type="button" disabled={busy} onClick={() => setEditor(undefined)}>닫기</button>
        </form>
      )}
      {!!error && <Failure error={error} />}
      {!!q.data?.history.length && (
        <details>
          <summary>교체 이력 {q.data.history.length}건</summary>
          {q.data.history.map((h) => (
            <p key={h.newId}>{h.workedOn} · {h.oldName}{h.oldLocation && " (" + h.oldLocation + ")"} → {h.newName} · {h.quantity}개 · {h.reason}</p>
          ))}
        </details>
      )}
    </section>
  );
}
