// History-API routing: links are plain <a href>, intercepted here.

import { useEffect, useState } from "preact/hooks";

export interface Location {
  path: string;
  query: URLSearchParams;
  hash: string;
}

function read(): Location {
  return { path: location.pathname, query: new URLSearchParams(location.search), hash: location.hash.slice(1) };
}

const listeners = new Set<(location: Location) => void>();
let currentLocation = read();

function notify() {
  currentLocation = read();
  for (const listener of listeners) listener(currentLocation);
}

export function navigate(to: string, options: { replace?: boolean; keepScroll?: boolean } = {}) {
  const url = new URL(to, location.href);
  if (url.origin !== location.origin) {
    location.assign(url.href);
    return;
  }
  const next = url.pathname + url.search + url.hash;
  if (next === location.pathname + location.search + location.hash) {
    if (url.hash && !options.keepScroll) scrollToHash(url.hash.slice(1));
    return;
  }
  history[options.replace ? "replaceState" : "pushState"](null, "", next);
  notify();
  if (options.keepScroll) return;
  if (url.hash) requestAnimationFrame(() => scrollToHash(url.hash.slice(1)));
  else window.scrollTo(0, 0);
}

export function scrollToHash(id: string) {
  const decoded = decodeURIComponent(id);
  const element = document.getElementById(decoded) ?? document.getElementById(`user-content-${decoded}`);
  if (element) element.scrollIntoView({ block: "start" });
}

/** Update the query string without adding a history entry or scrolling. */
export function setQuery(params: Record<string, string | null | undefined>) {
  const query = new URLSearchParams(location.search);
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined || value === "") query.delete(key);
    else query.set(key, value);
  }
  const search = query.toString();
  navigate(location.pathname + (search ? `?${search}` : ""), { replace: true, keepScroll: true });
}

export function useLocation(): Location {
  const [value, setValue] = useState(currentLocation);
  useEffect(() => {
    listeners.add(setValue);
    if (value !== currentLocation) setValue(currentLocation);
    return () => void listeners.delete(setValue);
  }, []);
  return value;
}

/** Paths the Worker serves itself; never handled by the app. */
function isServerPath(path: string): boolean {
  return path.startsWith("/api/") || path === "/mcp" || path === "/llms.txt" || path.startsWith("/.well-known/") || /^\/[^/]+\/[^/]+\.git(\/|$)/.test(path);
}

export function startRouter() {
  if ("scrollRestoration" in history) history.scrollRestoration = "auto";
  window.addEventListener("popstate", notify);
  document.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element | null)?.closest?.("a");
    if (!anchor || !anchor.href || anchor.target || anchor.hasAttribute("download") || anchor.dataset.native !== undefined) return;
    const url = new URL(anchor.href);
    if (url.origin !== location.origin || isServerPath(url.pathname)) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  });
}

/** Match "/:owner/:repo/issues/:n" style patterns; "*" captures the rest. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const parts = pattern.split("/").filter(Boolean);
  const segments = path.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === "*") {
      params["*"] = segments.slice(i).map(decodeURIComponent).join("/");
      return params;
    }
    const segment = segments[i];
    if (segment === undefined) return null;
    if (part.startsWith(":")) params[part.slice(1)] = decodeURIComponent(segment);
    else if (part !== segment) return null;
  }
  return segments.length === parts.length ? params : null;
}
