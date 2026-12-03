import {DriveDestination,DriveFiles} from "./Drive";
import {SignaturePanel} from "./Signing";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useSearch } from "wouter";
import { billIndustries } from "@shared/erp-billing";
import { defaultValidity, quoteAmounts, type QuoteFields, type QuoteTerms, units } from "@shared/erp-quotes";
import type { ClientDetail, Opportunity } from "@shared/erp-schema";
import { Breadcrumbs, Busy, Chatter, Failure } from "./components";
import { errorText, useErpQuery, useRefresh, useWorkspaceRequest } from "./api";
import { ErpLink, go, useDirty } from "./navigation";
import "./quotes.css";

const root = "/erp/quotes", won = (v: number) => v.toLocaleString("ko-KR") + "원";
type Row = {
  id: string;
  quoteNo: string;
  title: string;
  client: string;
  revision: number;
  total: number;
  validUntil: string;
  frozenAt: string | null;
  serviceKind: "once" | "monthly";
};
type Revision = {
  id: string;
  revision: number;
  contentVersion: number;
  frozenAt: string | null;
  clientId: string;
  siteId: string | null;
  terms: QuoteTerms;
};
type Detail = {
  approvedForSeal:boolean;
  id: string;
  quoteNo: string;
  opportunityId: string;
  assignedTo: string;
  archivedAt: string | null;
  latest: number;
  rev: Revision;
  revisions: { revision: number; frozenAt: string | null }[];
};
const freshLine = (): QuoteFields["lines"][number] => ({
  name: "",
  unit: "개",
  quantity: 1,
  unitSupply: 0,
  discount: 0,
});
function linesFrom(t?: QuoteTerms) {
  return t
    ? t.lines.map(({ name, unit, quantity, unitSupply, discount }) => ({
      name,
      unit,
      quantity,
      unitSupply,
      discount,
    }))
    : [freshLine()];
}
export function OpportunityQuotes({ id, canCreate }: { id: string; canCreate: boolean }) {
  const q = useErpQuery<Row[]>("quotes?opportunityId=" + id);
  return (
    <section>
      <header className="crm-head">
        <h2>연결된 견적</h2>
        {canCreate && <ErpLink href={root + "/new?opportunityId=" + id}>견적 만들기</ErpLink>}
      </header>
      {q.isPending ? <Busy /> : q.isError ? <Failure error={q.error} retry={q.refetch} /> : q.data.length
        ? (
          <ul>
            {q.data.map((v) => (
              <li key={v.id}>
                <ErpLink href={root + "/" + v.id}>{v.quoteNo} · {v.title} · {v.revision}판</ErpLink>
              </li>
            ))}
          </ul>
        )
        : <p>연결된 견적이 없습니다.</p>}
    </section>
  );
}
export function QuoteList() {
  const [q, setQ] = useState(""), [archived, setArchived] = useState(false);
  const params = new URLSearchParams({ q, archived: String(archived) }),
    list = useErpQuery<Row[]>("quotes?" + params);
  return (
    <main className="crm-page">
      <Breadcrumbs links={[{ text: "견적" }]} />
      <header className="crm-head">
        <h1>견적</h1>
        <nav>
          <a href={"/api/erp/quotes/export?" + params} download>CSV 내보내기</a>
          <ErpLink className="crm-primary" href={root + "/new"}>견적 만들기</ErpLink>
        </nav>
      </header>
      <div className="crm-filters">
        <label>
          검색<input
            type="search"
            value={q}
            placeholder="번호·제목·거래처"
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <label>
          <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />보관함
        </label>
      </div>
      {list.isPending
        ? <Busy />
        : list.isError
        ? <Failure error={list.error} retry={list.refetch} />
        : !list.data.length
        ? <p>이 조건에 해당하는 견적이 없습니다.</p>
        : (
          <ul className="crm-tasks">
            {list.data.map((r) => (
              <li key={r.id}>
                <ErpLink href={root + "/" + r.id}>{r.title}</ErpLink>
                <p>{r.quoteNo} · {r.revision}판 · {r.frozenAt ? "고정" : "초안"} · {r.client}</p>
                <strong>{r.serviceKind === "monthly" ? "월 " : ""}{won(r.total)}</strong> · 유효{" "}
                {r.validUntil}
              </li>
            ))}
          </ul>
        )}
    </main>
  );
}
export function QuoteRecord({ id, staffId, owner }: { id: string; staffId: string; owner: boolean }) {
  const params = new URLSearchParams(useSearch()), revision = params.get("revision"), isNew = id === "new";
  const q = useErpQuery<Detail>(
    "quotes/" + id + (revision ? "?revision=" + encodeURIComponent(revision) : ""),
    !isNew,
  );
  if (!isNew && q.isPending) return <Busy />;
  if (!isNew && q.isError) return <Failure error={q.error} retry={q.refetch} />;
  return (
    <QuoteSheet
      key={[id, q.data?.rev.revision, q.data?.rev.contentVersion, q.data?.rev.frozenAt, q.data?.archivedAt]
        .join("/")}
      data={q.data}
      initialOpportunity={params.get("opportunityId") ?? ""}
      owner={owner}
      staffId={staffId}
    />
  );
}
function QuoteSheet(
  { data, initialOpportunity, staffId, owner }: { owner: boolean; data?: Detail; initialOpportunity: string; staffId: string },
) {
  const r = data?.rev,
    t = r?.terms,
    [edit, setEdit] = useState(!data),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [preview, setPreview] = useState<{ url: string; hash: string }>();
  const send = useWorkspaceRequest(), refresh = useRefresh(), previewRequest = useRef<AbortController>();
  useEffect(() => () => previewRequest.current?.abort(), []);
  useEffect(() => () => {
    if (preview) URL.revokeObjectURL(preview.url);
  }, [preview]);
  const e = { revision: r?.revision, expectedVersion: r?.contentVersion },
    base = "quotes/" + data?.id,
    pdfPath = "/api/erp/" + base + "/revisions/" + r?.revision + "/pdf?version=" + r?.contentVersion;
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (x) {
      setError(x instanceof Error ? x.message : errorText(x));
    } finally {
      setBusy(false);
    }
  }
  async function action(path: string, body: object) {
    await send(base + "/" + path, "POST", body);
    if (path === "freeze" && r) void send("drive/destinations/" + r.id + "/save","POST",{}).then(refresh,()=>{});
    if (path === "revisions") go(root + "/" + data!.id, true, true);
    await refresh();
  }
  async function show() {
    previewRequest.current?.abort();
    const controller = new AbortController();
    previewRequest.current = controller;
    const response = await fetch(pdfPath, {
      signal: controller.signal,
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-ERP-Staff-Id": staffId },
    });
    if (!response.ok) {
      throw Error((await response.json().catch(() => null))?.message ?? "PDF를 열 수 없습니다.");
    }
    const blob = await response.blob(),
      hash = Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
    if (hash !== response.headers.get("X-Quote-SHA256")) throw Error("PDF 원본을 확인할 수 없습니다.");
    if (!controller.signal.aborted) setPreview({ url: URL.createObjectURL(blob), hash });
  }
  const current = data && data.latest === r?.revision;
  return (
    <main className="crm-page quote-page">
      <Breadcrumbs links={[{ text: "견적", href: root }, { text: data?.quoteNo ?? "견적 만들기" }]} />
      <div className="erp-record-layout">
        <article className="erp-record-sheet crm-sheet">
          <header className="crm-head">
            <h1>{t?.title ?? "견적 만들기"}</h1>
            {data && (
              <span>
                {data.quoteNo} · {r!.revision}판 ·{" "}
                {data.archivedAt ? "보관됨" : r!.frozenAt ? "원본 고정" : "초안"}
              </span>
            )}
          </header>
          {error && <p role="alert">{error}</p>}
          {edit
            ? (
              <QuoteEditor
                owner={owner}
                data={data}
                initialOpportunity={initialOpportunity}
                busy={busy}
                save={(input, key) =>
                  act(async () => {
                    const saved = await send<{ id: string }>(
                      data ? base : "quotes",
                      data ? "PATCH" : "POST",
                      data ? { ...e, input } : { requestKey: key, input },
                    );
                    setEdit(false);
                    if (!data) go(root + "/" + saved.id, true, true);
                    await refresh();
                  })}
                cancel={() => data ? setEdit(false) : go(root, false, true)}
              />
            )
            : data && r && t && (
              <>
                <div className="crm-moves">
                  {!data.archivedAt && current && (r.frozenAt
                    ? (
                      <button disabled={busy} onClick={() => void act(() => action("revisions", e))}>
                        새 판 만들기
                      </button>
                    )
                    : (
                      <button
                        onClick={() => {
                          setPreview(undefined);
                          setEdit(true);
                        }}
                      >
                        편집
                      </button>
                    ))}
                  {(!t.useSeal || owner || data.approvedForSeal) ? (
                    <>
                      <button disabled={busy} onClick={() => void act(show)}>PDF 미리보기</button>
                      <a className="crm-action" href={pdfPath + "&download=1"} download>PDF 다운로드</a>
                    </>
                  ) : <span>직인 PDF는 대표가 열 수 있습니다.</span>}
                  {current && (
                    <button
                      disabled={busy}
                      onClick={() => void act(() => action(data.archivedAt ? "restore" : "archive", e))}
                    >
                      {data.archivedAt ? "복원" : "보관"}
                    </button>
                  )}
                </div>
                {preview && (!t.useSeal || owner || data.approvedForSeal) && (
                  <section>
                    <h2>PDF 미리보기</h2>
                    <a href={preview.url} target="_blank" rel="noreferrer">PDF 크게 열기</a>
                    <iframe title="견적서 PDF 미리보기" src={preview.url} />
                    {current && !r.frozenAt && !data.archivedAt && (
                      <button
                        disabled={busy}
                        onClick={() => void act(() => action("freeze", { ...e, hash: preview.hash }))}
                      >
                        이 PDF로 원본 고정
                      </button>
                    )}
                  </section>
                )}
                <p>
                  {t.clientName} · {t.siteName ?? "현장 미지정"} ·{" "}
                  <ErpLink href={"/erp/crm/" + data.opportunityId}>연결된 기회</ErpLink>
                </p>
                <p>작성 {t.writtenOn} · 유효 {t.validUntil} · {t.useSeal ? "직인 사용" : "무직인"}</p>
                <ul className="crm-tasks">
                  {t.lines.map((l, i) => (
                    <li key={i}>
                      <strong>{l.name}</strong>
                      <p>
                        {l.quantity}
                        {l.unit} × {won(l.unitSupply)} − 할인 {won(l.discount)} = {won(l.supplyAmount)}
                      </p>
                    </li>
                  ))}
                </ul>
                <p>
                  공급가 {won(t.supply)} · {t.tax === null ? "면세 (세액 해당 없음)" : "부가세 " + won(t.tax)}
                </p>
                <strong>{t.serviceKind === "monthly" ? "월 합계" : "합계"} {won(t.total)}</strong>
                <dl className="crm-facts">
                  {[
                    ["공급자 업종", t.industry],
                    ["고객 수신 이메일", t.recipient],
                    ["업무 범위·계약 조건", t.serviceTerms.description],
                    ["시작일", t.serviceTerms.startOn],
                    ["종료일", t.serviceTerms.endOn],
                    ...(t.serviceKind === "monthly"
                      ? [["방문 주기", t.serviceTerms.visitCycle], [
                        "자동 갱신",
                        t.serviceTerms.autoRenew ? t.serviceTerms.renewMonths + "개월" : "없음",
                      ]]
                      : []),
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>{v ?? "미등록"}</dd>
                    </div>
                  ))}
                </dl>
                {current && !data.archivedAt && r.frozenAt && t.templateVersion!=="견적-2" && <p>전자서명 약정이 포함된 새 견적 판을 만들어 주세요.</p>}
                <SignaturePanel key={data.id + "/" + r.revision} defaultReplyTo={t.supplier.email} id={data.id} revision={r.revision} version={r.contentVersion} canRequest={!!(current&&!data.archivedAt&&r.frozenAt&&t.templateVersion==="견적-2")} staffId={staffId} owner={owner}/>
                <DriveDestination key={r.id} id={r.id}/><DriveFiles entity="quote" id={data.id} canAttach={owner || !!(current && !r.frozenAt && !t.useSeal && data.assignedTo===staffId)} archived={!!data.archivedAt}/>
                <h2>판 이력</h2>
                <nav className="crm-moves">
                  {data.revisions.map((v) => (
                    <ErpLink key={v.revision} href={root + "/" + data.id + "?revision=" + v.revision}>
                      {v.revision}판 · {v.frozenAt ? "원본 고정" : "초안"}
                    </ErpLink>
                  ))}
                </nav>
              </>
            )}
        </article>
        {data && <Chatter entity="quote" id={data.id} />}
      </div>
    </main>
  );
}
function QuoteEditor(
  { data, initialOpportunity, busy, save, cancel, owner }: {
    owner: boolean;
    data?: Detail;
    initialOpportunity: string;
    busy: boolean;
    save: (input: unknown, key: string) => Promise<void>;
    cancel: () => void;
  },
) {
  const t = data?.rev.terms,
    [opId, setOp] = useState(data?.opportunityId ?? initialOpportunity),
    [site, setSite] = useState(data?.rev.siteId ?? ""),
    [lines, setLines] = useState(() => linesFrom(t)),
    [kind, setKind] = useState(t?.serviceKind ?? "once"),
    [tax, setTax] = useState<QuoteFields["taxType"] | "">(t?.taxType ?? ""),
    [dirty, setDirty] = useState(false),
    [key] = useState(() => crypto.randomUUID());
  const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10),
    [written, setWritten] = useState(t?.writtenOn ?? today),
    [valid, setValid] = useState(t?.validUntil ?? defaultValidity(today)),
    [renew, setRenew] = useState(t?.serviceTerms.autoRenew ?? false);
  const options = useErpQuery<{ id: string; title: string }[]>("opportunities"),
    op = useErpQuery<Opportunity & { clientName: string }>("opportunities/" + opId, !!opId),
    client = useErpQuery<ClientDetail>("clients/" + op.data?.clientId, !!op.data?.clientId),
    settings = useErpQuery<{ hasSeal: boolean; sealError?: string }>("quotes/settings", owner);
  useDirty(dirty, true);
  const field = (name: string, label: string, type: string, value?: string | number) => (
    <label>
      {label}
      <input type={type} name={name} defaultValue={value} />
    </label>
  );
  let amounts;
  try {
    if (tax) amounts = quoteAmounts(lines, tax);
  } catch {}
  const update = (i: number, values: Partial<typeof lines[number]>) =>
    setLines((ls) => ls.map((l, j) => i === j ? { ...l, ...values } : l));
  function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (!op.data?.clientId) return;
    const f = new FormData(ev.currentTarget);
    const str = (k: string) => String(f.get(k) ?? "").trim();
    void save({
      opportunityId: opId,
      clientId: op.data.clientId,
      siteId: site || null,
      title: str("title"),
      industry: str("industry"),
      recipient: str("recipient") || null,
      writtenOn: written,
      validUntil: valid,
      lines,
      taxType: tax,
      serviceKind: kind,
      useSeal: f.has("seal"),
      serviceTerms: {
        description: str("description") || undefined,
        startOn: str("startOn") || undefined,
        endOn: str("endOn") || undefined,
        ...(kind === "monthly" &&
          {
            visitCycle: str("cycle") || undefined,
            autoRenew: renew,
            renewMonths: Number(str("months") || 1),
            noticeDays: Number(str("notice") || 30),
            partialMonthRule: str("partial"),
          }),
      },
    }, key);
  }
  return (
    <form className="quote-editor" onChange={() => setDirty(true)} onSubmit={submit}>
      <label>
        기회<select
          value={opId}
          required
          disabled={!!data}
          onChange={(e) => {
            setOp(e.target.value);
            setSite("");
          }}
        >
          <option value="">기회 선택</option>
          {options.data?.map((o) => <option value={o.id} key={o.id}>{o.title}</option>)}
        </select>
      </label>
      {op.data && (
        <p>
          {op.data.clientName ?? "기회에 거래처를 먼저 연결해 주세요."} ·{" "}
          <ErpLink href={"/erp/crm/" + opId}>기회 열기</ErpLink>
        </p>
      )}
      <label>
        현장<select value={site} onChange={(e) => setSite(e.target.value)}>
          <option value="">미지정</option>
          {client.data?.sites.filter((s) => !s.archivedAt).map((s) => (
            <option value={s.id} key={s.id}>{s.name}</option>
          ))}
        </select>
      </label>
      <label>
        견적 제목<input name="title" required maxLength={160} defaultValue={t?.title} />
      </label>
      <label>
        공급자 업종<select name="industry" defaultValue={t?.industry ?? billIndustries[0]}>
          {billIndustries.map((v) => <option key={v}>{v}</option>)}
        </select>
      </label>
      {field("recipient", "고객 수신 이메일", "email", t?.recipient ?? undefined)}
      <label>
        작성일<input
          type="date"
          required
          value={written}
          onChange={(e) => {
            const d = e.target.value;
            if (d && valid === defaultValidity(written || today)) setValid(defaultValidity(d));
            setWritten(d);
          }}
        />
      </label>
      <label>
        유효일<input
          type="date"
          required
          min={written}
          value={valid}
          onChange={(e) => setValid(e.target.value)}
        />
      </label>
      <label>
        계약 유형<select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
          <option value="once">단건</option>
          <option value="monthly">정기관리 · 월정액</option>
        </select>
      </label>
      <label>
        세금 유형<select required value={tax} onChange={(e) => setTax(e.target.value as typeof tax)}>
          <option value="">선택</option>
          <option value="TAXABLE">과세</option>
          <option value="TAX_FREE">면세</option>
        </select>
      </label>
      <section className="quote-wide">
        <h2>품목</h2>
        {lines.map((l, i) => (
          <fieldset className="quote-line" key={i}>
            <legend>{i + 1}번째 품목</legend>
            <label>
              품목명<input
                required
                value={l.name}
                maxLength={160}
                onChange={(e) => update(i, { name: e.target.value })}
              />
            </label>
            <label>
              단위<select
                value={l.unit}
                onChange={(e) => update(i, { unit: e.target.value as typeof l.unit })}
              >
                {units.map((u) => <option key={u}>{u}</option>)}
              </select>
            </label>
            {(["quantity", "unitSupply", "discount"] as const).map((k) => (
              <label key={k}>
                {{ quantity: "수량", unitSupply: "공급 단가", discount: "줄 할인" }[k]}
                <input
                  type="number"
                  step="1"
                  min={k === "quantity" ? 1 : 0}
                  required
                  value={Number.isNaN(l[k]) ? "" : l[k]}
                  onChange={(e) => update(i, { [k]: e.target.valueAsNumber })}
                />
              </label>
            ))}
            <button
              type="button"
              disabled={lines.length === 1}
              onClick={() => {
                setDirty(true);
                setLines((ls) => ls.filter((_, j) => j !== i));
              }}
            >
              줄 삭제
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          disabled={lines.length >= 16}
          onClick={() => {
            setDirty(true);
            setLines((ls) => [...ls, freshLine()]);
          }}
        >
          품목 추가
        </button>
        <p>
          {amounts
            ? (kind === "monthly" ? "월 합계 " : "합계 ") + won(amounts.total)
            : "세금 유형·수량·단가·할인을 확인해 주세요."}
        </p>
      </section>
      {field("startOn", "시작일", "date", t?.serviceTerms.startOn)}
      {field("endOn", "종료일", "date", t?.serviceTerms.endOn)}
      {kind === "monthly" && (
        <>
          {field("cycle", "방문 주기", "text", t?.serviceTerms.visitCycle)}
          <label>
            일부 월 금액<select name="partial" defaultValue={t?.serviceTerms.partialMonthRule ?? "confirm"}>
              <option value="confirm">별도 확인</option>
              <option value="prorate">일할 계산</option>
              <option value="full">월 전액</option>
            </select>
          </label>
          <label>
            <input type="checkbox" checked={renew} onChange={(e) => setRenew(e.target.checked)} /> 자동 갱신
          </label>
          {renew && (
            <>
              {field("months", "갱신 단위 (개월)", "number", t?.serviceTerms.renewMonths ?? 1)}
              {field("notice", "해지 통보기한 (일)", "number", t?.serviceTerms.noticeDays ?? 30)}
            </>
          )}
        </>
      )}
      <label className="quote-wide">
        업무 범위·계약 조건<textarea
          name="description"
          maxLength={4000}
          defaultValue={t?.serviceTerms.description}
        />
      </label>
      {owner && settings.data?.hasSeal ? (
        <label><input type="checkbox" name="seal" defaultChecked={t?.useSeal} /> 등록된 직인 사용</label>
      ) : <p>{owner
        ? settings.isPending ? "직인 확인 중" : settings.isError ? "직인 설정을 확인할 수 없습니다." : settings.data?.sealError ?? "무직인 (직인 미등록)"
        : t?.useSeal ? "저장하면 직인이 해제됩니다. 직인은 대표만 사용할 수 있습니다." : "무직인 (대표만 직인 사용 가능)"}</p>}
      <div className="quote-wide crm-moves">
        <button className="crm-primary" disabled={busy || !amounts || !op.data?.clientId || (owner && settings.isPending)}>초안 저장</button>
        <button type="button" onClick={cancel}>취소</button>
      </div>
    </form>
  );
}
