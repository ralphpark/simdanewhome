import { createContext, useCallback, useContext, useLayoutEffect, useRef } from "react";
import { ErpError, type ErpRequest } from "./session";
export { ErpError } from "./session";
import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ErpErrorResponse } from "@shared/erp-schema";

export const visitsPreparing = (error: unknown) => error instanceof ErpError && error.fields.visits === "pending";

export const sessionChanged = "erp:session-changed";

export function newErpCache() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 15_000 }, mutations: { retry: false, gcTime: 0 } },
  });
}

export async function request<T>(path: string, method = "GET", data?: unknown, signal?: AbortSignal, expectedStaffId?: string): Promise<T> {
  const response = await fetch(`/api/erp/${path}`, {
    method, signal, credentials: "same-origin", cache: "no-store",
    headers: {
      ...(method !== "GET" && { "Content-Type": "application/json" }),
      ...(expectedStaffId && { "X-ERP-Staff-Id": expectedStaffId }),
    },
    ...(method !== "GET" && {
      body: JSON.stringify(data ?? {}),
    }),
  });
  if (!response.ok) {
    if ([403, 409].includes(response.status) && path !== "me" && path !== "login") {
      window.dispatchEvent(new Event(sessionChanged));
    }
    const error: Partial<ErpErrorResponse> = await response.json().catch(() => ({}));
    throw new ErpError(response.status, error.message || "요청을 처리하지 못했습니다.", error.fields);
  }
  return response.status === 204 ? undefined : response.json();
}

export const RequestContext = createContext<ErpRequest>(request);
export function useWorkspaceRequest(): ErpRequest {
  const send = useContext(RequestContext);
  const lifetime = useRef<AbortController>();
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  return useCallback(<T,>(path: string, method?: string, data?: unknown, signal?: AbortSignal) =>
    send<T>(path, method, data, signal ?? lifetime.current?.signal), [send]);
}
export function useErpQuery<T>(path: string, enabled = true, keepPrevious = false) {
  const send = useWorkspaceRequest();
  return useQuery<T>({ queryKey: [path], queryFn: ({ signal }) => send<T>(path, "GET", undefined, signal), enabled, placeholderData: keepPrevious ? previous => previous : undefined });
}

export function useRefresh() {
  const cache = useQueryClient();
  return () => cache.invalidateQueries();
}

export function errorText(error: unknown) {
  return error instanceof ErpError ? error.message : "불러오지 못했습니다. 연결 상태를 확인하고 다시 시도해 주세요.";
}
