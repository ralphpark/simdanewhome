import { useRef, useState } from "react";
import { useSearch } from "wouter";
import { Archive, Building2, ChevronRight, FileText, MapPin, Pencil, Plus, RotateCcw, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ClientDetail, ErpChannel, ErpClient, ErpSite, StaffOption } from "@shared/erp-schema";
import { ErpError, errorText, useWorkspaceRequest, useErpQuery, useRefresh } from "./api";
import { Breadcrumbs, Busy, Chatter, Failure, Neighbors, SmartButton, StatusBar } from "./components";
import { ErpForm } from "./ErpForm";
import { groupedRows, listSearch, withSearch } from "./ErpList";
import { dateLabel, entities, groups, labels, type Kind, type Values } from "./fields";
import { ErpLink, go, useDirty } from "./navigation";

type Detail = ClientDetail | ErpSite | ErpChannel;
function fieldValues(kind: Kind, row?: Detail): Values {
  const values: Values = {};
  const source = row as unknown as Values | undefined;
  for (const group of groups[kind]) for (const field of group.fields) values[field.key] = source?.[field.key] ?? null;
  if (!row && kind === "clients") Object.assign(values, { status: "진행중", categories: [] });
  if (!row && kind === "sites") values.name = "본 현장";
  return values;
}
export function RecordPage({ kind, id }: { kind: Kind; id: string }) {
  const create = id === "new";
  const record = useErpQuery<Detail>(kind + "/" + id, !create);
  if (!create && record.isPending) return <Busy />;
  if (!create && record.isError && (!record.data || !(record.error instanceof ErpError && record.error.status === 401))) {
    return <Failure error={record.error} retry={record.refetch} />;
  }
  return <RecordContent key={kind + id} kind={kind} row={record.data} />;
}

