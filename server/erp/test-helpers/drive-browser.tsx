import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { DriveFiles, DriveSettings } from "../../../client/src/erp/Drive";
import { newErpCache, RequestContext } from "../../../client/src/erp/api";
import type { ErpRequest } from "../../../client/src/erp/session";

let opens = 0, folder = false;
const requests: string[] = [];
const accounts = ["회사", "개인"].map((label, i) => ({
  id: "a" + i,
  mine: true,
  label,
  email: "가림",
  audience: "private",
  state: "active",
  folderName: "심다 ERP",
}));
const send: ErpRequest = async <T,>(path: string, method = "GET", input?: unknown) => {
  if (path === "drive/connections") return { enabled: true, allowPickedFolder: true, accounts } as T;
  if (path.endsWith("/picker") && method === "POST") {
    requests.push(path);
    return { accessToken: "mock-access", key: "mock-key", appId: "101" } as T;
  }
  if (path === "drive/files/client/sample" && method === "GET") return [] as T;
  if (method === "POST") {
    requests.push(path + " " + JSON.stringify(input));
    return {} as T;
  }
  throw Error("모의 요청을 확인해 주세요.");
};
function check(v: unknown, why: string) {
  if (!v) throw Error(why);
}
Object.assign(window, {
  mockGoogle(w: Window) {
    opens++;
    let sharedView = false;
    class DocsView {
      setEnableDrives(on: boolean) {
        sharedView = on;
        return this;
      }
      setIncludeFolders() {
        return this;
      }
      setSelectFolderEnabled() {
        folder = true;
        return this;
      }
      setMimeTypes(v: string) {
        check(v === "application/vnd.google-apps.folder", "폴더 종류");
        return this;
      }
    }
    class PickerBuilder {
      callback!: (result: unknown) => void;
      addView() {
        return this;
      }
      setOAuthToken(v: string) {
        check(v === "mock-access", "계정 토큰");
        return this;
      }
      setDeveloperKey(v: string) {
        check(v === "mock-key", "공개 키");
        return this;
      }
      setAppId(v: string) {
        check(v === "101", "프로젝트 번호");
        return this;
      }
      setOrigin(v: string) {
        check(v === location.origin, "Picker 출처");
        return this;
      }
      setLocale() {
        return this;
      }
      setTitle() {
        return this;
      }
      setSize() {
        return this;
      }
      setCallback(cb: (result: unknown) => void) {
        this.callback = cb;
        return this;
      }
      build() {
        check(sharedView, "공유 드라이브 보기");
        return this;
      }
      setVisible() {
        this.callback({ action: "picked", docs: [{ id: folder ? "folder-id" : "file-id" }] });
      }
    }
    Object.assign(w, {
      gapi: { load: (_name: string, opts: { callback: () => void }) => opts.callback() },
      google: { picker: { DocsView, PickerBuilder, Action: { PICKED: "picked", CANCEL: "cancel" } } },
    });
  },
});
async function wait(fn: () => boolean, why: string) {
  for (let i = 0; i < 150; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(why + " " + document.body.innerText);
}
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find((b) => b.textContent === label);
async function run() {
  const root = createRoot(document.querySelector("#root")!), cache = newErpCache();
  function render(settings: boolean) {
    root.render(
      <RequestContext.Provider value={send}>
        <QueryClientProvider client={cache}>
          {settings ? <DriveSettings owner /> : <DriveFiles entity="client" id="sample" />}
        </QueryClientProvider>
      </RequestContext.Provider>,
    );
  }
  render(false);
  await wait(() => !!button("드라이브 파일 붙이기"), "첨부 화면");
  check(
    innerWidth === 360 && document.documentElement.scrollWidth <= 360 &&
      button("드라이브 파일 붙이기")!.offsetHeight >= 44,
    "첨부 화면 너비와 터치 영역",
  );
  check(!opens && !document.querySelector("iframe") && requests.length === 0, "열기 전 Google 접근");
  const selection = document.querySelector("select")!;
  selection.value = "a1";
  selection.dispatchEvent(new Event("change", { bubbles: true }));
  button("드라이브 파일 붙이기")!.click();
  await wait(
    () => requests.includes('drive/files/client/sample {"connectionId":"a1","fileId":"file-id"}'),
    "두 번째 계정 첨부",
  );
  check(
    requests[0] === "drive/connections/a1/picker" && opens === 1 && !document.querySelector("iframe"),
    "첨부 Picker 수명",
  );
  render(true);
  await wait(() => !!button("저장 폴더 선택"), "설정 화면");
  check(
    document.documentElement.scrollWidth <= 360 && button("저장 폴더 선택")!.offsetHeight >= 44,
    "설정 너비와 터치 영역",
  );
  button("저장 폴더 선택")!.click();
  await wait(
    () => requests.includes('drive/connections/a0/folder {"folderId":"folder-id"}'),
    "첫 번째 계정 폴더 변경",
  );
  check(folder && opens === 2 && !document.querySelector("iframe"), "폴더 Picker 수명");
}
void run().then(
  () => parent.postMessage("통과", location.origin),
  (e) => parent.postMessage(String(e), location.origin),
);
