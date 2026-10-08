// Edit, create and upload files in the browser, committing to a branch or a new pull request branch.

import { useEffect, useRef, useState } from "preact/hooks";
import { api, qs, useApi } from "../lib/api";
import { basename, bytes, dirname, encodePath, title } from "../lib/format";
import { splitRef, useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import { useMe } from "../lib/session";
import type { Blob } from "../lib/types";
import { Button, cx, ErrorState, Field, Markdown, Notice, Segmented, Skeleton } from "../ui/core";
import { blobHref, treeHref } from "../ui/git";
import { Icon } from "../ui/icons";

function useTarget(rest: string) {
  const ctx = useRepo();
  const ready = !!ctx.branches.data;
  const { ref, path } = splitRef(rest, ctx.branches.data, ctx.branches.data?.defaultBranch ?? ctx.info.repository.default_branch);
  return { ready: ready || ctx.info.empty, ref: ctx.info.empty ? ctx.info.repository.default_branch : ref, path };
}

function CommitPanel({ refName, defaultMessage, busy, error, onCommit }: {
  refName: string;
  defaultMessage: string;
  busy: boolean;
  error: string | null;
  onCommit: (options: { message: string; branch: string | null }) => void;
}) {
  const me = useMe();
  const [message, setMessage] = useState("");
  const [description, setDescription] = useState("");
  const [mode, setMode] = useState<"direct" | "branch">("direct");
  const [branch, setBranch] = useState(`${(me?.username ?? "patch").toLowerCase()}-patch-${Math.random().toString(36).slice(2, 6)}`);
  const full = [message.trim() || defaultMessage, description.trim()].filter(Boolean).join("\n\n");
  return (
    <div class="box">
      <div class="box-head"><h3>Commit changes</h3></div>
      <div class="box-body form">
        <Field label="Commit message"><input class="input" value={message} placeholder={defaultMessage} onInput={(event) => setMessage(event.currentTarget.value)} /></Field>
        <Field label={<>Extended description <span class="muted">(optional)</span></>}><textarea class="input" rows={3} value={description} onInput={(event) => setDescription(event.currentTarget.value)} /></Field>
        <div class="choices">
          <label class="choice"><input type="radio" checked={mode === "direct"} onChange={() => setMode("direct")} /><Icon name="commit" /><span>Commit directly to <span class="branch-pill">{refName}</span></span></label>
          <label class="choice"><input type="radio" checked={mode === "branch"} onChange={() => setMode("branch")} /><Icon name="pull" /><span>Create a new branch and start a pull request<small>Recommended when others should review.</small></span></label>
        </div>
        {mode === "branch" && <Field label="Branch name"><input class="input input-mono" value={branch} onInput={(event) => setBranch(event.currentTarget.value)} /></Field>}
        {error && <Notice kind="error">{error}</Notice>}
        <div class="form-actions">
          <Button variant="primary" busy={busy} disabled={mode === "branch" && !branch.trim()} onClick={() => onCommit({ message: full, branch: mode === "branch" ? branch.trim() : null })}>
            {mode === "branch" ? "Commit and continue" : "Commit changes"}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function Editor({ mode, rest }: { mode: "edit" | "new"; rest: string }) {
  const ctx = useRepo();
  const target = useTarget(rest);
  const blob = useApi<Blob>(mode === "edit" && target.ready ? ctx.api("/blob" + qs({ ref: target.ref, path: target.path })) : null);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dir = mode === "edit" ? dirname(target.path) : target.path;
  const original = mode === "edit" ? target.path : null;

  useEffect(() => {
    if (mode === "edit" && blob.data && !loaded) {
      setName(basename(target.path));
      setContent(blob.data.content ?? "");
      setLoaded(true);
    }
  }, [blob.data]);
  useEffect(() => title(mode === "edit" ? `Editing ${target.path}` : "New file"), [mode, target.path]);

  // Leaving with unsaved edits asks first.
  useEffect(() => {
    const dirty = mode === "edit" ? loaded && content !== (blob.data?.content ?? "") : content.length > 0;
    if (!dirty) return;
    const onLeave = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [content, loaded]);

  if (!ctx.can("write")) return <Notice kind="warn">You need write access to change files here. Fork the repository to propose changes.</Notice>;
  if (!target.ready || (mode === "edit" && !blob.data && !blob.error)) return <Skeleton rows={10} />;
  if (blob.error) return <ErrorState error={blob.error} />;
  if (blob.data && (blob.data.binary || blob.data.lfs || blob.data.truncated)) return <Notice kind="warn">This file can't be edited in the browser.</Notice>;

  const path = [dir, name.trim()].filter(Boolean).join("/").replace(/\/+/g, "/");
  const isMarkdown = /\.(md|markdown)$/i.test(name);
  const defaultMessage = mode === "new" ? `Create ${path || "file"}` : original !== path ? `Rename ${original} to ${path}` : `Update ${path}`;

  const commit = async ({ message, branch }: { message: string; branch: string | null }) => {
    if (!name.trim()) return setError("Name your file.");
    setBusy(true);
    setError(null);
    try {
      const changes: Array<Record<string, unknown>> = [{ path, content }];
      if (original && original !== path) changes.unshift({ path: original, delete: true });
      const head = ctx.branches.data?.branches.find((item) => item.name === target.ref)?.sha;
      await api(ctx.api("/commits"), {
        body: {
          branch: branch ?? target.ref,
          message,
          changes,
          ...(branch ? { startFrom: target.ref } : head ? { expectedHeadSha: head } : {}),
        },
      });
      ctx.branches.reload();
      ctx.reload();
      if (branch) navigate(`${ctx.base}/compare/${encodePath(target.ref)}...${encodePath(branch)}`);
      else navigate(blobHref(ctx.base, target.ref, path));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Commit failed");
      setBusy(false);
    }
  };

  return (
    <div class="stack">
      <div class="code-bar">
        <nav class="crumbs grow" aria-label="Path">
          <a href={treeHref(ctx.base, target.ref, "")}>{ctx.name}</a>
          {dir.split("/").filter(Boolean).map((part, index, parts) => (
            <span key={index} class="row-flex" style={{ gap: 0 }}><span class="sep">/</span><a href={treeHref(ctx.base, target.ref, parts.slice(0, index + 1).join("/"))}>{part}</a></span>
          ))}
          <span class="sep">/</span>
          <input class="input input-sm input-mono" style={{ width: "260px" }} value={name} onInput={(event) => setName(event.currentTarget.value)} placeholder="Name your file…" aria-label="File name" autoFocus={mode === "new"} />
          <span class="muted small">in <span class="branch-pill">{target.ref}</span></span>
        </nav>
        <Button href={mode === "edit" ? blobHref(ctx.base, target.ref, target.path) : treeHref(ctx.base, target.ref, dir)}>Cancel</Button>
      </div>
      <div class="box editor-box">
        <div class="editor-head">
          <Segmented label="Mode" value={tab} onChange={setTab} options={[{ value: "edit", label: mode === "edit" ? "Edit file" : "Edit new file", icon: "pencil" }, { value: "preview", label: "Preview", icon: "eye" }]} />
          <span class="grow" />
          <span class="muted small">{bytes(new TextEncoder().encode(content).length)}</span>
        </div>
        {tab === "edit" ? (
          <textarea
            class="editor-area"
            value={content}
            spellcheck={false}
            aria-label="File contents"
            onInput={(event) => setContent(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Tab") return;
              event.preventDefault();
              const area = event.currentTarget;
              const { selectionStart, selectionEnd } = area;
              const next = content.slice(0, selectionStart) + "  " + content.slice(selectionEnd);
              setContent(next);
              requestAnimationFrame(() => area.setSelectionRange(selectionStart + 2, selectionStart + 2));
            }}
          />
        ) : (
          <div class="readme-body">
            {isMarkdown ? <Markdown source={content} ctx={{ owner: ctx.owner, repo: ctx.name, ref: target.ref, dir }} /> : <pre class="mono" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{content}</pre>}
          </div>
        )}
      </div>
      <CommitPanel refName={target.ref} defaultMessage={defaultMessage} busy={busy} error={error} onCommit={commit} />
    </div>
  );
}

interface Pick {
  path: string;
  file: File;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytesArray = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytesArray.length; i += 0x8000) binary += String.fromCharCode(...bytesArray.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function Upload({ rest }: { rest: string }) {
  const ctx = useRepo();
  const target = useTarget(rest);
  const [files, setFiles] = useState<Pick[]>([]);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => title("Upload files"), []);

  if (!ctx.can("write")) return <Notice kind="warn">You need write access to upload files here.</Notice>;
  if (!target.ready) return <Skeleton rows={6} />;
  const dir = target.path;

  const add = (list: FileList | File[]) => {
    const picks = Array.from(list).map((file) => ({ path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name, file }));
    setFiles((current) => [...current.filter((item) => !picks.some((pick) => pick.path === item.path)), ...picks]);
  };
  const total = files.reduce((sum, item) => sum + item.file.size, 0);
  const tooBig = files.find((item) => item.file.size > 10 * 1024 * 1024);

  const commit = async ({ message, branch }: { message: string; branch: string | null }) => {
    setBusy(true);
    setError(null);
    try {
      const changes = await Promise.all(files.map(async (item) => ({
        path: [dir, item.path].filter(Boolean).join("/"),
        content: toBase64(await item.file.arrayBuffer()),
        encoding: "base64",
      })));
      await api(ctx.api("/commits"), { body: { branch: branch ?? target.ref, message, changes, ...(branch ? { startFrom: target.ref } : {}) } });
      ctx.branches.reload();
      ctx.reload();
      navigate(branch ? `${ctx.base}/compare/${encodePath(target.ref)}...${encodePath(branch)}` : treeHref(ctx.base, target.ref, dir));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Upload failed");
      setBusy(false);
    }
  };

  return (
    <div class="stack">
      <div class="code-bar">
        <h1 class="grow" style={{ fontSize: "18px" }}>Upload files to <span class="mono">{ctx.name}/{dir}</span> on <span class="branch-pill">{target.ref}</span></h1>
        <Button href={treeHref(ctx.base, target.ref, dir)}>Cancel</Button>
      </div>
      <div
        class={cx("drop-zone", over && "is-over")}
        onDragOver={(event) => { event.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => { event.preventDefault(); setOver(false); if (event.dataTransfer?.files) add(event.dataTransfer.files); }}
      >
        <Icon name="upload" size={28} />
        <strong>Drag files here</strong>
        <span>or <button type="button" class="btn btn-link" onClick={() => input.current?.click()}>choose your files</button> — up to 10 MB each. Larger files belong in Git LFS.</span>
        <input ref={input} type="file" multiple hidden onChange={(event) => event.currentTarget.files && add(event.currentTarget.files)} />
      </div>
      {files.length > 0 && (
        <ul class="list box">
          {files.map((item) => (
            <li key={item.path}>
              <div class="list-item list-item-static" style={{ alignItems: "center" }}>
                <Icon name="file" class="muted" />
                <span class="grow mono small truncate">{[dir, item.path].filter(Boolean).join("/")}</span>
                <span class={cx("small", item.file.size > 10 * 1024 * 1024 ? "bad" : "muted")}>{bytes(item.file.size)}</span>
                <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${item.path}`} onClick={() => setFiles((list) => list.filter((value) => value !== item))} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {tooBig && <Notice kind="error">{tooBig.path} is larger than 10 MB. Push large files with Git LFS instead.</Notice>}
      {files.length > 0 && !tooBig && total < 45 * 1024 * 1024 && (
        <CommitPanel refName={target.ref} defaultMessage={files.length === 1 ? `Add ${files[0].path}` : `Add ${files.length} files`} busy={busy} error={error} onCommit={commit} />
      )}
      {total >= 45 * 1024 * 1024 && <Notice kind="error">Upload at most 45 MB at once.</Notice>}
    </div>
  );
}
