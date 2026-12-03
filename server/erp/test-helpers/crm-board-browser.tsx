import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { CrmBoard, CrmRecord } from "../../../client/src/erp/Crm";
import { ErpError, newErpCache, RequestContext } from "../../../client/src/erp/api";
import type { ErpRequest } from "../../../client/src/erp/session";
import "../../../client/src/erp/crm.css";

const fixtureId = (n: number) => "00000000-0000-4000-8000-" + n.toString().padStart(12, "0");
const me = { id: fixtureId(1), role: "member" as const, name: "담당" };
const row = {
  id: fixtureId(2),
  title: "본관 상담",
  stage: "inquiry",
  version: 1,
  source: "phone",
  assignedTo: me.id,
  expectedWon: null,
  clientName: null,
  staffName: me.name,
  nextTask: null,
  archivedAt: null as string | null,
};
const posts: number[] = [];
const send: ErpRequest = async <T,>(path: string, method = "GET", data?: unknown) => {
  if (path.startsWith("opportunities?")) return [{ ...row }] as T;
  if (path === "staff/options") return [me] as T;
  if (path === "opportunities/" + row.id) return { ...row } as T;
  if (method === "POST" && path.endsWith("/stage")) {
    const input = data as { expectedVersion: number; stage: string };
    posts.push(input.expectedVersion);
    if (posts.length === 1) {
      row.version++;
      throw new ErpError(409, "단계 충돌");
    }
    if (input.expectedVersion !== row.version) throw Error("이전 버전 재사용");
    row.stage = input.stage;
    row.version++;
    return { id: row.id } as T;
  }
  return [] as T;
};
const delay = () => new Promise<void>((ok) => setTimeout(ok, 20));
async function wait(check: () => boolean, text: string) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await delay();
  }
  throw Error(
    text + " / " +
      [
        posts,
        document.activeElement?.tagName,
        focusLabel()?.slice(0, 50),
        document.querySelector("[role=alert]")?.textContent,
        !!document.querySelector("dialog"),
        button("단계 이동")?.disabled,
      ],
  );
}
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent?.trim() === label);
const focusLabel = () => document.activeElement?.textContent?.trim();
async function run() {
  if (innerWidth !== 360) throw Error("360px 프레임 필요");
  const root = createRoot(document.getElementById("root")!), cache = newErpCache();
  const render = (record = false) =>
    root.render(
      <RequestContext.Provider value={send}>
        <QueryClientProvider client={cache}>
          {record ? <CrmRecord id={row.id} me={me} /> : <CrmBoard me={me} />}
        </QueryClientProvider>
      </RequestContext.Provider>,
    );
  render();
  await wait(() => !!button("단계 이동"), "카드 로딩");
  async function open(stage: string) {
    const launcher = button("단계 이동")!;
    launcher.focus();
    launcher.click();
    await wait(() => !!button(stage), "단계 선택");
    button(stage)!.click();
    await wait(() => !!document.querySelector("dialog:modal"), "모달 열기");
    const rect = document.querySelector("dialog")!.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > innerHeight || rect.left < 0 || rect.right > innerWidth) {
      throw Error("화면 밖 확인 폼");
    }
  }
  await open("실패");
  await wait(() => document.activeElement?.getAttribute("name") === "reason", "실패 사유 포커스");
  button("취소")!.click();
  await wait(() => focusLabel() === "단계 이동", "취소 후 포커스 복귀");
  await open("상담");
  await wait(() => focusLabel() === "단계 변경", "확인 버튼 포커스");
  button("단계 변경")!.click();
  await wait(
    () =>
      !document.querySelector("dialog") && !!document.querySelector("[role=alert]") &&
      focusLabel() === "단계 이동",
    "409 뒤 닫기·경고·포커스 복귀",
  );
  await open("상담");
  button("단계 변경")!.click();
  await wait(
    () =>
      !document.querySelector("dialog") && button("상담 1")?.getAttribute("aria-pressed") === "true" &&
      focusLabel() === "단계 이동",
    "새 단계와 포커스",
  );
  if (posts.join(",") !== "1,2") throw Error("충돌 뒤 옛 버전 사용");
  row.archivedAt = "2026-12-03";
  render(true);
  await wait(
    () => !!document.querySelector<HTMLTextAreaElement>("#erp-note")?.disabled,
    "보관 메모 입력 비활성",
  );
  if (!button("메모 남기기")?.disabled) throw Error("보관 메모 버튼");
}
void run().then(() => parent.postMessage("통과", location.origin)).catch((e) =>
  parent.postMessage(String(e), location.origin)
);
