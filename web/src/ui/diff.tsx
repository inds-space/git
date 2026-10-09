// File diffs: unified or split, highlighted, with optional inline review threads.

import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { highlightLines, languageFor, loadHighlighter } from "../lib/highlight";
import { encodePath, plural } from "../lib/format";
import type { FilePatch, Hunk } from "../lib/types";
import { Button, cx, Segmented } from "./core";
import { Icon, type IconName } from "./icons";

export type Side = "old" | "new";

export interface DiffComments {
  /** Thread (existing comments and/or an open form) to show under a line. */
  render: (path: string, side: Side, line: number) => ComponentChildren | null;
  /** Start a comment on a line; omitted when the viewer cannot comment. */
  start?: (path: string, side: Side, line: number) => void;
}

interface Row {
  kind: "hunk" | "ctx" | "add" | "del";
  text: string;
  oldLine?: number;
  newLine?: number;
  oldHtml?: string;
  newHtml?: string;
}

const NO_ROWS: Row[] = [];

function buildRows(hunks: Hunk[]): Row[] {
  const rows: Row[] = [];
  for (const hunk of hunks) {
    rows.push({ kind: "hunk", text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@` });
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (line.t === " ") rows.push({ kind: "ctx", text: line.s, oldLine: oldLine++, newLine: newLine++ });
      else if (line.t === "-") rows.push({ kind: "del", text: line.s, oldLine: oldLine++ });
      else rows.push({ kind: "add", text: line.s, newLine: newLine++ });
    }
  }
  return rows;
}

/** Highlight each side of the diff as one text so multi-line tokens survive. */
function useHighlightedRows(rows: Row[], path: string): Row[] {
  const [result, setResult] = useState(rows);
  useEffect(() => {
    setResult(rows);
    const language = languageFor(path);
    if (!language || rows.length > 6000) return;
    let cancelled = false;
    loadHighlighter().then((hljs) => {
      if (cancelled) return;
      const oldRows = rows.filter((row) => row.kind === "ctx" || row.kind === "del");
      const newRows = rows.filter((row) => row.kind === "ctx" || row.kind === "add");
      const oldHtml = highlightLines(hljs, oldRows.map((row) => row.text).join("\n"), language);
      const newHtml = highlightLines(hljs, newRows.map((row) => row.text).join("\n"), language);
      if (!oldHtml || !newHtml) return;
      const oldMap = new Map(oldRows.map((row, index) => [row, oldHtml[index]]));
      const newMap = new Map(newRows.map((row, index) => [row, newHtml[index]]));
      setResult(rows.map((row) => ({ ...row, oldHtml: oldMap.get(row), newHtml: newMap.get(row) })));
    });
    return () => void (cancelled = true);
  }, [rows, path]);
  return result;
}

function Code({ html, text }: { html?: string; text: string }) {
  return html !== undefined ? <span dangerouslySetInnerHTML={{ __html: html || "" }} /> : <>{text}</>;
}

const STATUS: Record<FilePatch["status"], { icon: IconName; tone: string; label: string }> = {
  added: { icon: "filePlus", tone: "good", label: "Added" },
  deleted: { icon: "trash", tone: "bad", label: "Deleted" },
  modified: { icon: "fileDiff", tone: "warn", label: "Modified" },
  renamed: { icon: "arrowRight", tone: "purple", label: "Renamed" },
};

export function DiffStat({ additions, deletions, bar = true }: { additions: number; deletions: number; bar?: boolean }) {
  const total = additions + deletions;
  const blocks = 5;
  const added = total ? Math.round((additions / total) * blocks) : 0;
  const removed = total ? Math.min(blocks - added, Math.round((deletions / total) * blocks)) : 0;
  return (
    <span class="diff-stat">
      <span class="add">+{additions}</span>
      <span class="del">−{deletions}</span>
      {bar && (
        <span class="diff-bar" aria-hidden="true">
          {Array.from({ length: blocks }, (_, i) => <i key={i} class={i < added ? "a" : i < added + removed ? "d" : ""} />)}
        </span>
      )}
    </span>
  );
}

function fileId(path: string): string {
  return "diff-" + path.replace(/[^A-Za-z0-9_-]/g, "-");
}

function UnifiedRows({ rows, path, comments }: { rows: Row[]; path: string; comments?: DiffComments }) {
  return (
    <>
      {rows.map((row, index) => {
        if (row.kind === "hunk") {
          return <tr key={index} class="hunk"><td class="num" /><td class="num" /><td class="text" colSpan={2}>{row.text}</td></tr>;
        }
        const side: Side = row.kind === "del" ? "old" : "new";
        const line = side === "old" ? row.oldLine! : row.newLine!;
        const thread = comments?.render(path, side, line);
        return (
          <Fragment key={index}>
            <tr class={row.kind === "add" ? "add" : row.kind === "del" ? "del" : undefined}>
              <td class="num">{row.oldLine ?? ""}</td>
              <td class="num">{row.newLine ?? ""}</td>
              <td class="sign comment-btn">
                {comments?.start && (
                  <button type="button" class="add-comment" aria-label={`Comment on line ${line}`} onClick={() => comments.start!(path, side, line)}>
                    <Icon name="plus" size={12} />
                  </button>
                )}
                {row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}
              </td>
              <td class="text"><Code html={row.kind === "del" ? row.oldHtml : row.newHtml} text={row.text} /></td>
            </tr>
            {thread && <tr class="thread-row"><td colSpan={4}>{thread}</td></tr>}
          </Fragment>
        );
      })}
    </>
  );
}

interface SplitRow {
  hunk?: string;
  left?: Row;
  right?: Row;
}

function pairRows(rows: Row[]): SplitRow[] {
  const out: SplitRow[] = [];
  let dels: Row[] = [];
  let adds: Row[] = [];
  const flush = () => {
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) out.push({ left: dels[i], right: adds[i] });
    dels = [];
    adds = [];
  };
  for (const row of rows) {
    if (row.kind === "del") dels.push(row);
    else if (row.kind === "add") adds.push(row);
    else {
      flush();
      if (row.kind === "hunk") out.push({ hunk: row.text });
      else out.push({ left: row, right: row });
    }
  }
  flush();
  return out;
}

function SplitRows({ rows, path, comments }: { rows: Row[]; path: string; comments?: DiffComments }) {
  const pairs = useMemo(() => pairRows(rows), [rows]);
  return (
    <>
      {pairs.map((pair, index) => {
        if (pair.hunk) return <tr key={index} class="hunk"><td class="num" /><td class="text" colSpan={5}>{pair.hunk}</td></tr>;
        const { left, right } = pair;
        const leftKind = left ? (left.kind === "del" ? "del" : "ctx") : "empty";
        const rightKind = right ? (right.kind === "add" ? "add" : "ctx") : "empty";
        const leftThread = left && left.kind === "del" ? comments?.render(path, "old", left.oldLine!) : null;
        const rightThread = right ? comments?.render(path, "new", right.newLine!) : null;
        const cell = (row: Row | undefined, kind: string, side: Side) => {
          const line = side === "old" ? row?.oldLine : row?.newLine;
          return (
            <>
              <td class={cx("num", kind === "add" && "add-num", kind === "del" && "del-num", kind === "empty" && "empty-cell")}>{line ?? ""}</td>
              <td class={cx("sign comment-btn", kind === "add" && "add-cell", kind === "del" && "del-cell", kind === "empty" && "empty-cell")}>
                {row && comments?.start && (
                  <button type="button" class="add-comment" aria-label={`Comment on line ${line}`} onClick={() => comments.start!(path, side, line!)}>
                    <Icon name="plus" size={12} />
                  </button>
                )}
                {kind === "add" ? "+" : kind === "del" ? "−" : ""}
              </td>
              <td class={cx("text", kind === "add" && "add-cell", kind === "del" && "del-cell", kind === "empty" && "empty-cell")}>
                {row && <Code html={side === "old" ? row.oldHtml : row.newHtml} text={row.text} />}
              </td>
            </>
          );
        };
        return (
          <Fragment key={index}>
            <tr>
              {cell(left, leftKind, "old")}
              {cell(right, rightKind, "new")}
            </tr>
            {(leftThread || rightThread) && (
              <tr class="thread-row">
                <td colSpan={3}>{leftThread}</td>
                <td colSpan={3}>{rightThread}</td>
              </tr>
            )}
          </Fragment>
        );
      })}
    </>
  );
}

function FileDiff({ file, view, fileHref, comments, defaultOpen }: {
  file: FilePatch;
  view: "unified" | "split";
  fileHref?: (path: string) => string;
  comments?: DiffComments;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [forced, setForced] = useState(false);
  const rows = useMemo(() => buildRows(file.hunks), [file]);
  const big = rows.length > 1500 && !forced;
  const highlighted = useHighlightedRows(open && !big ? rows : NO_ROWS, file.path);
  const status = STATUS[file.status];
  const renamed = file.status === "renamed" && file.oldPath && file.oldPath !== file.path;
  const mode = file.oldMode && file.newMode && file.oldMode !== file.newMode ? `${file.oldMode} → ${file.newMode}` : null;

  return (
    <div class={cx("box diff-file", !open && "collapsed")} id={fileId(file.path)}>
      <div class="diff-file-head">
        <button type="button" class="diff-toggle" aria-expanded={open} aria-label={open ? "Collapse file" : "Expand file"} onClick={() => setOpen((value) => !value)}>
          <Icon name="chevronDown" />
        </button>
        <DiffStat additions={file.additions} deletions={file.deletions} />
        <span class="path">
          {renamed && <><span class="old">{file.oldPath}</span> → </>}
          {fileHref && file.status !== "deleted" ? <a href={fileHref(file.path)}>{file.path}</a> : file.path}
        </span>
        <span class={cx("badge", `badge-${status.tone === "good" ? "good" : status.tone === "bad" ? "bad" : status.tone === "purple" ? "merged" : "muted"}`)}>
          {status.label}{renamed && file.similarity !== undefined && file.similarity < 100 ? ` ${file.similarity}%` : ""}
        </span>
        {mode && <span class="badge badge-muted">{mode}</span>}
      </div>
      {open && (
        <div class="diff-body">
          {file.binary ? <div class="diff-message">Binary file not shown.</div>
            : file.tooLarge ? <div class="diff-message">This diff is too large to show here.{fileHref && file.status !== "deleted" && <> <a href={fileHref(file.path)}>View the file</a>.</>}</div>
            : !file.hunks.length ? <div class="diff-message">{renamed ? "File renamed without changes." : mode ? "File mode changed." : "No content changes."}</div>
            : big ? (
              <div class="diff-message">
                Large diff ({plural(rows.length, "line")}) is hidden to keep the page fast.
                <div><Button size="sm" onClick={() => setForced(true)}>Load diff</Button></div>
              </div>
            ) : (
              <table class="diff-table">
                {view === "split" && <colgroup><col style={{ width: "48px" }} /><col style={{ width: "20px" }} /><col /><col style={{ width: "48px" }} /><col style={{ width: "20px" }} /><col /></colgroup>}
                <tbody>
                  {view === "split" ? <SplitRows rows={highlighted.length ? highlighted : rows} path={file.path} comments={comments} /> : <UnifiedRows rows={highlighted.length ? highlighted : rows} path={file.path} comments={comments} />}
                </tbody>
              </table>
            )}
        </div>
      )}
    </div>
  );
}

function useDiffView(): ["unified" | "split", (value: "unified" | "split") => void] {
  const [view, setView] = useState<"unified" | "split">(() => {
    try {
      return localStorage.getItem("diff-view") === "split" ? "split" : "unified";
    } catch {
      return "unified";
    }
  });
  return [view, (value) => {
    setView(value);
    try {
      localStorage.setItem("diff-view", value);
    } catch {}
  }];
}

export function DiffView({ files, truncated, fileHref, comments, toolbar }: {
  files: FilePatch[];
  truncated?: boolean;
  fileHref?: (path: string) => string;
  comments?: DiffComments;
  toolbar?: ComponentChildren;
}) {
  const [view, setView] = useDiffView();
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const heavy = files.length > 40;
  if (!files.length) return <div class="box"><div class="empty"><h3>No changes</h3><p>These commits don't change any files.</p></div></div>;
  return (
    <div>
      <div class="diff-toolbar">
        <span class="text-2">
          Showing <strong>{plural(files.length, "changed file")}</strong> with <span class="good">{plural(additions, "addition")}</span> and <span class="bad">{plural(deletions, "deletion")}</span>
        </span>
        <div class="row-flex">
          {toolbar}
          <Segmented label="Diff view" value={view} onChange={setView} options={[{ value: "unified", label: "Unified", icon: "unified" }, { value: "split", label: "Split", icon: "split" }]} />
        </div>
      </div>
      {truncated && <div class="notice notice-warn mb"><Icon name="alert" />Some files are not shown because this change is very large.</div>}
      <div class={files.length > 1 ? "diff-layout" : undefined}>
        {files.length > 1 && (
          <nav class="diff-tree box" aria-label="Changed files">
            {files.map((file) => {
              const status = STATUS[file.status];
              return (
                <a key={file.path} href={`#${fileId(file.path)}`} title={file.path}>
                  <Icon name={status.icon} class={status.tone} size={14} />
                  <span class="name">{file.path}</span>
                </a>
              );
            })}
          </nav>
        )}
        <div style={{ minWidth: 0 }}>
          {files.map((file, index) => (
            <FileDiff key={file.path + view} file={file} view={view} fileHref={fileHref} comments={comments} defaultOpen={!heavy || index < 25} />
          ))}
        </div>
      </div>
    </div>
  );
}

export function blobLink(base: string, sha: string) {
  return (path: string) => `${base}/blob/${sha}/${encodePath(path)}`;
}

