// Git-specific widgets: ref picker, clone menu, commit lines.

import { useMemo, useState } from "preact/hooks";
import { api } from "../lib/api";
import { encodePath, shortSha } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import type { Commit } from "../lib/types";
import { Avatar, Button, CopyButton, Popover, Segmented, Time, toastError } from "./core";
import { Icon } from "./icons";

export function RefPicker({ value, hrefFor, onSelect, label = "Switch branches or tags", allowCreate = true, small }: {
  value: string;
  hrefFor?: (ref: string) => string;
  onSelect?: (ref: string) => void;
  label?: string;
  allowCreate?: boolean;
  small?: boolean;
}) {
  const ctx = useRepo();
  const [tab, setTab] = useState<"branches" | "tags">("branches");
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const data = ctx.branches.data;
  const isSha = /^[0-9a-f]{40}$/.test(value);
  const isTag = !!data?.tags.some((tag) => tag.name === value) && !data?.branches.some((branch) => branch.name === value);
  const names = useMemo(() => {
    const list = tab === "branches" ? (data?.branches ?? []).map((branch) => ({ name: branch.name, default: branch.default })) : (data?.tags ?? []).map((tag) => ({ name: tag.name, default: false }));
    const needle = filter.trim().toLowerCase();
    return needle ? list.filter((item) => item.name.toLowerCase().includes(needle)) : list;
  }, [data, tab, filter]);
  const exact = names.some((item) => item.name === filter.trim());
  const canCreate = allowCreate && tab === "branches" && ctx.can("write") && filter.trim() && !exact && !!hrefFor;

  const create = async (close: () => void) => {
    const name = filter.trim();
    setCreating(true);
    try {
      await api(ctx.api("/branches"), { body: { name, from: value } });
      ctx.branches.reload();
      close();
      navigate(hrefFor!(name));
    } catch (error) {
      toastError(error);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Popover
      trigger={({ toggle, open }) => (
        <Button size={small ? "sm" : "md"} class="ref-button" onClick={toggle} aria-expanded={open} aria-label={label} title={value}>
          <Icon name={isTag ? "tag" : isSha ? "commit" : "branch"} />
          <span class="truncate">{isSha ? shortSha(value) : value}</span>
          <Icon name="chevronDown" size={12} />
        </Button>
      )}
    >
      {(close) => (
        <div class="picker">
          <div class="picker-head">{label}</div>
          <input class="input" placeholder={tab === "branches" ? "Find or create a branch…" : "Find a tag…"} value={filter} onInput={(event) => setFilter(event.currentTarget.value)} autoFocus aria-label="Filter" />
          <Segmented label="Ref type" value={tab} onChange={setTab} options={[{ value: "branches", label: "Branches" }, { value: "tags", label: "Tags" }]} />
          <div class="picker-list">
            {names.map((item) => {
              const active = item.name === value;
              const content = (
                <>
                  <Icon name="check" class="check-mark" />
                  <span class="grow">{item.name}</span>
                  {item.default && <span class="badge">default</span>}
                </>
              );
              return hrefFor ? (
                <a key={item.name} class={`picker-item ${active ? "is-active" : ""}`} href={hrefFor(item.name)} onClick={close} aria-current={active ? "true" : undefined}>
                  {content}
                </a>
              ) : (
                <button key={item.name} type="button" class={`picker-item ${active ? "is-active" : ""}`} onClick={() => { onSelect?.(item.name); close(); }}>
                  {content}
                </button>
              );
            })}
            {!names.length && !canCreate && <div class="picker-empty">{data ? `Nothing found` : "Loading…"}</div>}
            {canCreate && (
              <button type="button" class="picker-item" disabled={creating} onClick={() => create(close)}>
                <Icon name="branch" />
                <span class="grow">Create branch <strong>{filter.trim()}</strong> from {isSha ? shortSha(value) : value}</span>
              </button>
            )}
          </div>
          <div class="row-flex" style={{ padding: "4px 6px 2px", fontSize: "12px" }}>
            <a href={`${ctx.base}/${tab}`} onClick={close}>View all {tab}</a>
          </div>
        </div>
      )}
    </Popover>
  );
}

export function CloneMenu({ refName }: { refName: string }) {
  const ctx = useRepo();
  const url = ctx.info.cloneUrl;
  const archive = (format: string) => `${ctx.api("/archive")}?ref=${encodeURIComponent(refName)}&format=${format}`;
  return (
    <Popover
      align="right"
      trigger={({ toggle, open }) => (
        <Button variant="primary" onClick={toggle} aria-expanded={open}>
          <Icon name="code" />Code<Icon name="chevronDown" size={12} />
        </Button>
      )}
    >
      {() => (
        <div class="clone-box">
          <h4><Icon name="terminal" />Clone with HTTPS</h4>
          <div class="input-group">
            <input class="input input-mono input-sm" readOnly value={url} onFocus={(event) => event.currentTarget.select()} aria-label="Clone URL" />
            <CopyButton text={url} label="Copy clone URL" />
          </div>
          <p class="mini-help">
            Use your username and a <a href="/settings/tokens">Git token</a> as the password.
            {ctx.info.repository.visibility === "public" && " Public repositories clone without signing in."}
          </p>
          <div class="menu-sep" />
          <a class="menu-item" href={archive("zip")} data-native download><Icon name="download" />Download ZIP</a>
          <a class="menu-item" href={archive("tar.gz")} data-native download><Icon name="download" />Download tar.gz</a>
        </div>
      )}
    </Popover>
  );
}

export function ShaLink({ sha }: { sha: string }) {
  const ctx = useRepo();
  return (
    <span class="btn-group">
      <a class="sha-link" href={`${ctx.base}/commit/${sha}`} title={sha}>{shortSha(sha)}</a>
    </span>
  );
}

/** The latest commit above a file listing. */
export function CommitStrip({ commit, historyHref }: { commit: Commit; historyHref?: string }) {
  const ctx = useRepo();
  return (
    <div class="commit-strip">
      <Avatar name={commit.author.name} size={22} />
      <span class="author truncate" style={{ maxWidth: "180px" }}>{commit.author.name}</span>
      <span class="message"><a href={`${ctx.base}/commit/${commit.sha}`} title={commit.message}>{commit.subject}</a></span>
      <span class="side">
        <a class="sha hide-sm" href={`${ctx.base}/commit/${commit.sha}`}>{shortSha(commit.sha)}</a>
        <span class="hide-sm"><Time value={commit.committer.date} /></span>
        {historyHref && <a href={historyHref}><Icon name="history" />History</a>}
      </span>
    </div>
  );
}

export function treeHref(base: string, ref: string, path: string): string {
  return `${base}/tree/${encodePath(ref)}${path ? "/" + encodePath(path) : ""}`;
}

export function blobHref(base: string, ref: string, path: string): string {
  return `${base}/blob/${encodePath(ref)}/${encodePath(path)}`;
}

export function Crumbs({ refName, path, leaf = true }: { refName: string; path: string; leaf?: boolean }) {
  const ctx = useRepo();
  const parts = path.split("/").filter(Boolean);
  return (
    <nav class="crumbs" aria-label="Path">
      <a href={treeHref(ctx.base, refName, "")}>{ctx.name}</a>
      {parts.map((part, index) => {
        const sub = parts.slice(0, index + 1).join("/");
        const last = index === parts.length - 1;
        return (
          <span key={sub} class="row-flex" style={{ gap: 0 }}>
            <span class="sep">/</span>
            {last && leaf ? <strong>{part}</strong> : <a href={treeHref(ctx.base, refName, sub)}>{part}</a>}
          </span>
        );
      })}
      {parts.length > 0 && <CopyButton text={path} label="Copy path" />}
    </nav>
  );
}
