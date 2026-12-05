import {ExtraSources} from "./VisitExtras";
import { BillPayments } from "./Payments";
import { useQuery } from "@tanstack/react-query";
import { cloneElement, useId, useRef, useState, type FormEvent, type ReactElement, type ReactNode } from "react";
import type { ClientDetail, ErpClient, ErpStaff } from "@shared/erp-schema";
import { approvalStateLabels, billStatuses, billStatusLabels, taxTypeLabels, taxTypes } from "@shared/erp-options";
import { billAmounts, lineAmounts, singleLine, billIndustries, deadlineLabel, monthEnd, type Deadline, type TaxType } from "@shared/erp-billing";
import type { BillingService } from "../../../server/erp/billing-service";
import type { billDetail, listBills } from "../../../server/erp/bill-reads";
import { Busy, Chatter, Breadcrumbs, Failure } from "./components";
import { useErpQuery, useWorkspaceRequest, useRefresh } from "./api";
import { ErpLink, go, useDirty } from "./navigation";
import "./billing.css";

type Detail = NonNullable<Awaited<ReturnType<typeof billDetail>>>;
type List = Awaited<ReturnType<typeof listBills>>;
type Preview = Awaited<ReturnType<BillingService["preview"]>>;
type Snap = Preview["snapshot"];
type Approval = Awaited<ReturnType<BillingService["approval"]>>;
const money = (n: number | null | undefined) => (n == null ? "미상" : n.toLocaleString("ko-KR") + "원");
const taxLabel = (s: TaxType | null) => (s ? taxTypeLabels[s] : "미선택");
const statusLabel = (s: Detail["status"]) => (s === "approved" ? "승인됨 (발행 대기)" : billStatusLabels[s]);
const yrMonth = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit" }).format(new Date());
function useAction() {
  const send = useWorkspaceRequest(),
    refresh = useRefresh(),
    lock = useRef(false);
  const [error, setError] = useState<unknown>(),
    [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      lock.current = false;
      setBusy(false);
      await refresh();
    }
  }
  return { send, run, busy, feedback: error ? <Failure error={error} /> : null };
}
function Field({ name, children }: { name: string; children: ReactElement<{ id?: string }> }) {
  const id = useId();
  return (
    <div className="billing-field">
      <label htmlFor={id}>{name}</label>
      {cloneElement(children, { id })}
    </div>
  );
}
function Page({ title, children, tools }: { title: string; children: ReactNode; tools?: ReactNode }) {
  return (
    <section className="billing-page">
      <Breadcrumbs links={[{ text: "청구", href: "/erp/bills" }, { text: title }]} />
      <header className="billing-head">
        <h1>{title}</h1>
        <nav>{tools}</nav>
      </header>
      {children}
    </section>
  );
}
function Due({ id, enabled = true }: { id: string; enabled?: boolean }) {
  const send = useWorkspaceRequest(),
    path = "bills/" + id + "/issue-deadline";
  const due = useQuery({
    queryKey: [path],
    queryFn: ({ signal }) => send<Deadline>(path, "GET", undefined, signal),
    enabled,
    staleTime: 0,
    gcTime: 0,
  });
  return (
    <span className="billing-due" title={due.data?.issueDueDate}>
      {due.data
        ? deadlineLabel(due.data.days) + " · " + due.data.issueDueDate
        : !enabled
          ? "작성일 없음"
          : due.isFetching
            ? "기한 조회 중"
            : "기한 확인 필요"}
    </span>
  );
}
function Amounts({
  supply,
  tax,
  total,
  type,
}: {
  supply: number | null;
  tax: number | null;
  total: number | null;
  type: TaxType | null;
}) {
  return (
    <dl className="billing-amounts">
      <div>
        <dt>공급가액</dt>
        <dd>{money(supply)}</dd>
      </div>
      <div>
        <dt>세액</dt>
        <dd>{type === "TAX_FREE" ? "면세 · 세액 없음" : money(tax)}</dd>
      </div>
      <div>
        <dt>합계</dt>
        <dd>{money(total)}</dd>
      </div>
    </dl>
  );
}
export function BillsPage({ me }: { me: ErpStaff }) {
  const [filters, setFilters] = useState(() => ({
      q: "",
      status: billStatuses.find((s) => s === new URLSearchParams(window.location.search).get("status")) ?? "",
      month: "",
      clientId: "",
      group: "",
      sort: "date_desc",
    })),
    [page, setPage] = useState(1);
  const query = new URLSearchParams({
    ...Object.fromEntries(Object.entries(filters).filter(([, v]) => v)),
    page: String(page),
    pageSize: "15",
  });
  const list = useErpQuery<List>("bills?" + query),
    clients = useErpQuery<ErpClient[]>("clients");
  const set = (key: keyof typeof filters, v: string) => {
    setPage(1);
    setFilters({ ...filters, [key]: v });
  };
  const rows = list.data?.items ?? [],
    groups = list.data?.groups ?? [];
  function card(b: List["items"][number]) {
    return (
      <li key={b.id}>
        <ErpLink className="bill-list-row" href={"/erp/bills/" + b.id}>
          <span>
            <small>
              {b.billNo ?? "번호 없음"} · {b.clientName ?? "거래처 미연결"}
            </small>
            <strong>{b.title || b.itemName || "제목 없음"}</strong>
          </span>
          <span>
            {b.writtenOn ?? "날짜 없음"}
            <small>
              <Due id={rows.find((r) => r.writtenOn === b.writtenOn)!.id} enabled={!!b.writtenOn} />
            </small>
          </span>
          <span>
            {money(b.totalAmount)}
            <small>{statusLabel(b.status)}</small>
          </span>
        </ErpLink>
      </li>
    );
  }
  return (
    <Page
      title="청구 목록"
      tools={
        <>
          {me.role === "owner" && <ErpLink href="/erp/approvals">승인함</ErpLink>}
          <ErpLink className="bill-primary" href="/erp/bills/new">
            새 청구
          </ErpLink>
        </>
      }
    >
      <div className="billing-filters">
        <Field name="검색">
          <input value={filters.q} placeholder="제목·번호·거래처" onChange={(e) => set("q", e.target.value)} />
        </Field>
        <Field name="상태">
          <select value={filters.status} onChange={(e) => set("status", e.target.value)}>
            <option value="">전체</option>
            {billStatuses.map((s) => (
              <option key={s} value={s}>
                {billStatusLabels[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field name="작성월">
          <input type="month" value={filters.month} onChange={(e) => set("month", e.target.value)} />
        </Field>
        <Field name="거래처">
          <select value={filters.clientId} onChange={(e) => set("clientId", e.target.value)}>
            <option value="">전체</option>
            {clients.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field name="묶기">
          <select value={filters.group} onChange={(e) => set("group", e.target.value)}>
            <option value="">묶지 않음</option>
            <option value="status">상태</option>
            <option value="month">작성월</option>
            <option value="client">거래처</option>
          </select>
        </Field>
        <Field name="정렬">
          <select value={filters.sort} onChange={(e) => set("sort", e.target.value)}>
            <option value="date_desc">작성일 최신순</option>
            <option value="date">작성일순</option>
            <option value="amount_desc">합계 큰 순</option>
            <option value="updated">수정순</option>
          </select>
        </Field>
      </div>
      {list.isPending ? (
        <Busy />
      ) : list.error ? (
        <Failure error={list.error} />
      ) : rows.length === 0 ? (
        <p>조건에 맞는 청구가 없습니다.</p>
      ) : groups.length ? (
        groups.map((g) => (
          <section key={g.key ?? ""}>
            <h2>{g.label}</h2>
            <ul className="bill-list">{rows.filter((r) => g.ids.includes(r.id)).map(card)}</ul>
          </section>
        ))
      ) : (
        <ul className="bill-list">{rows.map(card)}</ul>
      )}
      <nav className="billing-actions">
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          이전
        </button>
        <span>{page}페이지</span>
        <button disabled={!list.data?.hasMore} onClick={() => setPage(page + 1)}>
          다음
        </button>
      </nav>
    </Page>
  );
}
export function BillForm({ bill, onDone }: { bill?: Detail; onDone?(): void }) {
  const initialMonth = bill ? (bill.supplyMonth?.slice(0, 7) ?? "") : yrMonth();
  const [form, setForm] = useState({
    title: bill?.title ?? "",
    clientId: bill?.clientId ?? "",
    siteId: bill?.siteId ?? "",
    supplyMonth: initialMonth,
    writtenOn: bill ? (bill.writtenOn ?? "") : monthEnd(initialMonth),

    industry: bill?.industry ?? "정기 식물관리",
    taxType: bill?.taxType ?? "",

  });
  const [lines,setLines]=useState(()=> (bill?.lineItems ?? singleLine(bill?.itemName,bill?.supplyAmount) ??
    [{name:bill?.itemName ?? "",supplyAmount:bill?.supplyAmount ?? null}]).map(line=>({
      key:crypto.randomUUID(),name:line.name,amount:line.supplyAmount == null ? "" : String(line.supplyAmount)})));
  function editLine(key:string,fields:{name?:string;amount?:string}) {
    setDirty(true);
    setLines(rows=>rows.map(row=>row.key===key?{...row,...fields}:row));
  }
  const [base] = useState(() => bill && { expectedVersion: bill.contentVersion, expectedStatus: bill.status });
  const [key] = useState(() => crypto.randomUUID()),
    [dirty, setDirty] = useState(false);
  const { send, run, busy, feedback } = useAction();
  useDirty(dirty);
  const clients = useErpQuery<ErpClient[]>("clients"),
    client = useErpQuery<ClientDetail>("clients/" + form.clientId, !!form.clientId);
  function change(k: keyof typeof form, v: string) {
    setDirty(true);
    setForm({
      ...form,
      [k]: v,
      ...(k === "clientId" && { siteId: "" }),
      ...(k === "supplyMonth" &&
        (!form.writtenOn || form.writtenOn === monthEnd(form.supplyMonth)) && { writtenOn: monthEnd(v) }),
    });
  }
  const type=(form.taxType || null) as TaxType|null;
  const lineItems=lines.map(row=>({name:row.name.trim(),supplyAmount:Number(row.amount)}));
  const {supply,tax,total}=lineAmounts(lineItems,type);
  function submit(e: FormEvent) {
    e.preventDefault();
    void run(async () => {
      const data = {
        ...form,
        clientId: form.clientId || null,
        siteId: form.siteId || null,
        lineItems,
        taxType: type,
        writtenOn: form.writtenOn || null,
        supplyMonth: form.supplyMonth ? form.supplyMonth + "-01" : null,
      };
      const result = await send<{ id: string }>(bill ? "bills/" + bill.id : "bills", bill ? "PATCH" : "POST", {
        ...data,
        ...(base ?? { requestKey: key }),
      });
      setDirty(false);
      if (onDone) onDone();
      else go("/erp/bills/" + result.id, false, true);
    });
  }
  return (
    <form onSubmit={submit} className="bill-panel">
      <div className="billing-grid">
        <Field name="청구 제목">
          <input required maxLength={200} value={form.title} onChange={(e) => change("title", e.target.value)} />
        </Field>
        <Field name="거래처">
          <select value={form.clientId} onChange={(e) => change("clientId", e.target.value)}>
            <option value="">미선택</option>
            {clients.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field name="현장">
          <select disabled={!form.clientId} value={form.siteId} onChange={(e) => change("siteId", e.target.value)}>
            <option value="">미선택</option>
            {client.data?.sites
              .filter((s) => !s.archivedAt)
              .map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
          </select>
        </Field>
        <Field name="공급월">
          <input type="month" value={form.supplyMonth} onChange={(e) => change("supplyMonth", e.target.value)} />
        </Field>
        <Field name="작성일">
          <input type="date" value={form.writtenOn} onChange={(e) => change("writtenOn", e.target.value)} />
        </Field>
        <Field name="계산서 업종">
          <select value={form.industry} onChange={(e) => change("industry", e.target.value)}>
            {billIndustries.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </select>
        </Field>
        <Field name="과세유형">
          <select value={form.taxType} onChange={(e) => change("taxType", e.target.value)}>
            <option value="">선택하세요</option>
            {taxTypes.map((t) => (
              <option key={t} value={t}>
                {taxTypeLabels[t]}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <fieldset className="billing-lines">
        <legend>품목</legend>
        {lines.map((row,i)=><div className="billing-line" key={row.key}>
          <Field name={`품목 ${i+1} 이름`}><input required maxLength={200} value={row.name} onChange={e=>editLine(row.key,{name:e.target.value})}/></Field>
          <Field name={`품목 ${i+1} 공급가액 (원)`}><input required type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1" inputMode="numeric"
            value={row.amount} onChange={e=>editLine(row.key,{amount:e.target.value})}/></Field>
          <span>세액 {type==="TAX_FREE"?"해당 없음":money(billAmounts(Number(row.amount),type).tax)}</span>
          <button type="button" aria-label={`품목 ${i+1} 삭제`} disabled={lines.length===1}
            onClick={()=>{setDirty(true);setLines(rows=>rows.filter(l=>l.key!==row.key));}}>삭제</button>
        </div>)}
        <button type="button" disabled={lines.length>=16} onClick={()=>{setDirty(true);setLines(rows=>[...rows,{key:crypto.randomUUID(),name:"",amount:""}]);}}>품목 추가</button>
      </fieldset>
      <p>과세·면세 구분은 세무사 확인 권장</p>
      <Amounts supply={supply} tax={tax} total={total} type={type} />
      {feedback}
      <div className="billing-actions">
        <button disabled={busy} className="bill-primary">
          저장
        </button>
        {onDone && (
          <button type="button" onClick={onDone}>
            닫기
          </button>
        )}
      </div>
    </form>
  );
}
export function NewBill() {
  return (
    <Page title="새 청구">
      <BillForm />
    </Page>
  );
}
function SnapshotView({ value }: { value: Snap }) {
  const v = value.invoice;
  return (
    <>
      <dl className="billing-spec">
        <dt>청구 제목</dt>
        <dd>{value.title}</dd>
        <dt>발행 환경</dt>
        <dd>{value.environment === "live" ? "운영" : "테스트"}</dd>
        <dt>거래처 / 현장</dt>
        <dd>
          {value.clientName} / {value.siteName ?? "미선택"}
        </dd>
        <dt>공급자</dt>
        <dd>
          {v.supplier.organizationName} · {v.supplier.businessType} / {v.supplier.businessItem}
        </dd>
        <dt>공급받는 자</dt>
        <dd>
          {v.supplied.organizationName} · {v.supplied.identificationNumber} · {v.supplied.representativeName}
        </dd>
        <dt>수신 이메일</dt>
        <dd>{v.supplied.managers[0].email}</dd>
        <dt>거래처 주소</dt>
        <dd>{v.supplied.address ?? "미입력"}</dd>
        <dt>거래처 업태 / 종목</dt>
        <dd>
          {v.supplied.businessType ?? "미입력"} / {v.supplied.businessItem ?? "미입력"}
        </dd>
        <dt>공급월 / 작성일</dt>
        <dd>
          {value.supplyMonth?.slice(0, 7)} / {v.date}
        </dd>
        <dt>품목 / 유형</dt>
        <dd>
          {taxLabel(v.taxType)}
          <ol>{v.items.map((line,i)=><li key={i}>{line.name} · 공급가액 {money(line.supplyCost)} · 세액 {v.taxType==="TAX_FREE"?"해당 없음":money(line.tax)}</li>)}</ol>
        </dd>
      </dl>
      <Amounts supply={value.supplyAmount} tax={value.taxAmount} total={value.totalAmount} type={v.taxType} />
    </>
  );
}
function RequestPanel({ bill, onDone }: { bill: Detail; onDone(): void }) {
  const preview = useErpQuery<Preview>(`bills/${bill.id}/approval-preview`);
  const [key] = useState(() => crypto.randomUUID()),
    [confirmed, setConfirmed] = useState("");
  const { run, send, busy, feedback } = useAction();
  if (!preview.data) return preview.error ? <Failure error={preview.error} /> : <Busy />;
  const { snapshot, duplicates } = preview.data,
    ids = duplicates.map((d) => d.id),
    match = ids.join(",");
  return (
    <section className="bill-panel">
      <h2>승인 요청 내용 확인</h2>
      <SnapshotView value={snapshot} />
      {ids.length > 0 && (
        <div className="bill-warning">
          <strong>같은 거래처·공급월·금액의 발행 완료 건이 있습니다.</strong>
          <ul>
            {duplicates.map((d) => (
              <li key={d.id}>
                <ErpLink href={"/erp/bills/" + d.id}>
                  {d.billNo ?? "청구"} · {d.writtenOn} · {money(d.supplyAmount)}
                </ErpLink>
              </li>
            ))}
          </ul>
          <label>
            <input
              type="checkbox"
              checked={confirmed === match}
              onChange={(e) => setConfirmed(e.target.checked ? match : "")}
            />{" "}
            별도 거래임을 확인했습니다
          </label>
        </div>
      )}
      {feedback}
      <div className="billing-actions">
        <button
          className="bill-primary"
          disabled={busy || confirmed !== match || snapshot.version !== bill.contentVersion}
          onClick={() =>
            run(async () => {
              await send(`bills/${bill.id}/request-approval`, "POST", {
                expectedVersion: snapshot.version,
                requestKey: key,
                duplicateIds: ids,
              });
              onDone();
            })
          }
        >
          대표에게 승인 요청
        </button>
        <button onClick={onDone}>닫기</button>
      </div>
    </section>
  );
}
function Resolve({ bill }: { bill: Detail }) {
  const [target, setTarget] = useState("issued"),
    [environment, setEnvironment] = useState(""),
    [reason, setReason] = useState(""),
    [confirmed, setConfirmed] = useState(false);
  const { send, run, busy, feedback } = useAction();
  return (
    <form
      className="bill-panel"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await send(`bills/${bill.id}/resolve-review`, "POST", {
            expectedVersion: bill.contentVersion,
            target,
            environment,
            reason,
            confirmed,
          });
        });
      }}
    >
      <h2>이관 자료 확인</h2>
      <p>
        노션 발행 상태 · {bill.notionStatus ?? "기록 없음"} / 계산서 발행 표시 ·{" "}
        {bill.notionInvoiced == null ? "기록 없음" : bill.notionInvoiced ? "체크됨" : "해제됨"} / 기존 발행키 ·{" "}
        {bill.hasIssuanceKey ? "있음" : "없음"}
      </p>
      <div className="billing-grid">
        <Field name="원본 확인 결과">
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            {(["issued", "issuing", "failed", "draft"] as const).map((s) => (
              <option key={s} value={s}>
                {billStatusLabels[s]}
              </option>
            ))}
          </select>
        </Field>
        <Field name="원래 발행 환경">
          <select required value={environment} onChange={(e) => setEnvironment(e.target.value)}>
            <option value="">선택하세요</option>
            <option value="test">테스트</option>
            <option value="live">운영</option>
          </select>
        </Field>
        <Field name="증빙 출처와 판단 사유">
          <textarea required value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
      <label>
        <input required type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> 원본과 볼타
        기록을 확인했습니다
      </label>
      {feedback}
      <button disabled={busy}>결과 저장</button>
    </form>
  );
}
export function BillPage({ id, me }: { id: string; me: ErpStaff }) {
  const source=useErpQuery<{contractId:string;month:string}|null>("bills/"+id+"/contract-source");
  const q = useErpQuery<Detail>("bills/" + id),
    [panel, setPanel] = useState(""),
    [reason, setReason] = useState("");
  const { send, run, busy, feedback } = useAction();
  if (!q.data) return q.error ? <Failure error={q.error} /> : <Busy />;
  const bill = q.data,
    st = bill.status,
    owner = me.role === "owner",
    editable = ["draft", "requested", "approved"].includes(st);
  const recent = bill.latestApproval;
  const action = (name: string) =>
    run(async () => {
      await send(`bills/${id}/${name}`, "POST", {
        expectedVersion: bill.contentVersion,
        ...(reason.trim() && { reason: reason.trim() }),
      });
      setPanel("");
      setReason("");
    });
  return (
    <Page title={bill.title ?? "청구 상세"} tools={owner ? <ErpLink href="/erp/approvals">승인함</ErpLink> : null}>
      <div className="billing-detail">
        <div>
          <section className="bill-panel">
            <small>{bill.billNo ?? "번호 없음"}</small>
            <ExtraSources id={id}/>
            {source.data && <p><ErpLink href={"/erp/contracts/"+source.data.contractId}>계약 출처 · {source.data.month.slice(0,7)}</ErpLink></p>}
            <h2>{statusLabel(st)}</h2>
            <ol className="billing-progress" aria-label="발행 진행">
              {(["draft", "requested", "approved", "issuing", "issued"] as const).map((s) => (
                <li key={s} aria-current={s === st ? "step" : undefined}>
                  {billStatusLabels[s]}
                </li>
              ))}
            </ol>
            <dl className="billing-spec">
              <dt>거래처</dt>
              <dd>
                {bill.clientId ? (
                  <ErpLink href={"/erp/clients/" + bill.clientId}>{bill.clientName}</ErpLink>
                ) : (
                  bill.customerNames?.join(", ") || "미연결"
                )}
              </dd>
              <dt>현장</dt>
              <dd>{bill.siteId ? <ErpLink href={"/erp/sites/" + bill.siteId}>{bill.siteName}</ErpLink> : "미선택"}</dd>
              <dt>공급월 / 작성일</dt>
              <dd>
                {bill.supplyMonth?.slice(0, 7) ?? "미상"} / {bill.writtenOn ?? "미상"}
              </dd>
              <dt>발행 기한</dt>
              <dd>
                <Due id={id} enabled={!!bill.writtenOn} />
              </dd>
              {bill.memo && <><dt>청구 메모</dt><dd>{bill.memo}</dd></>}
              <dt>품목 / 유형</dt>
              <dd>
                {taxLabel(bill.taxType)}
                {bill.lineItems?.length ? <ol>{bill.lineItems.map((line,i)=><li key={i}>{line.name} · 공급가액 {money(line.supplyAmount)} · 세액 {bill.taxType==="TAX_FREE"?"해당 없음":money(billAmounts(line.supplyAmount,bill.taxType).tax)}</li>)}</ol> : bill.itemName ?? "미입력"}
              </dd>
              <dt>업종</dt>
              <dd>{bill.industry ?? "미선택"}</dd>
              {recent && (
                <>
                  <dt>최근 결재</dt>
                  <dd>
                    {owner && recent.assignedTo === me.id ? (
                      <ErpLink href={"/erp/approvals/" + recent.id}>{approvalStateLabels[recent.state]}</ErpLink>
                    ) : (
                      approvalStateLabels[recent.state]
                    )}{" "}
                    {recent.decisionReason || recent.closedReason}
                  </dd>
                </>
              )}
              {bill.ntsTransactionId && (
                <>
                  <dt>국세청 승인번호</dt>
                  <dd>{bill.ntsTransactionId}</dd>
                </>
              )}
            </dl>
            <Amounts supply={bill.supplyAmount} tax={bill.taxAmount} total={bill.totalAmount} type={bill.taxType} />
            {bill.issueError && <p>{bill.issueError}</p>}
            {st === "issued" && (
              <p className="bill-warning">
                금액 오류를 새 청구로 다시 발행하지 마세요. 원본에 연결한 수정세금계산서로 정정합니다. 수정 발행은 다음
                단계에서 지원합니다.
              </p>
            )}
            {feedback}
            <div className="billing-actions">
              {editable && <button onClick={() => setPanel("edit")}>내용 수정</button>}
              {st === "draft" && (
                <button className="bill-primary" onClick={() => setPanel("request")}>
                  승인 요청
                </button>
              )}
              {((st === "requested" && (owner || recent?.requestedBy === me.id)) || (st === "approved" && owner)) && (
                <button onClick={() => setPanel("withdraw")}>철회</button>
              )}
              {st === "failed" && <button onClick={() => setPanel("reopen")}>초안으로 복귀</button>}
              {["draft", "failed"].includes(st) && <button onClick={() => setPanel("cancel")}>청구 취소</button>}
              {owner && ["approved", "issuing"].includes(st) && (
                <button disabled={busy} onClick={() => action(st === "issuing" ? "reconcile" : "retry-now")}>
                  {st === "issuing" ? "기존 발행 상태 대조" : "지금 다시 시도"}
                </button>
              )}
            </div>
          </section>
          {panel === "edit" && editable && <BillForm bill={bill} onDone={() => setPanel("")} />}
          {panel === "request" && st === "draft" && <RequestPanel bill={bill} onDone={() => setPanel("")} />}
          {["withdraw", "reopen", "cancel"].includes(panel) && (
            <div className="bill-panel">
              <Field name="처리 사유">
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              <button disabled={busy || !reason.trim()} onClick={() => action(panel)}>
                확인하고 처리
              </button>
              <button onClick={() => setPanel("")}>닫기</button>
            </div>
          )}
          <BillPayments id={id} owner={owner} issued={st==="issued"}/>
          {owner && st === "review" && <Resolve bill={bill} />}
        </div>
        <Chatter id={id} entity="bill" />
      </div>
    </Page>
  );
}
export function ApprovalInbox() {
  const q = useErpQuery<Awaited<ReturnType<BillingService["approvals"]>>>("approvals");
  return (
    <Page title="승인함" tools={<ErpLink href="/erp/bills">청구 목록</ErpLink>}>
      {q.error ? (
        <Failure error={q.error} />
      ) : !q.data ? (
        <Busy />
      ) : (
        <>
          {q.data.recovery && (q.data.recovery.ready > 0 || q.data.recovery.tracking > 0) && (
            <section className="bill-panel">
              <h2>발행 대기와 대조</h2>
              <div className="billing-actions">
                <ErpLink href="/erp/bills?status=approved">승인됨 {q.data.recovery.ready}건</ErpLink>
                <ErpLink href="/erp/bills?status=issuing">발행 중 {q.data.recovery.tracking}건</ErpLink>
              </div>
              {q.data.recovery.older > 0 && <p>접수 시도 후 30분 이상 지난 청구 {q.data.recovery.older}건</p>}
              {q.data.recovery.ready + q.data.recovery.tracking > 20 && (
                <p>한 번에 최대 20건을 처리합니다. 나머지 청구는 다음 대조 대상입니다.</p>
              )}
            </section>
          )}
          <h2>승인 대기 {q.data.pending}건</h2>
          <ul className="bill-list">
            {q.data.items.map((r) => (
              <li key={r.id}>
                <ErpLink className="bill-list-row" href={(r.kind==="visit_report_send"?"/erp/report-approvals/":r.kind==="quote_send"?"/erp/quote-approvals/":r.kind==="payple_withdrawal"?"/erp/payple/":"/erp/approvals/") + r.id}>
                  <span>
                    <small>
                      {r.clientName && r.clientName + " · "}{r.requester}
                    </small>
                    <strong>{r.title}</strong>
                  </span>
                  <span>
                    {r.requestedAt.slice(0, 10)}
                    <small>
                      {r.billId && <Due id={r.billId} />}
                    </small>
                  </span>
                  <span>
                    {r.kind!=="visit_report_send" && money(r.total)}
                    <small>{r.state==="consumed" && r.kind==="visit_report_send" ? "발송 승인 사용" : r.state==="consumed" && r.kind==="payple_withdrawal" ? "실행에 사용" : approvalStateLabels[r.state]} · {r.delivery}</small>
                  </span>
                </ErpLink>
              </li>
            ))}
          </ul>
          {!q.data.items.length && <p>접수된 결재가 없습니다.</p>}
        </>
      )}
    </Page>
  );
}
export function ApprovalPage({ id, me }: { id: string; me: ErpStaff }) {
  const q = useErpQuery<Approval>("approvals/" + id),
    [reason, setReason] = useState(""),
    [confirm, setConfirm] = useState(false);
  const { run, send, busy, feedback } = useAction();
  const [notice, setNotice] = useState("");
  if (!q.data) return q.error ? <Failure error={q.error} /> : <Busy />;
  const r = q.data,
    self = r.requestedBy === me.id;
  const changed = !r.matchesRequest;
  function decide(kind: string) {
    void run(async () => {
      const outcome = await send<{ issueNotice?: string }>("approvals/" + id + "/" + kind, "POST", {
        expectedVersion: r.version,
        ...(reason.trim() && { reason: reason.trim() }),
        ...(self && confirm && { reconfirmed: true }),
      });
      setNotice(outcome.issueNotice ?? "");
      setConfirm(false);
    });
  }
  return (
    <Page title={r.snapshot.title ?? "발행 결재"} tools={<ErpLink href="/erp/approvals">승인함</ErpLink>}>
      <section className="bill-panel">
        <h2>요청 당시 내용</h2>
        <p>
          {r.requester} · {approvalStateLabels[r.state]} · {r.billId && <Due id={r.billId} />}
        </p>
        <SnapshotView value={r.snapshot} />
        <p>청구 상태 · {statusLabel(r.billStatus)}</p>
        {notice && <p role="status">{notice}</p>}
        {r.decidedAt && (
          <p>
            {r.decider} · {new Date(r.decidedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}
          </p>
        )}
        <ErpLink href={"/erp/bills/" + r.billId}>현재 청구 보기</ErpLink>
        {changed ? (
          <section className="bill-warning">
            <h3>요청 후 내용 변경</h3>
            {r.current ? <SnapshotView value={r.current} /> : <p>현재 청구의 필수 발행정보를 확인해 주세요.</p>}
          </section>
        ) : (
          <p>현재 청구와 요청 내용이 일치합니다.</p>
        )}
        {r.reason && <p>처리 사유 · {r.reason}</p>}
        {r.state === "pending" && (
          <>
            <Field name={self ? "자기승인 또는 반려 사유" : "반려 사유"}>
              <textarea maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            {self && (
              <label>
                <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />{" "}
                수신처·작성일·유형·금액을 다시 확인했습니다
              </label>
            )}
            <div className="billing-actions">
              <button
                className="bill-primary"
                disabled={busy || changed || (self && (!reason.trim() || !confirm))}
                onClick={() => decide("approve")}
              >
                승인하고 발행
              </button>
              <button disabled={busy || !reason.trim()} onClick={() => decide("reject")}>
                반려
              </button>
            </div>
          </>
        )}
        {feedback}
      </section>
    </Page>
  );
}
