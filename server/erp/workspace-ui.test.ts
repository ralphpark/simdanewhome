import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import * as React from "react";
import { WorkspaceSession, ErpError, type ErpRequest } from "../../client/src/erp/session";
import { focusContent } from "../../client/src/erp/navigation";
import { StatusBar } from "../../client/src/erp/components";
import { groupedRows } from "../../client/src/erp/ErpList";
import { formatValue, groups, paymentActivityText } from "../../client/src/erp/fields";
import type { ErpStaff } from "../../shared/erp-schema";

const owner: ErpStaff = { id: "owner-fixture", login: "owner", name: "대표", role: "owner", active: true, lastLoginAt: null };
const expired = () => new ErpError(401, "세션이 만료되었습니다.");
const noop = () => {};

test("결제사별 목록은 복수 결제사를 각각의 그룹에 표시하고 상세와 편집도 같은 배열을 쓴다", () => {
  const providers = ["페이플", "Dodo Payments"];
  const channel = { id: "운세", pg: providers }, empty = { id: "기타", pg: [] };
  assert.deepEqual(Object.fromEntries(groupedRows([channel, empty], "pg")), { 페이플: [channel], "Dodo Payments": [channel], 미입력: [empty] });
  assert.equal(formatValue("pg", providers), "페이플 · Dodo Payments");
  assert.equal(formatValue("pg", []), "미입력");
  const field = groups.channels.flatMap(group => group.fields).find(field => field.key === "pg");
  assert.equal(field?.type, "multi");
  assert.ok(field.options?.includes("Dodo Payments"));
});

test("record edits and chatter posts wait behind one dialog and replay the original request once for the same staff", async () => {
  const calls: unknown[][] = [];
  let accepted = false;
  const send: ErpRequest = async <T>(path: string, method?: string, body?: unknown, _signal?: AbortSignal, id?: string) => {
    calls.push([path, method, body, id]);
    if (!accepted) throw expired();
    return { success: true } as T;
  };
  const session = new WorkspaceSession(owner, send);
  const states: boolean[] = [];
  session.subscribe(() => states.push(session.needsLogin()));
  const edit = { monthlyFee: 300000 };
  const note = { entity: "client", id: "record", note: "방문 일정 확인" };
  const saved = session.request("clients/record", "PATCH", edit);
  const posted = session.request("activity/note", "POST", note);
  await setImmediate();
  assert.deepEqual(states, [true]);
  const original = [["clients/record", "PATCH", edit, owner.id], ["activity/note", "POST", note, owner.id]];
  assert.deepEqual(calls, original);
  // Even a successful login under another identity cannot resume these requests.
  assert.throws(() => session.resume({ ...owner, id: "other-staff" }, true, noop), { status: 403 });
  assert.equal(session.needsLogin(), true);
  accepted = true;
  session.resume(owner, true, noop);
  assert.deepEqual(await Promise.all([saved, posted]), [{ success: true }, { success: true }]);
  assert.deepEqual(calls, [...original, ...original]);
  assert.deepEqual(states, [true, false]);
});

test("role changes warn editors once and require a fresh submit under the new role", async () => {
  let calls = 0;
  let warnings = 0;
  const session = new WorkspaceSession(owner, async () => { calls++; throw expired(); });
  const save = session.request("staff/employee", "PATCH", { active: false });
  await setImmediate();
  const member: ErpStaff = { ...owner, role: "member" };
  session.resume(member, true, () => warnings++);
  await assert.rejects(save, { status: 403 });
  assert.equal(calls, 1);
  session.updateStaff(member, true, () => warnings++);
  session.updateStaff(owner, false, () => warnings++);
  assert.equal(warnings, 1);
});

test("ambiguous failures and permission denials never replay a mutation; a second 401 requests login without a loop", async () => {
  for (const error of [new Error("transport"), new ErpError(500, "서버 오류"), new ErpError(403, "권한 없음")]) {
    let attempted = 0;
    const session = new WorkspaceSession(owner, async () => { attempted++; throw error; });
    await assert.rejects(session.request("activity/note", "POST", { note: "한 번만" }), error);
    assert.equal(attempted, 1);
    assert.equal(session.needsLogin(), false);
  }
  let attempts = 0;
  const session = new WorkspaceSession(owner, async () => { attempts++; throw expired(); });
  const save = session.request("clients", "POST", { name: "거래처" });
  await setImmediate();
  session.resume(owner, true, noop);
  await assert.rejects(save, { status: 401 });
  assert.equal(attempts, 2);
  assert.equal(session.needsLogin(), true);
  session.close();
});

test("closing the workspace or leaving the form prevents replay of its pending edits", async () => {
  for (const close of [true, false]) {
    let attempts = 0;
    const session = new WorkspaceSession(owner, async () => { attempts++; throw expired(); });
    const lifetime = new AbortController();
    const save = session.request("clients/record", "PATCH", { name: "초안" }, lifetime.signal);
    await setImmediate();
    if (close) session.close();
    else { lifetime.abort(); session.resume(owner, true, noop); }
    await assert.rejects(save);
    assert.equal(attempts, 1);
  }
});

