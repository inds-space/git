// Code tab: directory listings, file views, blame, README and the empty-repository guide.

import { useEffect, useMemo, useState } from "preact/hooks";
import { api, qs, useApi } from "../lib/api";
import { basename, bytes, count, dirname, encodePath, extension, plural, shortSha, timeAgo, title } from "../lib/format";
import { escapeHtml } from "../lib/highlight";
import { splitRef, useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import { useMe } from "../lib/session";
import type { Blob, Commit, Release, Tree } from "../lib/types";
import { CodeView, splitText, useHighlighted } from "../ui/code-view";
import { Avatar, Badge, Button, CopyButton, Empty, ErrorState, Markdown, MenuItem, Notice, Popover, Segmented, Skeleton, Time, toast, useConfirm } from "../ui/core";
import { blobHref, CloneMenu, CommitStrip, Crumbs, RefPicker, treeHref } from "../ui/git";
import { Icon } from "../ui/icons";

export function CodePage({ kind, rest }: { kind: "tree" | "blob" | "blame"; rest: string }) {
  const ctx = useRepo();
  const repo = ctx.info.repository;
  if (ctx.info.empty) return <EmptyRepo />;
  const branches = ctx.branches;
  if (!branches.data && (branches.loading || !branches.error)) return <Skeleton rows={8} />;
  const fallback = branches.data?.defaultBranch ?? repo.default_branch;
  const { ref, path } = splitRef(rest, branches.data, fallback);
  if (kind === "tree") return <TreeView refName={ref} path={path} />;
  if (kind === "blame") return <BlameView refName={ref} path={path} />;
  return <BlobView refName={ref} path={path} />;
}

function AddFileMenu({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  if (!ctx.can("write")) return null;
  const isBranch = !!ctx.branches.data?.branches.some((branch) => branch.name === refName);
  if (!isBranch) return null;
  const suffix = `${encodePath(refName)}${path ? "/" + encodePath(path) : ""}`;
  return (
    <Popover
      align="right"
      trigger={({ toggle, open }) => <Button onClick={toggle} aria-expanded={open} icon="plus">Add file<Icon name="chevronDown" size={12} /></Button>}
    >
      {(close) => (
        <div onClick={close}>
          <MenuItem icon="filePlus" href={`${ctx.base}/new/${suffix}`}>Create new file</MenuItem>
          <MenuItem icon="upload" href={`${ctx.base}/upload/${suffix}`}>Upload files</MenuItem>
        </div>
      )}
    </Popover>
  );
}

function TreeView({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  const repo = ctx.info.repository;
  const tree = useApi<Tree>(ctx.api("/tree" + qs({ ref: refName, path })));
  const atRoot = !path;
  const branchCount = ctx.branches.data?.branches.length ?? 0;
  const tagCount = ctx.branches.data?.tags.length ?? 0;

  useEffect(() => title(path ? `${ctx.name}/${path} at ${refName}` : `${ctx.owner}/${ctx.name}${repo.description ? ": " + repo.description : ""}`), [path, refName]);

  // A file path under /tree/ opens the file view instead.
  useEffect(() => {
    if (tree.error?.status === 409 && tree.error.body.type) navigate(blobHref(ctx.base, refName, path), { replace: true });
  }, [tree.error]);

  const listing = (
    <>
      <div class="code-bar">
        <RefPicker value={refName} hrefFor={(ref) => treeHref(ctx.base, ref, path)} />
        {atRoot ? (
          <div class="row-flex grow hide-sm" style={{ gap: "16px", fontSize: "13px" }}>
            <a class="link-muted row-flex" style={{ gap: "4px" }} href={`${ctx.base}/branches`}><Icon name="branch" /><strong>{count(branchCount)}</strong> {branchCount === 1 ? "branch" : "branches"}</a>
            <a class="link-muted row-flex" style={{ gap: "4px" }} href={`${ctx.base}/tags`}><Icon name="tag" /><strong>{count(tagCount)}</strong> {tagCount === 1 ? "tag" : "tags"}</a>
          </div>
        ) : (
          <div class="grow"><Crumbs refName={refName} path={path} /></div>
        )}
        <AddFileMenu refName={refName} path={path} />
        {atRoot && <CloneMenu refName={refName} />}
      </div>
      <ErrorState error={tree.error?.status === 409 ? null : tree.error} retry={tree.reload} />
      {tree.loading && !tree.data ? <div class="box"><Skeleton rows={8} /></div> : tree.data && (
        <>
          <div class="box">
            <CommitStrip commit={tree.data.commit} historyHref={`${ctx.base}/commits/${encodePath(refName)}${path ? "/" + encodePath(path) : ""}`} />
            <table class="files">
              <tbody>
                {path && (
                  <tr class="file-up">
                    <td class="file-name" colSpan={2}><a href={treeHref(ctx.base, refName, dirname(path))} aria-label="Parent directory"><Icon name="folder" class="icon-dir" /><span>..</span></a></td>
                  </tr>
                )}
                {tree.data.entries.map((entry) => {
                  const isDir = entry.type === "tree";
                  const isSubmodule = entry.type === "gitlink";
                  const href = isDir ? treeHref(ctx.base, refName, entry.path) : blobHref(ctx.base, refName, entry.path);
                  return (
                    <tr key={entry.path}>
                      <td class="file-name">
                        <a href={href} title={entry.name}>
                          <Icon name={isDir ? "folder" : isSubmodule ? "link" : "file"} class={isDir ? "icon-dir" : "icon-file"} />
                          <span>{entry.name}</span>
                          {entry.mode === "120000" && <Badge kind="muted">symlink</Badge>}
                          {isSubmodule && <span class="sha muted">@ {shortSha(entry.sha)}</span>}
                        </a>
                      </td>
                    </tr>
                  );
                })}
                {!tree.data.entries.length && <tr><td class="muted">This directory is empty.</td></tr>}
              </tbody>
            </table>
          </div>
          {tree.data.readme && <Readme refName={refName} path={tree.data.readme} />}
        </>
      )}
    </>
  );

  if (!atRoot) return listing;
  return (
    <div class="columns">
      <div>{listing}</div>
      <RepoSidebar />
    </div>
  );
}

function Readme({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  const blob = useApi<Blob>(ctx.api("/blob" + qs({ ref: refName, path })));
  const isMarkdown = /\.(md|markdown)$/i.test(path);
  return (
    <div class="box readme" id="readme">
      <div class="readme-head">
        <div class="grow"><Icon name="wiki" />{basename(path)}</div>
        {ctx.can("write") && ctx.branches.data?.branches.some((branch) => branch.name === refName) && (
          <Button size="sm" variant="ghost" icon="pencil" aria-label="Edit README" href={`${ctx.base}/edit/${encodePath(refName)}/${encodePath(path)}`} />
        )}
      </div>
      <div class="readme-body">
        {blob.loading && !blob.data ? <Skeleton rows={5} /> : blob.data?.content != null ? (
          isMarkdown ? <Markdown source={blob.data.content} ctx={{ owner: ctx.owner, repo: ctx.name, ref: refName, dir: dirname(path) }} /> : <pre class="markdown" style={{ whiteSpace: "pre-wrap" }}>{blob.data.content}</pre>
        ) : <ErrorState error={blob.error} />}
      </div>
    </div>
  );
}

function RepoSidebar() {
  const ctx = useRepo();
  const repo = ctx.info.repository;
  const latest = useApi<{ release: Release }>(ctx.api("/releases/latest"));
  const agents = useApi<{ agents: Array<{ name: string }> }>(ctx.api("/agents"));
  const agentCount = agents.data?.agents.length ?? 0;
  return (
    <aside>
      <section class="sidebar-section">
        <h3>About</h3>
        {repo.description ? <p>{repo.description}</p> : <p class="muted">No description{ctx.can("admin") && <> — <a href={`${ctx.base}/settings`}>add one</a></>}.</p>}
        <ul class="facts">
          <li><Icon name="wiki" /><a href="#readme">Readme</a></li>
          <li><Icon name="star" /><a href={`${ctx.base}/stargazers`}><strong>{count(repo.star_count)}</strong> {repo.star_count === 1 ? "star" : "stars"}</a></li>
          <li><Icon name="fork" /><a href={`${ctx.base}/forks`}><strong>{count(repo.fork_count)}</strong> {repo.fork_count === 1 ? "fork" : "forks"}</a></li>
          <li><Icon name="clock" /><span>Updated <Time value={repo.pushed_at ?? repo.updated_at} /></span></li>
        </ul>
      </section>
      <section class="sidebar-section">
        <h3><a class="link-plain" href={`${ctx.base}/releases`}>Releases</a></h3>
        {latest.data ? (
          <a class="row-flex link-plain" href={`${ctx.base}/releases/tag/${encodePath(latest.data.release.tag)}`}>
            <Icon name="tag" class="good" />
            <span class="grow">
              <strong class="truncate" style={{ display: "block" }}>{latest.data.release.name}</strong>
              <span class="muted small"><Time value={latest.data.release.published_at ?? latest.data.release.created_at} /></span>
            </span>
            <Badge kind="good">Latest</Badge>
          </a>
        ) : <p class="muted small">No releases yet.{ctx.can("write") && <> <a href={`${ctx.base}/releases/new`}>Create one</a></>}</p>}
      </section>
      <section class="sidebar-section">
        <h3><a class="link-plain" href={`${ctx.base}/agents`}>Agents</a></h3>
        {agentCount ? (
          <div class="row-flex wrap">
            {agents.data!.agents.map((agent) => <a key={agent.name} class="agent-pill" href={`${ctx.base}/agents`}><Icon name="bot" size={12} />{agent.name}</a>)}
          </div>
        ) : (
          <p class="muted small">No agents yet. {ctx.can("admin") ? <a href={`${ctx.base}/settings/agents`}>Register one</a> : <a href="/docs/agents">How agents work</a>}</p>
        )}
      </section>
    </aside>
  );
}

const IMAGE = /^(png|jpe?g|gif|webp|avif|bmp|ico)$/;

function BlobView({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  const blob = useApi<Blob>(ctx.api("/blob" + qs({ ref: refName, path })));
  const history = useApi<{ commits: Commit[] }>(ctx.api("/history" + qs({ ref: refName, path })));
  const isMarkdown = /\.(md|markdown|mdx)$/i.test(path);
  const [mode, setMode] = useState<"preview" | "code">(isMarkdown ? "preview" : "code");
  const [wrap, setWrap] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const isBranch = !!ctx.branches.data?.branches.some((branch) => branch.name === refName);
  const canEdit = ctx.can("write") && isBranch;
  const raw = `${ctx.api("/raw")}?ref=${encodeURIComponent(refName)}&path=${encodeURIComponent(path)}`;

  useEffect(() => title(`${ctx.name}/${path} at ${refName}`), [path, refName]);
  useEffect(() => setMode(isMarkdown ? "preview" : "code"), [path]);
  useEffect(() => {
    if (blob.error?.status === 409) navigate(treeHref(ctx.base, refName, path), { replace: true });
  }, [blob.error]);

  const remove = async () => {
    const data = blob.data;
    if (!data) return;
    const ok = await confirm({ title: `Delete ${basename(path)}?`, body: <p>This commits the deletion to <strong>{refName}</strong>.</p>, action: "Delete file" });
    if (!ok) return;
    try {
      await api(ctx.api("/contents"), { method: "DELETE", body: { path, sha: data.sha, branch: refName, message: `Delete ${path}` } });
      toast("File deleted");
      navigate(treeHref(ctx.base, refName, dirname(path)));
    } catch (error) {
      toast(error instanceof Error ? error.message : "Delete failed", "error");
    }
  };

  const data = blob.data;
  const lines = data?.content != null ? splitText(data.content).length : 0;
  const ext = extension(path);
  const last = history.data?.commits[0];

  return (
    <>
      {confirmDialog}
      <div class="code-bar">
        <RefPicker value={refName} hrefFor={(ref) => blobHref(ctx.base, ref, path)} />
        <div class="grow"><Crumbs refName={refName} path={path} /></div>
      </div>
      <ErrorState error={blob.error?.status === 409 ? null : blob.error} retry={blob.reload} />
      {blob.loading && !data ? <div class="box"><Skeleton rows={12} /></div> : data && (
        <div class="stack">
          {last && <div class="box"><CommitStrip commit={last} historyHref={`${ctx.base}/commits/${encodePath(refName)}/${encodePath(path)}`} /></div>}
          <div class="box blob">
            <div class="blob-head">
              <div class="row-flex">
                {isMarkdown && data.content != null && (
                  <Segmented label="View" value={mode} onChange={setMode} options={[{ value: "preview", label: "Preview" }, { value: "code", label: "Code" }]} />
                )}
                {data.content != null && <span>{plural(lines, "line")}</span>}
                <span>{bytes(data.lfs?.size ?? data.size)}</span>
                {data.lfs && <Badge kind="accent" title={`Git LFS object ${data.lfs.oid}`}>Stored with Git LFS</Badge>}
                {data.mode === "100755" && <Badge kind="muted">executable</Badge>}
              </div>
              <div class="blob-actions">
                <div class="btn-group">
                  <Button size="sm" href={raw} native>Raw</Button>
                  <Button size="sm" href={`${ctx.base}/blame/${encodePath(refName)}/${encodePath(path)}`}>Blame</Button>
                  <Button size="sm" href={`${ctx.base}/commits/${encodePath(refName)}/${encodePath(path)}`}>History</Button>
                </div>
                {data.content != null && <CopyButton text={data.content} label="Copy file contents" />}
                <Button size="sm" variant="ghost" icon="download" aria-label="Download" title="Download" href={raw} native download={basename(path)} />
                {data.content != null && mode === "code" && <Button size="sm" variant="ghost" icon="wrap" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap} onClick={() => setWrap((value) => !value)} />}
                {canEdit && data.content != null && !data.lfs && !data.truncated && (
                  <Button size="sm" variant="ghost" icon="pencil" aria-label="Edit file" title="Edit this file" href={`${ctx.base}/edit/${encodePath(refName)}/${encodePath(path)}`} />
                )}
                {canEdit && <Button size="sm" variant="ghost" icon="trash" aria-label="Delete file" title="Delete this file" onClick={remove} />}
              </div>
            </div>
            {data.type === "gitlink" ? (
              <div class="blob-message">Submodule at commit <span class="sha">{data.sha}</span></div>
            ) : data.lfs ? (
              data.lfs.stored && IMAGE.test(ext) ? <div class="blob-media"><img src={raw} alt={basename(path)} /></div> : (
                <div class="blob-message">
                  <p>This file is stored with Git LFS ({bytes(data.lfs.size)}).</p>
                  {data.lfs.stored ? <Button class="mt" href={raw} native download={basename(path)} icon="download">Download</Button> : <p class="small mt">The object hasn't been uploaded yet.</p>}
                </div>
              )
            ) : data.binary ? (
              IMAGE.test(ext) ? <div class="blob-media"><img src={raw} alt={basename(path)} /></div> : (
                <div class="blob-message">
                  <p>Binary file not shown.</p>
                  <Button class="mt" href={raw} native download={basename(path)} icon="download">Download ({bytes(data.size)})</Button>
                </div>
              )
            ) : isMarkdown && mode === "preview" ? (
              <div class="readme-body"><Markdown source={data.content ?? ""} ctx={{ owner: ctx.owner, repo: ctx.name, ref: refName, dir: dirname(path) }} /></div>
            ) : (
              <>
                {data.truncated && <Notice kind="warn" class="mb">This file is larger than 1 MiB; only the beginning is shown. <a href={raw} data-native>View raw</a></Notice>}
                <CodeView text={data.content ?? ""} path={path} wrap={wrap} />
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

interface BlameData {
  lines: number;
  complete: boolean;
  ranges: Array<{ start: number; count: number; commit: string; path: string }>;
  commits: Record<string, Commit>;
}

function BlameView({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  const blame = useApi<BlameData>(ctx.api("/blame" + qs({ ref: refName, path })));
  const file = useApi<Blob>(ctx.api("/blob" + qs({ ref: refName, path })));
  const text = file.data?.content ?? "";
  const lines = useMemo(() => splitText(text), [text]);
  const html = useHighlighted(text, path);
  useEffect(() => title(`Blame ${ctx.name}/${path} at ${refName}`), [path, refName]);

  // Older changes get cooler colors, like GitHub's age bar.
  const ages = useMemo(() => {
    const times = Object.values(blame.data?.commits ?? {}).map((commit) => new Date(commit.author.date).getTime());
    const min = Math.min(...times);
    const max = Math.max(...times);
    return (sha: string) => {
      const time = new Date(blame.data?.commits[sha]?.author.date ?? 0).getTime();
      const ratio = max > min ? (time - min) / (max - min) : 1;
      return `hsl(${28 - ratio * 10} ${50 + ratio * 45}% ${28 + ratio * 32}%)`;
    };
  }, [blame.data]);

  return (
    <>
      <div class="code-bar">
        <RefPicker value={refName} hrefFor={(ref) => `${ctx.base}/blame/${encodePath(ref)}/${encodePath(path)}`} />
        <div class="grow"><Crumbs refName={refName} path={path} /></div>
        <Button size="sm" href={blobHref(ctx.base, refName, path)}>View file</Button>
      </div>
      <ErrorState error={blame.error} retry={blame.reload} />
      {!blame.data || !file.data ? (!blame.error && <div class="box"><Skeleton rows={12} /></div>) : (
        <div class="box blob">
          <div class="blob-head">
            <span>{plural(blame.data.lines, "line")} · {plural(Object.keys(blame.data.commits).length, "commit")}</span>
            {!blame.data.complete && <Badge kind="warn">History is deep; older lines are attributed to the oldest commit read</Badge>}
          </div>
          <div class="blame" style={{ overflowX: "auto" }}>
            <table>
              <tbody>
                {blame.data.ranges.flatMap((range) => {
                  const commit = blame.data!.commits[range.commit];
                  return Array.from({ length: range.count }, (_, offset) => {
                    const n = range.start + offset;
                    const first = offset === 0;
                    return (
                      <tr key={n} id={`L${n}`} class={first ? "blame-start" : undefined}>
                        <td class="blame-age" style={{ background: ages(range.commit) }} />
                        <td class="blame-info">
                          {first && commit && (
                            <div class="blame-commit">
                              <Avatar name={commit.author.name} size={16} />
                              <a class="grow" href={`${ctx.base}/commit/${commit.sha}`} title={`${commit.subject}\n${commit.author.name}, ${timeAgo(commit.author.date)}`}>{commit.subject}</a>
                              <span class="blame-date">{timeAgo(commit.author.date)}</span>
                            </div>
                          )}
                        </td>
                        <td class="ln">{n}</td>
                        {html ? <td class="lc" dangerouslySetInnerHTML={{ __html: html[n - 1] ?? escapeHtml(lines[n - 1] ?? "") }} /> : <td class="lc">{lines[n - 1]}</td>}
                      </tr>
                    );
                  });
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}

function EmptyRepo() {
  const ctx = useRepo();
  const me = useMe();
  const url = ctx.info.cloneUrl;
  const branch = ctx.info.repository.default_branch;
  const canPush = ctx.can("write");
  const quick = `git clone ${url}`;
  const fresh = `echo "# ${ctx.name}" >> README.md\ngit init -b ${branch}\ngit add README.md\ngit commit -m "First commit"\ngit remote add origin ${url}\ngit push -u origin ${branch}`;
  const existing = `git remote add origin ${url}\ngit push -u origin ${branch}`;
  return (
    <div class="container-narrow" style={{ margin: "0 auto" }}>
      <div class="box">
        <div class="box-head"><h2>Quick setup</h2></div>
        <div class="box-body stack">
          {!canPush ? (
            <Empty icon="repo" title="This repository is empty">
              <p>Nothing has been pushed yet.</p>
            </Empty>
          ) : (
            <>
              <div class="input-group">
                <span class="input-prefix">HTTPS</span>
                <input class="input input-mono" readOnly value={url} onFocus={(event) => event.currentTarget.select()} aria-label="Clone URL" />
                <CopyButton text={url} label="Copy clone URL" size="md" />
              </div>
              <p class="muted small">
                Git asks for a username and password: use {me?.username ? <code>{me.username}</code> : "your username"} and a <a href="/settings/tokens">Git token</a>.
                {" "}Or add files in the browser: <a href={`${ctx.base}/new/${encodePath(branch)}`}>create a file</a> or <a href={`${ctx.base}/upload/${encodePath(branch)}`}>upload files</a>.
              </p>
              <div class="steps">
                <div class="step">
                  <h3>Start a new repository on the command line</h3>
                  <pre class="code-block">{fresh}<CopyButton text={fresh} /></pre>
                </div>
                <div class="step">
                  <h3>…or push an existing repository</h3>
                  <pre class="code-block">{existing}<CopyButton text={existing} /></pre>
                </div>
                <div class="step">
                  <h3>…or let an agent start it</h3>
                  <p class="text-2">Open an issue describing what to build and assign it to an agent. <a href={`${ctx.base}/agents`}>Set up agents</a></p>
                </div>
              </div>
              <p class="muted small">Already cloned? <code>{quick}</code> works once the first commit is pushed.</p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

