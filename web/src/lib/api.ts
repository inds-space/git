// Fetching from the forge API, with a small cache so navigating back is instant.

import { useCallback, useEffect, useRef, useState } from "preact/hooks";

declare const __AUTH_ORIGIN__: string;
export const AUTH_ORIGIN = __AUTH_ORIGIN__;

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> = {}) {
    super(message);
  }
}

const local = location.hostname === "localhost" || location.hostname === "127.0.0.1";

/** Local development signs in with a fake bearer token (wrangler --env dev). */
function devToken(): string | null {
  if (!local) return null;
  try {
    return localStorage.getItem("inds-dev-token");
  } catch {
    return null;
  }
}

export function apiHeaders(extra: HeadersInit = {}): Headers {
  const headers = new Headers(extra);
  const token = devToken();
  if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
  return headers;
}

type Body = Record<string, unknown> | unknown[] | undefined;

export async function api<T = any>(path: string, init: { method?: string; body?: Body; raw?: BodyInit; headers?: HeadersInit; signal?: AbortSignal } = {}): Promise<T> {
  const headers = apiHeaders(init.headers);
  let body: BodyInit | undefined = init.raw;
  if (init.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.body);
  }
  const method = init.method ?? (body ? "POST" : "GET");
  const response = await fetch(path, { method, headers, body, credentials: "same-origin", signal: init.signal });
  if (method !== "GET") invalidate(path);
  if (response.status === 204) return undefined as T;
  const type = response.headers.get("content-type") ?? "";
  const data = type.includes("json") ? await response.json().catch(() => ({})) : await response.text();
  if (!response.ok) {
    const message = typeof data === "object" && data && "error" in data ? String((data as { error: unknown }).error) : `Request failed (${response.status})`;
    throw new ApiError(response.status, message, typeof data === "object" ? data : {});
  }
  return data as T;
}

/** Repository API path: repoApi("acme", "app", "/issues"). */
export function repoApi(owner: string, name: string, rest = ""): string {
  return `/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${rest}`;
}

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

// Cache: last good response per GET path. Writes invalidate the repository's entries.
const cache = new Map<string, unknown>();
const listeners = new Set<() => void>();

export function invalidate(path?: string) {
  if (!path) cache.clear();
  else {
    const repo = path.match(/^\/api\/repos\/[^/]+\/[^/?]+/)?.[0];
    const prefix = repo ?? path.split("?")[0];
    for (const key of cache.keys()) if (key.startsWith(prefix) || key.startsWith("/api/repos?") || key.startsWith("/api/owners/")) cache.delete(key);
  }
  for (const listener of listeners) listener();
}

export interface Resource<T> {
  data: T | undefined;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
  mutate: (next: T | ((current: T | undefined) => T | undefined)) => void;
}

/** GET a path; null skips the request. Shows cached data while revalidating. */
export function useApi<T = any>(path: string | null): Resource<T> {
  const [state, setState] = useState<{ path: string | null; data: T | undefined; error: ApiError | null; loading: boolean }>(() => ({
    path,
    data: path ? (cache.get(path) as T | undefined) : undefined,
    error: null,
    loading: !!path,
  }));
  const [version, setVersion] = useState(0);
  const current = useRef(path);
  current.current = path;

  useEffect(() => {
    const onInvalidate = () => setVersion((value) => value + 1);
    listeners.add(onInvalidate);
    return () => void listeners.delete(onInvalidate);
  }, []);

  useEffect(() => {
    if (!path) {
      setState({ path, data: undefined, error: null, loading: false });
      return;
    }
    const cached = cache.get(path) as T | undefined;
    setState((previous) => ({
      path,
      data: cached ?? (previous.path === path ? previous.data : undefined),
      error: null,
      loading: true,
    }));
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal }).then(
      (data) => {
        cache.set(path, data);
        if (current.current === path) setState({ path, data, error: null, loading: false });
      },
      (error) => {
        if (controller.signal.aborted) return;
        const apiError = error instanceof ApiError ? error : new ApiError(0, "Network error — check your connection");
        if (current.current === path) setState((previous) => ({ ...previous, error: apiError, loading: false }));
      }
    );
    return () => controller.abort();
  }, [path, version]);

  const reload = useCallback(() => {
    if (path) cache.delete(path);
    setVersion((value) => value + 1);
  }, [path]);

  const mutate = useCallback((next: T | ((current: T | undefined) => T | undefined)) => {
    setState((previous) => {
      const data = typeof next === "function" ? (next as (current: T | undefined) => T | undefined)(previous.data) : next;
      if (path && data !== undefined) cache.set(path, data);
      return { ...previous, data };
    });
  }, [path]);

  const stale = state.path !== path;
  return {
    data: stale ? (path ? (cache.get(path) as T | undefined) : undefined) : state.data,
    error: stale ? null : state.error,
    loading: stale ? !!path : state.loading,
    reload,
    mutate,
  };
}