test("the status bar asks only before moving to 종료 and lets the user decline", t => {
  // tsx uses classic JSX for this node:test runtime (Vite uses the automatic JSX runtime).
  const prevReact = Object.getOwnPropertyDescriptor(globalThis, "React");
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (prevReact) Object.defineProperty(globalThis, "React", prevReact); else Reflect.deleteProperty(globalThis, "React");
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow); else Reflect.deleteProperty(globalThis, "window");
  });
  const confirmations: string[] = [];
  let accept = false;
  Object.defineProperty(globalThis, "React", { configurable: true, value: React });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    confirm: (prompt: string) => { confirmations.push(prompt); return accept; },
  } });
  const changes: string[] = [];
  const bar = StatusBar({ value: "진행중", disabled: false, onChange: state => changes.push(state) });
  const choices = bar.props.children as React.ReactElement[];
  const press = (state: string) => {
    const group = choices.find(child => child.key === state)!;
    const button = React.Children.toArray(group.props.children).find(child => React.isValidElement(child) && child.type === "button") as React.ReactElement;
    button.props.onClick();
  };
  press("진행중");
  press("일시중지");
  assert.equal(confirmations.length, 0);
  press("종료");
  assert.deepEqual(changes, ["일시중지"]);
  accept = true; press("종료");
  assert.deepEqual(changes, ["일시중지", "종료"]);
  assert.equal(confirmations.length, 2);
});

test("route focus moves to the ERP main landmark without undoing scroll restoration", () => {
  let focused = false;
  focusContent({ getElementById(id) {
    assert.equal(id, "erp-content");
    return { focus(options: FocusOptions) { assert.deepEqual(options, { preventScroll: true }); focused = true; } } as HTMLElement;
  } });
  assert.ok(focused);
});


test("입금 활동 사유 코드는 은행·청구 화면에 한글로 표시하고 기존 메모를 보존한다", () => {
  assert.equal(paymentActivityText("wrong_bill"), "연결 해제 · 잘못 연결한 청구");
  assert.equal(paymentActivityText("bill_failed"), "연결 해제 · 발행 실패");
  assert.equal(paymentActivityText("manual_match"), "수동 연결");
  assert.equal(paymentActivityText("non_bill_pg"), "청구 아님 · PG 정산");
  assert.equal(paymentActivityText("이전 활동 메모"), "이전 활동 메모");
});

test("칸반은 드래그와 키보드 버튼으로 같은 이동을 요청하고 폰에서는 선택한 단계와 건수를 표시한다",async t=>{
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {ErpKanban}=await import("../../client/src/erp/ErpKanban");
  const {allowedStages}=await import("../../shared/erp-crm");
  const {opportunityStages:stages,opportunityStageLabels:labels}=await import("../../shared/erp-options");
  const prev=Object.getOwnPropertyDescriptor(globalThis,"React");
  Object.defineProperty(globalThis,"React",{value:React,configurable:true});
  t.after(()=>{if(prev) Object.defineProperty(globalThis,"React",prev);else Reflect.deleteProperty(globalThis,"React");});
  const row={id:"op1",stage:"inquiry" as const};
  const moves:string[]=[], tabs:string[]=[];
  const props={rows:[row],moves:()=>allowedStages("inquiry"),labels,stages,render:()=>"정원 문의",selected:"consult" as const,select:(s:string)=>tabs.push(s),loading:false,retry:()=>{},onMove:(_:typeof row,s:string)=>moves.push(s)};
  const nodes=(node:React.ReactNode):React.ReactElement[]=>React.Children.toArray(node).flatMap(n=> React.isValidElement(n)?[n,...nodes(n.props.children)]:[]);
  let step=0,transfer="";
  function Harness(){
    const board=ErpKanban(props),all=nodes(board);
    const byLabel=(label:string)=>all.find(n=>n.props["aria-label"]===label)!;
    const button=(label:string)=>all.find(n=>n.type==="button" && n.props.children===label)!;
    if(step===0){step++;all.find(n=>n.type==="article")!.props.onDragStart({dataTransfer:{setData:(_:string,id:string)=>{transfer=id;}}});}
    else if(step===1){step++;
      const drop={preventDefault(){},dataTransfer:{getData:()=>transfer}};
      byLabel("서명 완료").props.onDrop(drop);
      byLabel("상담").props.onDrop(drop);
      button("단계 이동").props.onClick();
    }else if(step===2){step++;
      button("상담").props.onClick();
      nodes(byLabel("기회 단계").props.children).find(n=>n.type==="button" && n.props["aria-pressed"])!.props.onClick();
    }
    return board;
  }
  const html=renderToStaticMarkup(React.createElement(Harness));
  assert.deepEqual(moves,["consult","consult"]);assert.deepEqual(tabs,["consult"]);
  assert.equal((html.match(/class="crm-column"/g)??[]).length,5);
  assert.equal((html.match(/data-selected="true"/g)??[]).length,1);
  assert.match(html,/draggable="true"/);assert.match(html,/이 단계에 기회가 없습니다/);
  const state=(loading:boolean,error?:Error)=>renderToStaticMarkup(React.createElement(()=>ErpKanban({...props,loading,error})));
  assert.match(state(true),/불러오는 중/);assert.match(state(false,new Error()),/다시 시도/);
});
