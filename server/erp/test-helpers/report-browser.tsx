import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Router, Switch } from "wouter";
import { ErpError, newErpCache, RequestContext } from "../../../client/src/erp/api";
import { TodayVisits, VisitRecord } from "../../../client/src/erp/Visits";
import { preparePhoto } from "../../../client/src/erp/field-photo";
import { initialItem } from "../../../shared/erp-visit-report";
import type { ErpRequest } from "../../../client/src/erp/session";
import type { ReportInfo } from "../../../client/src/erp/VisitReports";
const id = crypto.randomUUID(),
  staff = crypto.randomUUID(),
  me = { id: staff, role: "member" } as const,
  day = "2026-12-05";
const visit = {
  id,
  site: "로비",
  siteId: crypto.randomUUID(),
  assignedTo: staff,
  client: "거래처",
  staffName: "직원",
  state: "scheduled",
  dueOn: day,
  version: 1,
  history: [],
};
const info: ReportInfo = {
  manual: [],
  siteId: visit.siteId,
  actualOn: null,
  check: null,
  today: day,
  history: [],
  photos: [],
  photoEnabled: true,
  smtp: false,
  candidate: null,
  drive: [],
  approvals: [],
};
const send: ErpRequest = async <T,>(path: string, method = "GET", raw?: unknown) => {
  if(path.endsWith("/extras"))throw new ErpError(503,"준비 중",{visits:"pending"});
  const base = "visits/" + id + "/check", body = raw as any;
  if (path === "visits/today") return { today: day, items: [visit], overdue: [], undated: [] } as T;
  if (path === "visits/options") return { today: day, sites: [], staff: [], contracts: [] } as T;
  if (path === "visits/" + id) return { ...visit } as T;
  if (path === "drive/connections") return { accounts: [] } as T;
  if (path === base + "/start") {
    info.check = {
      visitId: id,
      items: [initialItem({ id: null, name: "현장 전체", location: null, quantity: 1 })],
      internalNote: "",
      customerNote: "",
      generalReason: "",
      noPhotoReason: "",
      nextAdvice: "",
      included: [],
      excluded: [],
      version: 1,
      saveKey: null,
      saveHash: null,
      savedAt: new Date().toISOString(),
      savedBy: staff,
      purgedAt: null,
      frozen: false,
    };
  }
  if (path === base && method === "PATCH") {
    if (!body.customerNote || !body.generalReason || !body.noPhotoReason) throw Error("폰 입력 누락");
    info.check = { ...info.check!, ...body, items: info.check!.items, version: 2 };
    return structuredClone(info.check) as T;
  }
  if (path === base + "/finish") {
    if (body.version !== 2 || body.actualOn !== day) throw Error("고정 판 또는 날짜 오류");
    info.check!.frozen = true;
    visit.state = "done";
    info.history.push({
      id: crypto.randomUUID(),
      rev: 1,
      hash: "a".repeat(64),
      at: new Date().toISOString(),
      purged: null,
      driveRequested: false,
    });
    return { next: { id: null, day: null, message: "다음 방문 미정" }, pdfMessage: "" } as T;
  }
  if (path.startsWith(base)) return structuredClone(info) as T;
  throw Error("요청 경로 " + path);
};
history.replaceState(null, "", "/erp");
createRoot(document.querySelector("#root")!).render(
  <Router>
    <QueryClientProvider client={newErpCache()}>
      <RequestContext.Provider value={send}>
        <Switch>
          <Route path="/erp">
            <TodayVisits />
          </Route>
          <Route path="/erp/visits/:id">
            <VisitRecord id={id} me={me as any} />
          </Route>
        </Switch>
      </RequestContext.Provider>
    </QueryClientProvider>
  </Router>,
);
async function wait(fn: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("대기 실패 " + document.body.innerText);
}
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent === label);
async function run() {
  await wait(() => document.querySelector(".visit-card"));
  document.querySelector<HTMLAnchorElement>(".visit-card")!.click();
  await wait(() => button("점검 시작"));
  button("점검 시작")!.click();
  await wait(() => document.querySelector("textarea"));
  if (
    document.documentElement.scrollWidth > 360 || button("점검 임시 저장")!.offsetHeight < 44 ||
    !document.querySelector("input[capture=environment]")
  ) throw Error("폰 점검 입력 배치");
  for (const e of Array.from(document.querySelectorAll("textarea"))) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(e, "현장 확인");
    e.dispatchEvent(new Event("input", { bubbles: true }));
  }
  await wait(() => document.body.innerText.includes("미전송 변경 있음"));
  button("점검 임시 저장")!.click();
  await wait(() => document.body.innerText.includes("저장됨 · 2판"));
  button("점검 완료·보고서 만들기")!.click();
  await wait(() => document.body.innerText.includes("PDF 미리보기"));
  for (const [w, h] of [[1900, 900], [900, 1900]]) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d")!;
    g.fillStyle = "green";
    g.fillRect(0, 0, w, h);
    const blob = await new Promise<Blob>((ok) => c.toBlob((b) => ok(b!), "image/png"));
    const pair = await preparePhoto(new File([blob], "사진.png", { type: "image/png" }));
    const ok = await fetch("/jpeg-check", { method: "POST", body: JSON.stringify(pair) });
    if (!ok.ok) throw Error("브라우저 JPEG 서버 검사");
  }
  try {
    await preparePhoto(new File(["broken"], "사진.heic", { type: "image/heic" }));
    throw Error("잘못된 형식 허용");
  } catch (e) {
    if (!String(e).includes("JPEG로 다시")) throw e;
  }
}
void run().then(
  () => parent.postMessage("통과", location.origin),
  (e) => parent.postMessage(String(e), location.origin),
);
