// Repository page context: who we are looking at and what the viewer may do.

import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { repoApi, useApi, type Resource } from "./api";
import type { Branches, Permission, RepoInfo } from "./types";

export interface RepoCtx {
  owner: string;
  name: string;
  info: RepoInfo;
  base: string;
  api: (rest?: string) => string;
  can: (needed: Permission) => boolean;
  branches: Resource<Branches>;
  reload: () => void;
}

export const RepoContext = createContext<RepoCtx | null>(null);

export function useRepo(): RepoCtx {
  const ctx = useContext(RepoContext);
  if (!ctx) throw new Error("useRepo outside a repository");
  return ctx;
}

const RANK: Record<Permission, number> = { read: 1, write: 2, admin: 3 };

export function permits(permission: Permission | null, needed: Permission, archived = false): boolean {
  if (!permission) return false;
  if (archived && needed !== "read") return false;
  return RANK[permission] >= RANK[needed];
}

export function useBranches(owner: string, name: string, enabled = true) {
  return useApi<Branches>(enabled ? repoApi(owner, name, "/branches") : null);
}

/**
 * Split "feature/x/src/app.ts" into a ref and a path using the known branch
 * and tag names (longest match wins), like GitHub's tree/blob URLs.
 */
export function splitRef(rest: string, branches: Branches | undefined, fallback: string): { ref: string; path: string } {
  const segments = rest.split("/").filter(Boolean);
  if (!segments.length) return { ref: fallback, path: "" };
  // Search results and relative links say HEAD: the default branch.
  if (segments[0] === "HEAD") return { ref: fallback, path: segments.slice(1).join("/") };
  if (/^[0-9a-f]{40}$/.test(segments[0])) return { ref: segments[0], path: segments.slice(1).join("/") };
  const names = new Set([...(branches?.branches.map((branch) => branch.name) ?? []), ...(branches?.tags.map((tag) => tag.name) ?? [])]);
  for (let length = segments.length; length > 0; length--) {
    const candidate = segments.slice(0, length).join("/");
    if (names.has(candidate)) return { ref: candidate, path: segments.slice(length).join("/") };
  }
  return { ref: segments[0], path: segments.slice(1).join("/") };
}
