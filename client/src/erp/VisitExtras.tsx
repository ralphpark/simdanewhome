import { type FormEvent, useState } from "react";
import type { VisitExtras } from "../../../server/erp/visit-extras";
import { extraAmounts, extraApprovalLimit, extraLine, mismatchedExtraLine, type ExtraFields, targetMonth } from "@shared/erp-visit-extras";
import { billIndustries, monthEnd } from "@shared/erp-billing";
import { billStatusLabels } from "@shared/erp-options";
import { ErpError, useErpQuery, useRefresh, useWorkspaceRequest, visitsPreparing } from "./api";
import { Busy, Failure } from "./components";
import { ErpLink, useDirty } from "./navigation";

type Info = Awaited<ReturnType<VisitExtras["info"]>>;
type Extra = Info["rows"][number];
type Action = (payload: object, subpath?: string) => Promise<boolean>;
const won = (n: number) => n.toLocaleString("ko-KR") + "원";
const fields = (form: HTMLFormElement) => Object.fromEntries(new FormData(form)) as Record<string, string>;
const tax = (t: string) => t === "TAXABLE" ? "과세" : "면세";
function status(r: Extra, d: Info) {
  if (r.archivedAt) return "철회";
  if (r.billId) return "청구 배부";
  if (!r.confirmedAt) return "작성 중";
  if (d.total >= extraApprovalLimit && !r.ownerAt) return "담당 확인 · 대표 확인 대기";
  return r.holdReason ?? (r.ownerAt ? "대표 확인 · 배부 대기" : "담당 확인 · 배부 대기");
}
type Edit = { row?: Extra; correction?: boolean; version: number; key: string };
function EditExtra(
  { edit, d, run, busy, close }: { edit: Edit; d: Info; run: Action; busy: boolean; close: () => void },
) {
  const r = edit.row;
  const [dirty, setDirty] = useState(false);
  useDirty(dirty);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = fields(e.currentTarget);
    const value: ExtraFields = {
      item: f.item,
      basis: f.basis,
      taxType: f.taxType as ExtraFields["taxType"],
      assetId: f.assetId || null,
      quantity: Number(f.quantity),
      unitSupply: Number(f.unitSupply),
    };
    const result = await run({
      version: d.version,
      fields: value,
      ...(r && !edit.correction ? { action: "edit", id: r.id } : {
        action: "add",
        key: edit.key,
        ...(edit.correction && r && { correctsId: r.id, reason: f.reason }),
      }),
    });
    if (result) close();
  }
  return (
    <form className="visit-form" onSubmit={submit} onChange={() => setDirty(true)}>
      <fieldset disabled={busy}>
        <legend>{edit.correction ? "취소 청구 정정 줄" : r ? "줄 수정" : "유상 작업 추가"}</legend>
        <label>
          품목<input name="item" required maxLength={135} defaultValue={r?.item} />
        </label>
        <label>
          수량<input
            type="number"
            name="quantity"
            required
            min={1}
            step={1}
            max={2147483647}
            defaultValue={r?.quantity ?? 1}
          />
        </label>
        <label>
          단가 · 부가세 전 원<input
            type="number"
            name="unitSupply"
            required
            min={1}
            step={1}
            defaultValue={r?.unitSupply}
          />
        </label>
        <label>
          세율<select name="taxType" defaultValue={r?.taxType ?? "TAXABLE"}>
            <option value="TAXABLE">과세</option>
            <option value="TAX_FREE">면세</option>
          </select>
        </label>
        <label>
          관리 대상<select name="assetId" defaultValue={r?.assetId ?? ""}>
            <option value="">연결 안 함</option>
            {d.assets.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>
          고객 합의 근거<textarea name="basis" required maxLength={500} defaultValue={r?.basis} />
        </label>
        {edit.correction && (
          <label>
            원 청구·취소를 확인한 근거<textarea name="reason" required maxLength={500} />
          </label>
        )}
        {edit.version !== d.version && <label key={d.version}><input type="checkbox" required />
          서버의 {d.version}판과 입력 내용을 대조했습니다.
        </label>}
        <button disabled={!d.canEdit || (!!r && !edit.correction && !d.rows.some(v => v.id === r.id && !v.archivedAt && !v.billId))}>줄 저장</button>{" "}
        <button
          type="button"
          onClick={() => {
            if (!dirty || confirm("저장하지 않은 입력을 닫을까요?")) close();
          }}
        >
          닫기
        </button>
      </fieldset>
    </form>
  );
}
function Reconcile({ id, d, run, busy }: { id: string; d: Info; run: Action; busy: boolean }) {
  const available = d.rows.filter((r) =>
    !r.archivedAt && !r.billId && r.confirmedAt && (d.total < extraApprovalLimit || r.ownerAt)
  );
  const [date, setDate] = useState(d.monthly ? monthEnd(targetMonth(d.actualOn!).slice(0, 7)) : d.actualOn!),
    [mode, setMode] = useState("append"),
    [picked, setPicked] = useState<string[]>([]),
    [bill, setBill] = useState(""),
    [lineNo, setLineNo] = useState(""),
    [key, setKey] = useState(() => crypto.randomUUID());
  const q = useErpQuery<Awaited<ReturnType<VisitExtras["preview"]>>>(
    "visits/" + id + "/extras/candidates?date=" + date,
    !!date,
  );
  const candidates = q.data ?? [],
    selected = available.filter((r) => picked.includes(r.id)),
    target = candidates.find((b) => b.id === bill),
    lines = target?.lines ??
      (target?.itemName && target.supply ? [{ name: target.itemName, supplyAmount: target.supply }] : []);
  const chosenLine = lines[Number(lineNo) - 1];
  const mismatch = mode === "match" && selected.length === 1 && chosenLine &&
    mismatchedExtraLine(chosenLine.name, selected[0].item, extraLine(selected[0], d.actualOn!).name, !!target?.contractId);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = fields(e.currentTarget);
    if (!selected.length) return;
    const ok = await run({
      key,
      mode,
      version: d.version,
      clientId: d.clientId,
      ids: selected.map((r) => r.id),
      taxType: selected[0].taxType,
      supplyDate: date,
      ...(f.verifiedSupplyDate && { verifiedSupplyDate: true }),
      reason: f.reason,
      ...(mode === "create" && { industry: f.industry }),
      ...(mismatch && f.verifiedMismatch && { verifiedMismatch: true }),
      candidates: candidates.map(({ id, version, status }) => ({ id, version, status })),
      ...(mode !== "create" && target && { billId: target.id, billVersion: target.version }),
      ...(mode === "match" && { lineNo: Number(f.lineNo) }),
    }, "/settle");
    if (ok) {
      setPicked([]);
      setBill("");
      setKey(crypto.randomUUID());
    }
  }
  const disabled = busy || !date || !q.data || q.isFetching || !!q.error || !selected.length ||
    selected.some((r) => r.taxType !== selected[0].taxType) || mode !== "create" && !target ||
    mode === "match" && selected.length !== 1;
  return (
    <form className="visit-form" onSubmit={submit} onChange={() => setKey(crypto.randomUUID())}>
      <fieldset disabled={busy}>
        <legend>공급일·기존 청구 대조</legend>
        <p>거래처 {d.clientName} · 실제 방문일 {d.actualOn}</p>
        {available.map((r) => (
          <label key={r.id}>
            <input
              type="checkbox"
              checked={picked.includes(r.id)}
              onChange={(e) =>
                setPicked(e.target.checked ? [...picked, r.id] : picked.filter((i) => i !== r.id))}
            />
            {r.item} · {tax(r.taxType)} · {won(extraAmounts(r).total)}
          </label>
        ))}
        <label>
          실제 공급일 또는 월 청구 작성일<input
            type="date"
            required
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setBill("");
            }}
          />
        </label>
        {d.monthly && date && date.slice(0, 7) !== targetMonth(d.actualOn!).slice(0, 7) &&
          (
            <label key={date}>
              <input name="verifiedSupplyDate" type="checkbox" required />계약 또는 고객 증빙에서 목표월과
              다른 공급일을 확인했습니다. 대조 근거에 증빙을 적어 주세요.
            </label>
          )}
        {q.isLoading ? <Busy /> : q.error ? <Failure error={q.error} retry={q.refetch} /> : (
          <section>
            <h4>해당 월의 기존 청구</h4>
            {!candidates.length && <p>같은 거래처·현장의 청구가 없습니다.</p>}
            {candidates.map((b) => (
              <details key={b.id}>
                <summary>
                  {b.no ?? "기존 청구"} · {billStatusLabels[b.status]} ·{" "}
                  {b.taxType ? tax(b.taxType) : "세율 미등록"}
                </summary>
                <p>작성일 {b.date ?? "미정"} · {b.version}판</p>
                <ol>
                  {(b.lines ?? (b.itemName && b.supply ? [{ name: b.itemName, supplyAmount: b.supply }] : []))
                    .map((l, i) => <li key={i}>{l.name} · 공급가 {won(l.supplyAmount)}</li>)}
                </ol>
              </details>
            ))}
          </section>
        )}
        <label>
          처리 방법<select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="append">호환 초안 뒤에 추가</option>
            <option value="create">선택한 세율로 보충 초안 생성</option>
            <option value="match">기존 증빙 한 줄과 일치 확인</option>
          </select>
        </label>
        {mode !== "create" && (
          <label>
            연결할 청구<select value={bill} required onChange={(e) => setBill(e.target.value)}>
              <option value="">선택</option>
              {candidates.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.no ?? "기존 청구"} · {billStatusLabels[b.status]} · {b.date ?? "미정"}
                </option>
              ))}
            </select>
          </label>
        )}
        {mode === "match" && (
          <label>
            원 증빙의 줄<select name="lineNo" value={lineNo} onChange={e => setLineNo(e.target.value)} required>
              <option value="">선택</option>
              {lines.map((l, i) => (
                <option key={i} value={i + 1}>{i + 1}. {l.name} · {won(l.supplyAmount)}</option>
              ))}
            </select>
          </label>
        )}
        {mode === "create" && <label>보충 청구 업종<select name="industry" defaultValue="식물·화분 납품">
          {billIndustries.map(value => <option key={value}>{value}</option>)}
        </select></label>}
        {mismatch && <label key={[bill,lineNo,...picked].join("/")}>
          <input type="checkbox" name="verifiedMismatch" required />
          계약 청구의 원 품목이거나 이름이 다릅니다. 이 줄에 연결할 근거를 확인했습니다.
        </label>}
        <label>
          {mismatch ? "기존 품목과 추가 작업이 다른데 연결하는 대표 사유" : "대조 근거"}<textarea name="reason" required maxLength={500} />
        </label>
        <label
          key={JSON.stringify([
            d.version,
            mode,
            bill,
            date,
            picked,
            candidates.map((b) => [b.id, b.version, b.status]),
          ])}
        >
          <input type="checkbox" required />거래처·공급일·세율·선택한 줄과 기존 청구를 확인했습니다.
        </label>
        <button disabled={disabled}>대표 확인 후 배부</button>
      </fieldset>
    </form>
  );
}
export function VisitExtrasPanel({ id }: { id: string }) {
  const base = "visits/" + id + "/extras",
    q = useErpQuery<Info>(base),
    send = useWorkspaceRequest(),
    refresh = useRefresh();
  const [busy, setBusy] = useState(false),
    [error, fail] = useState(""),
    [edit, setEdit] = useState<Edit>(),
    [reason, setReason] = useState(""),
    [open, setOpen] = useState(false);
  async function run(body: object, path = "") {
    if (busy) return false;
    setBusy(true);
    fail("");
    try {
      await send(base + path, "POST", body);
      await refresh();
      return true;
    } catch (e) {
      fail(e instanceof Error ? e.message : "다시 확인해 주세요.");
      if (e instanceof ErpError && e.status === 409) {
        await refresh();
      } else await q.refetch();
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (visitsPreparing(q.error)) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  const d = q.data,
    pending = d.rows.filter((r) => !r.archivedAt && !r.billId),
    confirmed = pending.length > 0 && pending.every((r) => r.confirmedAt),
    needsOwner = d.total >= extraApprovalLimit;
  function editor(row?: Extra, correction = false) {
    setEdit({ row, correction, key: crypto.randomUUID(), version: d.version });
  }
  return (
    <section className="field-report visit-extras">
      <h2>이번 방문의 추가 작업</h2>
      <p>
        {d.version}판 · 세액 포함 합계 <strong>{won(d.total)}</strong>
        {d.actualOn && " · 목표 공급월 " + targetMonth(d.actualOn).slice(0, 7)}
      </p>
      {d.rows.length === 0 && <p>등록된 유상 작업이 없습니다.</p>}
      {d.rows.map((r) => {
        const b = d.linked.find((b) => b.id === r.billId), orig = d.rows.find((p) => p.id === r.correctsId);
        return (
          <article key={r.id}>
            <h3>{r.item} · {status(r, d)}</h3>
            <p>{r.quantity}개 × {won(r.unitSupply)} · {tax(r.taxType)} · {won(extraAmounts(r).total)}</p>
            <p>고객 합의 · {r.basis}</p>
            {r.proxyReason && <p>대표 담당 확인 대행 사유 · {r.proxyReason}</p>}
            {r.ownerReason && <p>대표 확인 근거 · {r.ownerReason}</p>}
            {r.resolutionReason && <p>배부 대조 근거 · {r.resolutionReason}</p>}
            {r.assetId && <p>관리 대상 · {d.assets.find((a) => a.id === r.assetId)?.name ?? "이전 대상"}</p>}
            {orig?.billId && (
              <p>
                정정 원본 · <ErpLink href={"/erp/bills/" + orig.billId}>원 청구 {orig.lineNo}번째 줄</ErpLink>
                {" "}
                · {r.correctionReason}
              </p>
            )}
            {b && (
              <ErpLink href={"/erp/bills/" + b.id}>
                {b.no ?? "청구 상세"} · {billStatusLabels[b.state]} · {r.lineNo}번째 줄
              </ErpLink>
            )}
            {!r.billId && !r.archivedAt && d.canEdit && !edit && (
              <div>
                <button disabled={busy} onClick={() => editor(r)}>수정</button>{" "}
                <button
                  disabled={busy}
                  onClick={() => {
                    if (confirm("이 줄을 철회하고 미배부 줄을 다시 확인할까요?")) {
                      void run({ action: "withdraw", id: r.id, version: d.version });
                    }
                  }}
                >
                  철회
                </button>
              </div>
            )}
            {b?.state === "cancelled" && d.owner && !d.rows.some((a) =>
              a.correctsId === r.id && !a.archivedAt
            ) && (
              <button
                disabled={busy}
                onClick={() => editor(r, true)}
              >
                정정 줄 추가
              </button>
            )}
          </article>
        );
      })}
      {d.canEdit && !edit && <button disabled={busy} onClick={() => editor()}>유상 작업 추가</button>}
      {edit && (
        <EditExtra
          key={edit.key}
          d={d}
          edit={edit}
          run={run}
          close={() => setEdit(undefined)}
          busy={busy}
        />
      )}
      {pending.length > 0 && d.canConfirm && !confirmed && (<>
        {d.proxy && <label>담당 확인 대행 사유<input value={reason} maxLength={500} onChange={e => setReason(e.target.value)} /></label>}
        <button
          disabled={busy || !!edit || (d.proxy && !reason.trim())}
          onClick={() => void run({ action: "confirm", version: d.version, ...(d.proxy && { reason }) })}
        >
          {d.proxy ? "대표가 담당 확인 대행" : "방문 담당자 전체 판 확인"}
        </button></>
      )}
      {confirmed && needsOwner && d.owner && pending.some((r) => !r.ownerAt) && (
        <div className="visit-form">
          <label>
            대표 금액 확인 근거<input
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <button
            disabled={busy || !reason.trim()}
            onClick={() => void run({ action: "owner", version: d.version, reason })}
          >
            대표 금액 확인
          </button>
        </div>
      )}
      {d.owner && confirmed && (!needsOwner || pending.every((r) => r.ownerAt)) && (
        <>
          <button onClick={() => setOpen(!open)}>공급일·기존 청구 대조 {open ? "닫기" : "열기"}</button>
          {open && <Reconcile key={d.version} id={id} d={d} run={run} busy={busy} />}
        </>
      )}
      <p>
        <a href={"/api/erp/" + base + "/export.csv"} download>추가 작업 CSV</a>
        {d.owner && (
          <>
            · <ErpLink href="/erp/visit-extra-review">전체 대조함</ErpLink>
          </>
        )}
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
export function ExtraReview() {
  const [waiting, setWaiting] = useState(false);
  const suffix = waiting ? "?waiting=1" : "";
  const q = useErpQuery<Awaited<ReturnType<VisitExtras["queue"]>>>("visit-extra-review" + suffix);
  if (visitsPreparing(q.error)) return <p>추가 작업 준비 중입니다.</p>;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  return (
    <section className="visit-page field-report">
      <h1>추가 작업 청구 대조함</h1>
      <label><input type="checkbox" checked={waiting} onChange={e => setWaiting(e.target.checked)} />공급월 대기 포함</label>
      <a href={"/api/erp/visit-extra-review/export.csv" + suffix} download>목록 CSV</a>
      {!q.data.length && <p>대조할 미배부 작업이 없습니다.</p>}
      {["담당 확인 대기", "예외", "공급월 대기"].map(group => q.data.some(r => r.group === group) && <section key={group}>
        <h2>{group}</h2>
        {q.data.filter(r => r.group === group).map((r) => (
        <article key={r.id}>
          <ErpLink href={"/erp/visits/" + r.visitId}>{r.site} · {r.item}</ErpLink>
          <p>{r.actualOn} 방문 · {r.month?.slice(0, 7)} 공급월 · {tax(r.taxType)} · {won(r.total)}</p>
          <p>{r.reason}</p>
        </article>
      ))}</section>)}
    </section>
  );
}
export function ExtraSources({ id }: { id: string }) {
  const q = useErpQuery<Awaited<ReturnType<VisitExtras["sources"]>>>("bills/" + id + "/visit-sources");
  if (visitsPreparing(q.error)) return null;
  if (q.error) return <Failure error={q.error} retry={q.refetch} />;
  if (!q.data) return <Busy />;
  return (
    <>
      {q.data.map((r) => (
        <p key={r.id}>
          <ErpLink href={"/erp/visits/" + r.visitId}>
            추가 작업 출처 · {r.actualOn} 방문 · {r.lineNo}번째 줄
          </ErpLink>
        </p>
      ))}
    </>
  );
}
