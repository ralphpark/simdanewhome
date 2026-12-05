import { SiteAssets } from "./SiteAssets";
import {DriveFiles} from "./Drive";
import { ClientFinance } from "./Payments";
import { useState, useSyncExternalStore } from "react";
import { useSearch } from "wouter";
import { Check, ChevronLeft, ChevronRight, MoreHorizontal, Plus } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AppIcon } from "./AppIcon";
import type { ClientDetail, ErpChannel, ErpClient, ErpSite, StaffOption } from "@shared/erp-schema";
import { selectionValues } from "@shared/erp-options";
import { ErpError, useWorkspaceRequest, useErpQuery, useRefresh } from "./api";
import { Busy, Chatter, Failure, Neighbors, SmartButton, StatusBar } from "./components";
import { ErpForm, ReadGroup } from "./ErpForm";
import { groupedRows, listSearch, withListPage, withSearch } from "./ErpList";
import { dateLabel, entities, groups, labels, recordInitial, type FieldGroup, type Kind, type Values } from "./fields";
import { ErpLink, go, useDirty } from "./navigation";

type Detail = ClientDetail | ErpSite | ErpChannel;
function fieldValues(kind: Kind, row?: Detail): Values {
  const values: Values = {};
  const source = row as unknown as Values | undefined;
  for (const group of groups[kind]) for (const field of group.fields) values[field.key] = source?.[field.key] ?? null;
  if (!row && kind === "clients") Object.assign(values, { status: "진행중", categories: [] });
  if (kind === "channels") values.pg = selectionValues(row && "pg" in row ? row.pg : null);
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
  listParams.delete("clientId"); listParams.delete("edit");
  // A bookmarked archived record should navigate within the archive.
  if (kind !== "sites" && row?.archivedAt) listParams.set("archived", "true");
  const listSuffix = listParams.toString();
  const newSiteParams = new URLSearchParams(listSuffix);
  if (row) newSiteParams.set("clientId", row.id);
  const siblings = useErpQuery<(ErpClient | ErpChannel)[]>(withSearch(listKind, listSearch(listKind, listSuffix)), kind !== "sites" && Boolean(row));
  const listPath = withSearch("/erp/" + listKind, listSuffix);
  const parentPath = withSearch("/erp/clients/" + clientId, listSuffix);
  const title = row ? "site" in row ? row.site : row.name : labels[kind] + " 만들기";
  const [edit, setEdit] = useState(!row || (kind==="sites"&&!row.archivedAt&&params.get("edit")==="1"));
  const [base, setBase] = useState(() => fieldValues(kind, row));
  const [values, setValues] = useState<Values>(base);
  const [error, setError] = useState<unknown>();
  const [fields, setFields] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState("현장");
  const mobile = useSyncExternalStore(subscribeMobile, isMobile, () => false);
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
  const client = row && "sites" in row ? row : undefined;
  const ids = kind === "sites" ? (parent.data?.sites ?? []).map(site => site.id)
    : Array.from(new Set(groupedRows(siblings.data ?? [], params.get("group")).flatMap(([, rows]) => rows.map(item => item.id))));
  function neighborHref(recordId: string) {
    const search = kind === "sites" ? listSuffix : withListPage(listSuffix, ids.indexOf(recordId));
    return withSearch("/erp/" + kind + "/" + recordId, search);
  }
  const index = row ? ids.indexOf(row.id) : -1;
  const archiveLabel = row?.archivedAt ? "복원" : "보관";
  function archive() {
    if (!row || !window.confirm(row.archivedAt ? "이 항목을 복원할까요?" : "이 항목을 보관함으로 옮길까요?")) return;
    void run(async () => {
      await request(`${kind}/${row.id}/${row.archivedAt ? "restore" : "archive"}`, "POST");
      await refresh();
      setNotice(row.archivedAt ? "복원했습니다." : "보관했습니다.");
    });
  }
  function showSites() {
    setTab("현장");
    requestAnimationFrame(() => {
      const sites = document.getElementById("erp-record-sites");
      sites?.focus({ preventScroll: true });
      sites?.scrollIntoView({ block: "nearest" });
    });
  }
  const sections = kind === "clients" ? groups.clients.map(group => ({
    ...group, fields: group.fields.filter(field => field.key !== "status"),
  })) : groups[kind];
  const shown = edit ? values : fieldValues(kind, row);
  const name = String(shown[kind === "channels" ? "site" : "name"] || title);
  const chips = kind === "clients" && Array.isArray(shown.categories) ? shown.categories
    : kind === "channels" && shown.purpose ? [String(shown.purpose)] : [];
  const cycles = Array.from(new Set(client?.sites.filter(site => !site.archivedAt && site.visitCycle).map(site => "방문 " + site.visitCycle)));
  const siteCards = client && <SiteCards client={client} mobile={mobile} listSuffix={listSuffix} newSiteSearch={newSiteParams.toString()} />;
  return <div className="erp-record">
    <header className="erp-record-toolbar" data-erp-mobile-header>
      {mobile ? <ErpLink className="erp-record-back" href={kind === "sites" && clientId ? parentPath : listPath}>
        <ChevronLeft size={22} /><span>{kind === "sites" && clientId ? parent.data?.name ?? "거래처 상세" : labels[listKind]}</span>
      </ErpLink> : <div className="erp-record-location"><nav aria-label="경로">
        <ErpLink href={listPath}>{labels[listKind]}</ErpLink><ChevronRight size={13} />
        {kind === "sites" && clientId && <><ErpLink href={parentPath}>{parent.data?.name ?? "거래처 상세"}</ErpLink><ChevronRight size={13} /></>}
        <span aria-current="page">{title}</span>
      </nav><span className="erp-record-saved" title={row ? "최근 수정 " + dateLabel(row.updatedAt) : undefined}>
        {row && !dirty && !saving && <Check size={14} />} {saving ? "처리 중…" : dirty || !row ? "저장 전" : "저장됨"}
      </span></div>}
      <div className="erp-record-actions">
        {row && (mobile ? <DropdownMenu><DropdownMenuTrigger asChild><button type="button" className="erp-record-more" aria-label="더 보기"><MoreHorizontal size={20} /></button></DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="erp-menu">
            <DropdownMenuLabel>{index >= 0 && `${index + 1} / ${ids.length} · `}최근 수정 {dateLabel(row.updatedAt)}</DropdownMenuLabel>
            <DropdownMenuItem disabled={index < 1} onSelect={() => go(neighborHref(ids[index - 1]))}>이전 항목</DropdownMenuItem>
            <DropdownMenuItem disabled={index < 0 || index + 1 >= ids.length} onSelect={() => go(neighborHref(ids[index + 1]))}>다음 항목</DropdownMenuItem>
            {!edit && <DropdownMenuItem disabled={saving} onSelect={archive}>{archiveLabel}</DropdownMenuItem>}
          </DropdownMenuContent></DropdownMenu> : <><Neighbors id={row.id} ids={ids} href={neighborHref} />
            {!edit && <button type="button" className="erp-record-secondary" disabled={saving} onClick={archive}>{archiveLabel}</button>}</>)}
        {edit ? <><button className="erp-record-secondary" type="button" onClick={cancel} disabled={saving}>취소</button>
          <button className="erp-record-primary" type="submit" form="erp-record-form" disabled={saving}>{saving ? "저장 중…" : "저장"}</button></>
          : row && !row.archivedAt && <button className="erp-record-primary" type="button" onClick={beginEdit} disabled={saving}>편집</button>}
      </div>
    </header>
    {notice && <p className="erp-success" role="status">{notice}</p>}
    {error != null && <Failure error={error} />}
    {parent.isError && <Failure error={parent.error} retry={parent.refetch} />}
    {staff.isError && <Failure error={staff.error} retry={staff.refetch} />}
    <div className="erp-record-layout"><article className="erp-record-sheet">
      {(kind === "clients" || (kind === "sites" && parent.data)) && <div className="erp-record-ribbon">
        {client && <div className="erp-record-smart"><SmartButton title="현장" value={client.siteCount} icon={<AppIcon app="visits" size={32} />} onClick={showSites} />
          <SmartButton title="청구 · 1B" value="—" icon={<AppIcon app="billing" size={32} />} disabled />
          <ClientFinance id={client.id}/>
          <SmartButton title="견적·계약 · 2A" value="—" icon={<AppIcon app="quote" size={32} />} disabled /></div>}
        {kind === "sites" && parent.data && <div className="erp-record-smart"><SmartButton title="거래처" value={parent.data.name} href={parentPath} icon={<AppIcon app="clients" size={32} />} /></div>}
        {kind === "clients" && <StatusBar value={String(shown.status)} disabled={saving || Boolean(row?.archivedAt)} onChange={status => {
          if (edit) setValues(v => ({ ...v, status }));
          else void run(async () => { await request(kind + "/" + row!.id, "PATCH", { status }); await refresh(); setNotice("상태를 변경했습니다."); });
        }} />}
      </div>}
      <header className="erp-record-identity"><div><h1>{name}</h1>
        {(chips.length > 0 || cycles.length > 0 || row?.archivedAt) && <div className="erp-record-tags">
          {row?.archivedAt && <span>보관됨</span>}{chips.map(chip => <span className="erp-record-category" key={chip}>{chip}</span>)}
          {cycles.map(cycle => <span key={cycle}>{cycle}</span>)}
        </div>}</div>
        <span aria-hidden="true" className="erp-record-initial">{recordInitial(name)}</span>
      </header>
      {!edit && client ? <ClientRead documents={<DriveFiles entity="client" id={client.id} archived={!!client.archivedAt}/>} values={shown} staff={staff.data ?? []} mobile={mobile} tab={tab} onTab={setTab} siteCount={client.siteCount} sites={siteCards} />
        : <><form noValidate id="erp-record-form" onSubmit={e => { e.preventDefault(); void save(); }}>
          <ErpForm sections={sections} values={shown} edit={edit} errors={fields} disabled={saving} staff={staff.data ?? []}
            onField={(key, v) => { setValues(current => ({ ...current, [key]: v })); setFields(current => ({ ...current, [key]: "" })); }} />
        </form>{siteCards && <div className="erp-edit-sites">{siteCards}</div>}</>}
      {row && !edit && kind==="sites" && <>{!row.archivedAt&&<SiteAssets siteId={row.id}/>}<DriveFiles entity="site" id={row.id} archived={!!row.archivedAt}/></>}
    </article>{row && <Chatter archived={!!row.archivedAt} id={row.id} entity={entities[kind]} staff={staff.data} />}</div>
  </div>;
}

