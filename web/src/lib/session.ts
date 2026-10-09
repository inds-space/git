// The signed-in IND's Space account (shared auth.inds.space session cookie).

import { useEffect, useState } from "preact/hooks";
import { api, ApiError, AUTH_ORIGIN, invalidate } from "./api";
import type { Principal } from "./types";

type State = { status: "loading" } | { status: "anonymous" } | { status: "signed-in"; me: Principal };

let state: State = { status: "loading" };
const listeners = new Set<(state: State) => void>();

function set(next: State) {
  state = next;
  for (const listener of listeners) listener(state);
}

export async function loadSession() {
  try {
    const { principal } = await api<{ principal: Principal }>("/api/auth/me");
    set({ status: "signed-in", me: principal });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status === 401) set({ status: "anonymous" });
    else set({ status: "anonymous" });
  }
}

export function useSession(): State {
  const [value, setValue] = useState(state);
  useEffect(() => {
    listeners.add(setValue);
    if (value !== state) setValue(state);
    return () => void listeners.delete(setValue);
  }, []);
  return value;
}

export function useMe(): Principal | null {
  const session = useSession();
  return session.status === "signed-in" ? session.me : null;
}

export function signInUrl(returnTo = location.href): string {
  return `${AUTH_ORIGIN}/sign-in?returnTo=${encodeURIComponent(returnTo)}`;
}

export function signIn(returnTo?: string) {
  location.assign(signInUrl(returnTo));
}

export async function signOut() {
  await fetch(`${AUTH_ORIGIN}/api/auth/sign-out`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
  try {
    localStorage.removeItem("inds-dev-token");
  } catch {}
  invalidate();
  set({ status: "anonymous" });
}

/** Owners the viewer can create repositories under: themselves and orgs they administer. */
export function ownerChoices(me: Principal): Array<{ slug: string; type: "user" | "org"; label: string }> {
  const choices: Array<{ slug: string; type: "user" | "org"; label: string }> = [];
  if (me.username) choices.push({ slug: me.username, type: "user", label: me.username });
  for (const org of me.organizations) {
    const roles = org.role.split(",").map((role) => role.trim());
    if (roles.includes("owner") || roles.includes("admin") || me.roles.includes("admin")) choices.push({ slug: org.slug, type: "org", label: org.slug });
  }
  return choices;
}
