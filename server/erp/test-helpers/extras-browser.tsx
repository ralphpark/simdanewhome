import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { newErpCache, RequestContext } from "../../../client/src/erp/api";
import { ExtraSources, VisitExtrasPanel } from "../../../client/src/erp/VisitExtras";
import type { ErpRequest } from "../../../client/src/erp/session";
import "../../../client/src/erp/visits.css";
const visit = crypto.randomUUID(), bill = crypto.randomUUID(), client = crypto.randomUUID();
const info = {
  rows: [] as any[],
  linked: [] as any[],
  assets: [],
  total: 0,
  version: 0,
  actualOn: "2026-12-31",
  monthly: true,
  clientId: client,
  clientName: "기관",
  canEdit: true,
  canConfirm: true,
  owner: true,
};
const send: ErpRequest = async <T,>(path: string, method = "GET", raw?: unknown) => {
  if (path === "bills/" + bill + "/visit-sources") {
    return (info.linked.length
      ? [{ id: info.rows[0].id, visitId: visit, lineNo: 2, actualOn: info.actualOn }]
      : []) as T;
  }
  if (path !== "visits/" + visit + "/extras") throw Error("요청 경로 " + path);
  if (method === "POST") {
    const b = raw as any;
    if (b.action === "add") {
      if (
        b.fields.quantity !== 2 || b.fields.unitSupply !== 50000 || b.fields.taxType !== "TAX_FREE" ||
        !b.fields.basis || b.version !== 0
      ) throw Error("유상 작업 입력 오류");
      info.rows.push({ ...b.fields, id: b.key });
      info.total = 100000;
      info.version = 1;
    } else if (b.action === "confirm" && b.version === 1) info.rows[0].confirmedAt = "2026-12-31";
    else if (b.action === "owner" && info.rows[0].confirmedAt && b.reason === "금액 확인") {
      Object.assign(info.rows[0], { ownerReason: b.reason, ownerAt: "2027-01-01", billId: bill, lineNo: 2 });
      info.linked.push({ id: bill, no: "ERP-1", state: "draft" });
    } else throw Error("확인 순서 오류");
  }
  return structuredClone(info) as T;
};
createRoot(document.querySelector("#root")!).render(
  <QueryClientProvider client={newErpCache()}>
    <RequestContext.Provider value={send}>
      <VisitExtrasPanel id={visit} />
      <ExtraSources id={bill} />
    </RequestContext.Provider>
  </QueryClientProvider>,
);
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent === label);
async function wait(check: () => unknown) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("대기 실패 " + document.body.innerText);
}
async function run() {
  await wait(() => button("유상 작업 추가"));
  button("유상 작업 추가")!.click();
  await wait(() => button("줄 저장"));
  const form = document.querySelector("form")!;
  for (
    const [name, value] of Object.entries({
      item: "화분 교체",
      quantity: "2",
      unitSupply: "50000",
      taxType: "TAX_FREE",
      basis: "현장 담당자 서면 합의",
    })
  ) {
    (form.elements.namedItem(name) as HTMLInputElement).value = value;
  }
  if (button("줄 저장")!.offsetHeight < 44 || document.documentElement.scrollWidth > 360) {
    throw Error("모바일 입력 너비·터치");
  }
  button("줄 저장")!.click();
  await wait(() => button("방문 담당자 전체 판 확인"));
  button("방문 담당자 전체 판 확인")!.click();
  await wait(() => button("대표 금액 확인"));
  const reason = document.querySelector<HTMLInputElement>(".visit-form input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reason, "금액 확인");
  reason.dispatchEvent(new Event("input", { bubbles: true }));
  await wait(() => !button("대표 금액 확인")?.disabled);
  button("대표 금액 확인")!.click();
  await wait(() =>
    document.querySelector('a[href="/erp/bills/' + bill + '"]') &&
    document.querySelector('a[href="/erp/visits/' + visit + '"]')
  );
  if (!document.body.innerText.includes("100,000원") || !document.body.innerText.includes("2번째 줄")) {
    throw Error("출처·배부액 표시");
  }
}
void run().then(
  () => parent.postMessage("통과", location.origin),
  (e) => parent.postMessage(String(e), location.origin),
);
