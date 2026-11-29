import { useLayoutEffect, type AnchorHTMLAttributes } from "react";
import { navigate } from "wouter/use-browser-location";

const guards = new Set<symbol>();
const editors = new Set<symbol>();
export const isEditing = () => editors.size > 0;
const message = "저장하지 않은 변경 사항이 있습니다. 나가시겠습니까?";

export function mayLeave() {
  return guards.size === 0 || window.confirm(message);
}

export function go(to: string, replace = false, checked = false) {
  if (!checked && !mayLeave()) return;
  const index = history.state?.erpIndex ?? 0;
  navigate(to, { replace, state: { erpIndex: replace ? index : index + 1 } });
}

export function ErpLink({ href, onClick, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return <a href={href} {...props} onClick={event => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go(href);
  }} />;
}

export function useDirty(dirty: boolean, editing = dirty) {
  useLayoutEffect(() => {
    if (!dirty && !editing) return;
    const key = Symbol();
    if (dirty) guards.add(key);
    if (editing) editors.add(key);
    return () => { guards.delete(key); editors.delete(key); };
  }, [dirty, editing]);
}

export function useNavigationGuard() {
  useLayoutEffect(() => {
    if (history.state?.erpIndex == null) {
      history.replaceState({ ...history.state, erpIndex: 0 }, "", location.href);
    }
    let url = location.href;
    let index = history.state.erpIndex as number;
    let reverting = false;
    function remember() {
      url = location.href;
      index = history.state?.erpIndex ?? 0;
    }
    function pop(event: PopStateEvent) {
      if (reverting) {
        reverting = false;
        remember();
        return;
      }
      if (mayLeave()) {
        remember();
        return;
      }
      event.stopImmediatePropagation();
      if (typeof event.state?.erpIndex === "number" && event.state.erpIndex !== index) {
        reverting = true;
        history.go(index - event.state.erpIndex);
      } else {
        history.pushState({ erpIndex: index }, "", url);
      }
    }
    function unload(event: BeforeUnloadEvent) {
      if (!guards.size) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("pushState", remember);
    window.addEventListener("replaceState", remember);
    window.addEventListener("popstate", pop, true);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener("pushState", remember);
      window.removeEventListener("replaceState", remember);
      window.removeEventListener("popstate", pop, true);
      window.removeEventListener("beforeunload", unload);
    };
  }, []);
}

export function focusContent(doc: Pick<Document, "getElementById"> = document) {
  doc.getElementById("erp-content")?.focus({ preventScroll: true });
}