function isMobile() { return window.matchMedia("(max-width: 700px)").matches; }
function subscribeMobile(callback: () => void) {
  const query = window.matchMedia("(max-width: 700px)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
}

function SiteCards({ client, mobile, listSuffix, newSiteSearch }: { client: ClientDetail; mobile: boolean; listSuffix: string; newSiteSearch: string }) {
  const visitFields = groups.sites.flatMap(group => group.fields).filter(field => ["preContact", "accessNotes", "careNotes"].includes(field.key));
  return <section className="erp-record-sites" id="erp-record-sites" aria-label="연결된 현장" tabIndex={-1}>
    {mobile && <h2>현장 갈 때</h2>}
    {client.sites.map(site => <div className="erp-record-site" key={site.id}>
      <ErpLink href={withSearch("/erp/sites/" + site.id, listSuffix)}>
        <span aria-hidden="true"><AppIcon app="visits" size={mobile ? 36 : 40} /></span>
        <span className="erp-site-summary"><strong>{site.name}</strong><small>{site.archivedAt && "보관됨 · "}{site.visitCycle ? "방문 " + site.visitCycle : "방문 주기 미입력"}
          {!mobile && site.address && " · " + site.address}</small></span>
        <span className="erp-open-site">{mobile ? <ChevronRight size={16} /> : "현장 열기 ›"}</span>
      </ErpLink>
      {mobile && <ReadGroup section={{ title: "방문 안내", fields: visitFields }} values={fieldValues("sites", site)} />}
    </div>)}
    {!client.sites.length && <p className="erp-value-empty">아직 연결된 현장이 없습니다.</p>}
    {!client.archivedAt && <ErpLink className="erp-add-site" href={withSearch("/erp/sites/new", newSiteSearch)}><Plus size={15} />현장 추가</ErpLink>}
  </section>;
}

const [basic, billing, tax, memo] = groups.clients;
const contactFields = basic.fields.filter(field => ["contactPerson", "phone", "email", "address"].includes(field.key));
const ownerFields = basic.fields.filter(field => field.key === "ownerStaffId");
const clientTabs = ["현장", billing.title, tax.title, "문서", memo.title];
function ClientRead({ values, staff, mobile, tab, onTab, siteCount, sites, documents }: {
  documents: React.ReactNode;
  values: Values; staff: StaffOption[]; mobile: boolean; tab: string; onTab: (tab: string) => void; siteCount: number; sites: React.ReactNode;
}) {
  function group(section: FieldGroup) { return <ReadGroup section={section} values={values} staff={staff} />; }
  if (mobile) return <div className="erp-record-groups">{sites}
    {group({ title: "연락", fields: [...contactFields, ...ownerFields] })}{group(billing)}
    {[tax, memo].map(section => <details className="erp-record-disclosure" key={section.title}><summary>{section.title}</summary>{group(section)}</details>)}
    {documents}
  </div>;
  const selected = [billing, tax, memo].find(section => section.title === tab);
  return <><div className="erp-record-overview">{group({ title: "연락", fields: contactFields })}
    {group({ title: "담당·청구", fields: [...ownerFields, ...billing.fields] })}</div>
    <div className="erp-record-tabs" role="tablist" aria-label="거래처 정보">
      {clientTabs.map((title, i) => <button key={title} id={"erp-tab-" + i} role="tab" type="button" aria-selected={tab === title}
        tabIndex={tab === title ? 0 : -1} aria-controls={title === tab ? "erp-tab-panel" : undefined} onClick={() => onTab(title)}
        onKeyDown={event => {
          const choices = clientTabs;
          const index = choices.indexOf(title);
          const next = { ArrowRight: (index + 1) % choices.length, ArrowLeft: (index + choices.length - 1) % choices.length, Home: 0, End: choices.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault(); onTab(choices[next]); document.getElementById("erp-tab-" + clientTabs.indexOf(choices[next]))?.focus();
        }}>{title}{title === "현장" ? " " + siteCount : ""}</button>)}
    </div>
    <div className="erp-record-pane" role="tabpanel" id="erp-tab-panel" aria-labelledby={"erp-tab-" + clientTabs.indexOf(tab)}>
      {selected ? group(selected) : tab==="문서" ? documents : sites}
    </div>
  </>;
}