function RecordContent({ kind, row }: { kind: Kind; row?: Detail }) {
  const request = useWorkspaceRequest();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const clientId = row && "clientId" in row ? row.clientId : params.get("clientId");
  const parent = useErpQuery<ClientDetail>("clients/" + clientId, kind === "sites" && Boolean(clientId));
  const staff = useErpQuery<StaffOption[]>("staff/options", kind !== "sites");
  const listKind = kind === "channels" ? "channels" : "clients";
  const listParams = new URLSearchParams(search);
  listParams.delete("clientId");
  // A bookmarked archived record should navigate within the archive.
  if (kind !== "sites" && row?.archivedAt) listParams.set("archived", "true");
  const listSuffix = listParams.toString();
  const newSiteParams = new URLSearchParams(listSuffix);
  if (row) newSiteParams.set("clientId", row.id);
  const siblings = useErpQuery<(ErpClient | ErpChannel)[]>(withSearch(listKind, listSearch(listKind, listSuffix)), kind !== "sites" && Boolean(row));
  const listPath = withSearch("/erp/" + listKind, listSuffix);
  const parentPath = withSearch("/erp/clients/" + clientId, listSuffix);
  const title = row ? "site" in row ? row.site : row.name : labels[kind] + " 만들기";
  const [edit, setEdit] = useState(!row);
  const [base, setBase] = useState(() => fieldValues(kind, row));
  const [values, setValues] = useState<Values>(base);
  const [error, setError] = useState<unknown>();
  const [fields, setFields] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const sitesRef = useRef<HTMLElement>(null);
  const patch = Object.fromEntries(Object.entries(values).filter(([key, v]) => JSON.stringify(base[key]) !== JSON.stringify(v)));
  const dirty = edit && Object.keys(patch).length > 0;
  useDirty(dirty, edit);
  const refresh = useRefresh();

  async function run(action: () => Promise<void>) {
    if (saving) return;
    setSaving(true); setError(undefined); setFields({}); setNotice("");
    try { await action(); }
    catch (err) {
      setError(err);
      if (err instanceof ErpError) {
        setFields(err.fields);
        const first = Object.keys(err.fields)[0];
        if (first) requestAnimationFrame(() => document.getElementById("field-" + first)?.focus());
      }
    } finally { setSaving(false); }
  }
  function beginEdit() {
    const next = fieldValues(kind, row);
    setBase(next); setValues(next); setEdit(true); setNotice(""); setError(undefined); setFields({});
  }
  function cancel() {
    if (dirty && !window.confirm("변경한 내용을 취소할까요?")) return;
    if (!row) go(kind === "sites" ? parentPath : listPath, true, true);
    else { setEdit(false); setFields({}); setError(undefined); }
  }
  async function save() {
    if (kind === "sites" && !row && !clientId) { setError(new ErpError(400, "거래처 상세 화면에서 현장을 추가해 주세요.")); return; }
    if (row && !dirty) { setEdit(false); return; }
    const missing: Record<string, string> = {};
    for (const section of groups[kind]) for (const field of section.fields) {
      if (field.required && !String(values[field.key] ?? "").trim()) missing[field.key] = field.label + " 항목을 입력해 주세요.";
    }
    const first = Object.keys(missing)[0];
    if (first) {
      setFields(missing); setError(new ErpError(400, "필수 항목을 확인해 주세요."));
      document.getElementById("field-" + first)?.focus();
      return;
    }
    await run(async () => {
      const payload = row ? patch : { ...Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)), ...(kind === "sites" && { clientId }) };
      const saved = await request<{ id: string }>(row ? kind + "/" + row.id : kind, row ? "PATCH" : "POST", payload);
      setEdit(false); setNotice("저장했습니다.");
      await refresh();
      if (!row) go(withSearch("/erp/" + kind + "/" + saved.id, listSuffix), true, true);
    });
  }
  const siteList = row && "sites" in row ? row.sites : [];
  const ids = kind === "sites" ? (parent.data?.sites ?? []).map(site => site.id)
    : Array.from(new Set(groupedRows(siblings.data ?? [], params.get("group")).flatMap(([, rows]) => rows.map(item => item.id))));
  return <><div className="erp-detail-nav"><Breadcrumbs links={[
    { text: labels[listKind], href: listPath },
    ...(kind === "sites" && clientId ? [{ text: parent.data?.name ?? "거래처 상세", href: parentPath }] : []),
    { text: title },
  ]} />{row && <Neighbors id={row.id} ids={ids} href={id => withSearch("/erp/" + kind + "/" + id, listSuffix)} />}</div>
    <header className="erp-page-heading"><div><h1>{title}</h1>{row && <p>{row.archivedAt ? "보관됨 · " : ""}최근 수정 {dateLabel(row.updatedAt)}</p>}</div>
      <div className="erp-actions">{edit ? <><Button variant="outline" type="button" onClick={cancel} disabled={saving}>취소</Button>
        <Button type="submit" form="erp-record-form" disabled={saving}><Save />{saving ? "저장 중…" : "저장"}</Button></>
        : row && <><Button variant="outline" type="button" disabled={saving} onClick={() => {
          if (!window.confirm(row.archivedAt ? "이 항목을 복원할까요?" : "이 항목을 보관함으로 옮길까요?")) return;
          void run(async () => {
            await request(`${kind}/${row.id}/${row.archivedAt ? "restore" : "archive"}`, "POST");
            await refresh(); setNotice(row.archivedAt ? "복원했습니다." : "보관했습니다.");
          });
        }}>{row.archivedAt ? <RotateCcw /> : <Archive />}{row.archivedAt ? "복원" : "보관"}</Button>
          {!row.archivedAt && <Button type="button" onClick={beginEdit} disabled={saving}><Pencil />편집</Button>}</>}</div></header>
    {kind === "clients" && <StatusBar value={String(edit || !row ? values.status : (row as ClientDetail).status)} disabled={saving || Boolean(row?.archivedAt)} onChange={status => {
      if (edit) setValues(v => ({ ...v, status }));
      else void run(async () => { await request(kind + "/" + row!.id, "PATCH", { status }); await refresh(); setNotice("상태를 변경했습니다."); });
    }} />}
    {notice && <p className="erp-success" role="status">{notice}</p>}
    {error != null && <Failure error={error} />}
    <div className={row ? "erp-detail-layout" : "erp-create-layout"}><div>
      {row && kind === "clients" && <div className="erp-smart-row"><SmartButton title="현장" value={(row as ClientDetail).siteCount} icon={<MapPin size={19} />}
        onClick={() => { sitesRef.current?.scrollIntoView({ block: "start" }); sitesRef.current?.focus({ preventScroll: true }); }} />
        <SmartButton title="청구" value="—" icon={<FileText size={19} />} disabled /></div>}
      {kind === "sites" && parent.data && <div className="erp-smart-row"><SmartButton title="거래처" value={parent.data.name} href={parentPath} icon={<Building2 size={19} />} /></div>}
      {parent.isError && <Failure error={parent.error} retry={parent.refetch} />}
      {staff.isError && <Failure error={staff.error} retry={staff.refetch} />}
      <form noValidate id="erp-record-form" onSubmit={e => { e.preventDefault(); void save(); }}>
        <ErpForm sections={groups[kind]} values={edit ? values : fieldValues(kind, row)} edit={edit} errors={fields} disabled={saving}
          staff={staff.data ?? []} onField={(key, v) => { setValues(current => ({ ...current, [key]: v })); setFields(current => ({ ...current, [key]: "" })); }} />
      </form>
      {row && kind === "clients" && <section className="panel erp-site-list" ref={sitesRef} tabIndex={-1}><header><h2><MapPin size={19} />연결된 현장</h2>
        {!row.archivedAt && <ErpLink className="erp-text-action" href={withSearch("/erp/sites/new", newSiteParams.toString())}><Plus size={17} />현장 추가</ErpLink>}</header>
        {siteList.length ? siteList.map(site => <ErpLink className="erp-site-card" key={site.id} href={withSearch("/erp/sites/" + site.id, listSuffix)}>
          <div><strong>{site.name}</strong><p>{[site.archivedAt && "보관됨", site.visitCycle, site.address].filter(Boolean).join(" · ") || "주소 미입력"}</p></div><ChevronRight size={18} /></ErpLink>)
          : <p className="erp-muted">아직 연결된 현장이 없습니다.</p>}</section>}
    </div>{row && <Chatter id={row.id} entity={entities[kind]} staff={staff.data} />}</div>
  </>;
}
