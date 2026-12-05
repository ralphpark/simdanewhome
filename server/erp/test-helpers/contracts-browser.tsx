import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { ContractList, ContractRecord } from "../../../client/src/erp/Contracts";
import { newErpCache, RequestContext } from "../../../client/src/erp/api";
import type { ErpRequest } from "../../../client/src/erp/session";
import "../../../client/src/erp/crm.css";
const id = "contract", staffId = "member", title = "사무실 정기 식물관리", date = "2027-02-01";
const charges: { billId: string; month: string; no: string; status: string }[] = [];
const terms = {
  title,
  clientName: "식물연구소",
  siteName: "본관",
  serviceKind: "monthly",
  tax: 1000,
  total: 11000,
  taxType: "TAXABLE",
  lines: [{ name: "식물 관리", quantity: 1, unit: "회", unitSupply: 10000, discount: 0, supplyAmount: 10000 }],
  serviceTerms: {
    description: "월 두 번 방문",
    visitCycle: "월 2회",
    startOn: date,
    endOn: "2027-12-31",
    autoRenew: false,
  },
};
let posted = 0, archived = false, ruleConfirmed=false;
const send: ErpRequest = async <T,>(path: string, method = "GET", input?: unknown) => {
  if (path === "drive/connections") {
    return { enabled: true, accounts: [{ id: "a", label: "계정", mine: true, state: "active" }] } as T;
  }
  if (path === "drive/files/contract/contract") return [] as T;
  const base="contracts/contract/visit-rule";
  if(path===base)return {source:"주 1회",site:"본관",siteCycle:"주 1회",signedOn:date,startOn:date,endOn:"2027-12-31",today:date,manager:staffId,people:[{id:staffId,name:"담당자"}],history:[],links:[],reviews:[],suggestion:{cadence:"weekly"},next:{id:ruleConfirmed?"visit":null,day:ruleConfirmed?date:null,message:ruleConfirmed?"다음 방문":"방문 규칙 미확정"}} as T;
  if(path===base+"/preview" && method==="POST" && (input as {weekday:number}).weekday===1)return {preview:"test-preview",first:[{day:date,key:"W/"+date}],affected:[],ownerRequired:false} as T;
  if(path===base+"/confirm" && method==="POST" && (input as {preview:string}).preview==="test-preview"){ruleConfirmed=true;return {} as T;}
  if (path === "contracts") {
    return [{
      id,
      title,
      kind: "monthly",
      client: "식물연구소",
      site: "본관",
      number: "견적 42",
      revision: 1,
      monthlyTotal: 11000,
      status: "활성",
    }] as T;
  }
  if (path === "contracts/contract") {
    return {
      id,
      archivedAt: archived ? date : null,
      assignedTo: staffId,
      quoteId: "quote",
      requestId: "signature",
      quoteNo: "견적 42",
      revision: 1,
      status: "활성",
      today: date,
      nextMonth: date,
      terms,
      period: { currentEndOn: "2027-12-31" },
      charges: [...charges],
      history: [],
    } as T;
  }
  if (
    method === "POST" && path.endsWith("/bill-drafts") &&
    JSON.stringify(input) === JSON.stringify({ supplyDate: date })
  ) {
    posted++;
    charges.push({ billId: "bill", no: "청구 7", month: date, status: "draft" });
    return { billId: "bill", created: true } as T;
  }
  throw Error("모의 요청 확인 필요");
};
const wait = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("화면 반영 시간 초과");
};
const button = (text: string) =>
  Array.from(document.querySelectorAll("button")).find((e) => e.textContent?.trim() === text);
async function run() {
  if (innerWidth !== 360) throw Error("화면 너비");
  const root = createRoot(document.getElementById("root")!), cache = newErpCache();
  function show(list: boolean) {
    root.render(
      <RequestContext.Provider value={send}>
        <QueryClientProvider client={cache}>
          {list ? <ContractList /> : <ContractRecord id={id} owner={false} staffId={staffId} />}
        </QueryClientProvider>
      </RequestContext.Provider>,
    );
  }
  show(true);
  await wait(() => !!button("단건"));
  button("단건")!.click();
  await wait(() => document.body.innerText.includes("해당하는 서명 계약이 없습니다."));
  button("정기관리")!.click();
  await wait(() => !!document.querySelector('a[href="/erp/contracts/contract"]'));
  show(false);
  await wait(() => !!button("청구 초안 만들기"));
  if (button("청구 초안 만들기")!.offsetHeight < 44 || document.documentElement.scrollWidth > innerWidth) {
    throw Error("모바일 폼 크기");
  }
  button("청구 초안 만들기")!.click();
  await wait(() => !!document.querySelector('a[href="/erp/bills/bill"]'));
  if (posted !== 1) throw Error("중복 요청");
  await wait(() => !!button("드라이브 파일 붙이기"));
  await wait(()=>!!button("회차 미리보기"));
  const weekday=document.querySelector<HTMLSelectElement>('select[name="weekday"]')!;
  weekday.value="1";weekday.dispatchEvent(new Event("change",{bubbles:true}));
  button("회차 미리보기")!.click();await wait(()=>!!button("규칙 확정"));
  if(!document.body.innerText.includes("처음 세 회차"))throw Error("회차 미리보기");
  button("규칙 확정")!.click();await wait(()=>!!document.querySelector('a[href="/erp/visits/visit"]'));
  archived = true;
  await cache.invalidateQueries();
  await wait(() =>
    !button("드라이브 파일 붙이기") && document.body.innerText.includes("붙인 파일이 없습니다.")
  );
}
void run().then(() => parent.postMessage("통과", location.origin)).catch((e) =>
  parent.postMessage(String(e), location.origin)
);
