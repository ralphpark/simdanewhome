import type { ErpStaff } from "@shared/erp-schema";

export class ErpError extends Error {
  constructor(public status: number, message: string, public fields: Record<string, string> = {}) {
    super(message);
  }
}
export type ErpRequest = <T>(path: string, method?: string, data?: unknown, signal?: AbortSignal, expectedStaffId?: string) => Promise<T>;

// Each mounted workspace owns its own waiters. Drafts and request bodies stay in the
// initiating component's memory. A successful response, network error or 5xx is never replayed.
export class WorkspaceSession {
  private waiting: { done: Promise<boolean>; finish: (ok: boolean) => void } | null = null;
  private revision = 0;
  private listeners = new Set<() => void>();
  private active = true;

  constructor(private staff: ErpStaff, private send: ErpRequest) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  needsLogin = () => Boolean(this.waiting);
  private notify() { this.listeners.forEach(listener => listener()); }

  expire() {
    if (!this.waiting && this.active) {
      let finish!: (ok: boolean) => void;
      const done = new Promise<boolean>(resolve => { finish = resolve; });
      this.waiting = { done, finish };
      this.notify();
    }
  }
  updateStaff(next: ErpStaff, editing: boolean, warn: () => void) {
    if (!this.active || next.id !== this.staff.id || !next.active) {
      throw new ErpError(403, "작업을 시작한 직원 계정으로 다시 로그인해 주세요.");
    }
    if (editing && next.role !== this.staff.role) warn();
    this.staff = next;
  }
  resume(next: ErpStaff, editing: boolean, warn: () => void) {
    this.updateStaff(next, editing, warn);
    this.revision++;
    this.waiting?.finish(true);
    this.waiting = null;
    this.notify();
  }
  // React may replay mount effects in Strict Mode.
  mount() { this.active = true; }
  close() {
    this.active = false;
    this.waiting?.finish(false);
    this.waiting = null;
  }
  request: ErpRequest = async <T>(path: string, method = "GET", data?: unknown, signal?: AbortSignal) => {
    const actor = this.staff;
    const checkActive = () => {
      signal?.throwIfAborted();
      if (!this.active) throw new ErpError(401, "종료된 작업입니다.");
    };
    checkActive();
    const waitForLogin = async () => {
      if (this.waiting && !await this.waiting.done) throw new ErpError(401, "재로그인이 취소되었습니다.");
      checkActive();
      if (method !== "GET" && actor.role !== this.staff.role) {
        throw new ErpError(403, "권한이 변경되었습니다. 변경 내용을 확인한 뒤 다시 저장해 주세요.");
      }
    };
    // Queries starting while the dialog is open must not run under a different cookie.
    await waitForLogin();
    const revision = this.revision;
    const send = async () => {
      const result = await this.send<T>(path, method, data, signal, actor.id);
      checkActive();
      return result;
    };
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof ErpError) || error.status !== 401) throw error;
      checkActive();
      if (this.revision === revision) this.expire();
      await waitForLogin();
      // A second denial reaches the form. The caller can explicitly submit again.
      try { return await send(); }
      catch (retryError) {
        if (retryError instanceof ErpError && retryError.status === 401) this.expire();
        throw retryError;
      }
    }
  };
}
