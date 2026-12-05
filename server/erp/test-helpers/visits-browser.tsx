import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Route, Router, Switch } from "wouter";
import { ErpError, newErpCache, RequestContext } from "../../../client/src/erp/api";
import { TodayVisits, VisitCalendar, VisitRecord } from "../../../client/src/erp/Visits";
import type { ErpRequest } from "../../../client/src/erp/session";
const day = "2027-01-04",
  me = { id: "staff", role: "member" } as const;
let selectedDay = day;
const row = {
  id: "visit",
  siteId: "site",
  site: "로비 식물",
  staffName: "담당",
  assignedTo: me.id,
  dueOn: day,
  startsAt: null,
  endsAt: null,
  state: "scheduled",
  version: 1,
  address: null,
  history: [],
};
const send: ErpRequest = async <T,>(path: string, method = "GET", body?: unknown) => {
  if (path.endsWith("/extras") || path.endsWith("/check"))throw new ErpError(503,"준비 중",{visits:"pending"});
  if (path === "visits/options") {
    return {
      today: day,
      sites: [{ id: "site", name: "로비", client: "고객" }],
      staff: [{ id: "staff", name: "담당" }],
      contracts: [],
    } as T;
  }
  if (path === "visits/today") return {today:day, items:[{...row,address:"서울 숲길"}], overdue:[], undated:[]} as T;
  if (path.startsWith("visits?")) {
    return { items: path.includes("bucket=") ? [] : [row], holidays: {}, today: day } as T;
  }
  if (path === "visits" && method === "POST") {
    const v = body as { siteId: string; dueOn: string; assignedTo?: string };
    if (v.siteId !== "site" || v.dueOn !== selectedDay || v.assignedTo) throw Error("내 수동 방문 입력");
    return { id: "created" } as T;
  }
  if (path === "visits/created") return { ...row, id: "created", site: "새 방문", state: "scheduled" } as T;
  if (path === "visits/visit") {
    if (method === "PATCH") {
      if ((body as any).actualOn !== day) throw Error("완료 날짜");
      row.state = "done";
    }
    return { ...row } as T;
  }
  throw Error("예상 밖 경로 " + path);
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
          <Route path="/erp/visits">
            <VisitCalendar me={me as any} />
          </Route>
          <Route path="/erp/visits/:id">
            {(p) => <VisitRecord key={p.id} id={p.id} me={me as any} />}
          </Route>
        </Switch>
      </RequestContext.Provider>
    </QueryClientProvider>
  </Router>,
);
const wait = async (test: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("화면 대기 시간 초과 " + document.body.innerText);
};
async function run() {
  await wait(() => !!document.querySelector(".visit-card"));
  const a = document.querySelector<HTMLAnchorElement>(".visit-card")!;
  if (a.offsetHeight < 44 || document.documentElement.scrollWidth > 360) {
    throw Error("360px 방문 카드 너비/터치");
  }
  if (!document.querySelector('a[href^="https://map.kakao.com/"]') || !document.body.innerText.includes("지난 미완료 0건") || !document.body.innerText.includes("날짜 미정 0건")) throw Error("오늘 방문 묶음과 지도");
  a.click();
  await wait(() => document.body.innerText.includes("주소 미등록"));
  const sel = document.querySelector("form select") as HTMLSelectElement;
  sel.value = "complete";
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => !!document.querySelector("[name=actualOn]"));
  document.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await wait(() => !document.querySelector("form") && row.state === "done");
  document.querySelector<HTMLAnchorElement>('a[href="/erp/visits"]')!.click();
  await wait(() => !!document.querySelector(".visit-grid"));
  const today = document.querySelector<HTMLButtonElement>('[data-day="' + day + '"]')!;
  if (!today.getAttribute("aria-label")?.includes("월요일 · 방문 1건 · 오늘")) throw Error("날짜 버튼 이름");
  today.focus();
  today.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  await wait(() =>
    document.activeElement?.getAttribute("data-day") != null &&
    document.activeElement?.getAttribute("data-day") !== day
  );
  if (document.documentElement.scrollWidth > 360) throw Error("달력 가로 넘침");
  const back = location.search;
  selectedDay = new URLSearchParams(back).get("date")!;
  document.querySelector<HTMLAnchorElement>('a[href^="/erp/visits/new"]')!.click();
  await wait(() => document.querySelector("h1")?.textContent === "방문 등록");
  const site = document.querySelector<HTMLSelectElement>("form select")!;
  site.value = "site";
  site.dispatchEvent(new Event("change", { bubbles: true }));
  await wait(() => document.querySelectorAll("form select").length === 2);
  document.querySelector<HTMLFormElement>("form")!.requestSubmit();
  await wait(() => document.querySelector("h1")?.textContent === "새 방문");
  document.querySelector<HTMLAnchorElement>('.erp-crumbs a[href^="/erp/visits?"]')!.click();
  await wait(() => !!document.querySelector(".visit-grid") && location.search === back);
}
void run().then(
  () => parent.postMessage("통과", location.origin),
  (e) => parent.postMessage(String(e), location.origin),
);
