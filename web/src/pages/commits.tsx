import { useEffect, useMemo, useState } from "preact/hooks";
import { api, qs, useApi } from "../lib/api";
import { day, encodePath, shortSha, title } from "../lib/format";
import { splitRef, useRepo } from "../lib/repo";
import { setQuery, useLocation } from "../lib/router";
import type { Commit, FilePatch } from "../lib/types";
import { Avatar, Badge, Button, CopyButton, ErrorState, Skeleton, Time, toastError } from "../ui/core";
import { blobLink, DiffView } from "../ui/diff";
import { blobHref, Crumbs, RefPicker, treeHref } from "../ui/git";
import { Icon } from "../ui/icons";

type HistoryCommit = Commit & { path?: string; previousPath?: string | null; status?: string };

function CommitRow({ commit, path }: { commit: HistoryCommit; path?: string }) {
  const ctx = useRepo();
  const body = commit.message.slice(commit.subject.length).trim();
  const [expanded, setExpanded] = useState(false);
  return (
    <div class="commit-row">
      <div class="grow">
        <div class="row-flex">
          <a class="subject" href={`${ctx.base}/commit/${commit.sha}`} title={commit.message}>{commit.subject}</a>
          {body && <Button size="sm" variant="ghost" icon="more" aria-label="Show full message" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)} />}
        </div>
        {expanded && <pre class="muted small" style={{ margin: "4px 0", whiteSpace: "pre-wrap", fontFamily: "var(--mono)" }}>{body}</pre>}
        <div class="meta">
          <Avatar name={commit.author.name} size={16} />
          <strong>{commit.author.name}</strong>
          <span>committed <Time value={commit.committer.date} /></span>
          {commit.status === "renamed" && commit.previousPath && <Badge kind="merged">renamed from {commit.previousPath}</Badge>}
          {commit.status === "added" && path && <Badge kind="good">added</Badge>}
        </div>
      </div>
      <div class="row-flex">
        <CopyButton text={commit.sha} label="Copy full SHA" />
        <a class="sha-link" href={`${ctx.base}/commit/${commit.sha}`}>{shortSha(commit.sha)}</a>
        <Button size="sm" variant="ghost" icon="code" aria-label="Browse files at this commit" title="Browse files at this commit" href={commit.path ? blobHref(ctx.base, commit.sha, commit.path) : treeHref(ctx.base, commit.sha, "")} />
      </div>
    </div>
  );
}

function groupByDay(commits: HistoryCommit[]) {
  const groups: Array<{ day: string; commits: HistoryCommit[] }> = [];
  for (const commit of commits) {
    const label = day(commit.committer.date);
    const last = groups[groups.length - 1];
    if (last && last.day === label) last.commits.push(commit);
    else groups.push({ day: label, commits: [commit] });
  }
  return groups;
}

export function Commits({ rest }: { rest: string }) {
  const ctx = useRepo();
  const { query } = useLocation();
  if (ctx.info.empty) return <div class="box"><div class="empty"><h3>No commits yet</h3><p>Push to this repository to see its history.</p></div></div>;
  if (!ctx.branches.data && !ctx.branches.error) return <Skeleton rows={8} />;
  const { ref, path } = splitRef(rest, ctx.branches.data, ctx.branches.data?.defaultBranch ?? ctx.info.repository.default_branch);
  return path ? <FileHistory refName={ref} path={path} /> : <BranchHistory refName={ref} page={Number(query.get("page")) || 1} />;
}

function BranchHistory({ refName, page }: { refName: string; page: number }) {
  const ctx = useRepo();
  const log = useApi<{ commits: Commit[]; hasMore: boolean }>(ctx.api("/commits" + qs({ ref: refName, page, per_page: 35 })));
  useEffect(() => title(`Commits · ${ctx.owner}/${ctx.name}`), []);
  const groups = useMemo(() => groupByDay(log.data?.commits ?? []), [log.data]);
  return (
    <>
      <div class="page-head">
        <div><h1>Commits</h1></div>
      </div>
      <div class="code-bar">
        <RefPicker value={refName} hrefFor={(ref) => `${ctx.base}/commits/${encodePath(ref)}`} />
      </div>
      <ErrorState error={log.error} retry={log.reload} />
      {log.loading && !log.data ? <div class="box"><Skeleton rows={10} /></div> : (
        <>
          {groups.map((group) => (
            <div key={group.day} class="commit-group">
              <div class="commit-group-title"><Icon name="commit" />Commits on {group.day}</div>
              <div class="box">{group.commits.map((commit) => <CommitRow key={commit.sha} commit={commit} />)}</div>
            </div>
          ))}
          <nav class="pager">
            <Button size="sm" icon="arrowLeft" disabled={page <= 1} onClick={() => setQuery({ page: page > 2 ? String(page - 1) : null })}>Newer</Button>
            <Button size="sm" disabled={!log.data?.hasMore} onClick={() => { setQuery({ page: String(page + 1) }); scrollTo(0, 0); }}>Older<Icon name="arrowRight" /></Button>
          </nav>
        </>
      )}
    </>
  );
}

function FileHistory({ refName, path }: { refName: string; path: string }) {
  const ctx = useRepo();
  const first = useApi<{ commits: HistoryCommit[]; next: { cursor: string; cursorPath: string } | null }>(ctx.api("/history" + qs({ ref: refName, path })));
  const [more, setMore] = useState<HistoryCommit[]>([]);
  const [next, setNext] = useState<{ cursor: string; cursorPath: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setMore([]);
    setNext(first.data?.next ?? null);
  }, [first.data]);
  useEffect(() => title(`History for ${path} · ${ctx.owner}/${ctx.name}`), [path]);

  const loadMore = async () => {
    if (!next) return;
    setBusy(true);
    try {
      const page = await api<{ commits: HistoryCommit[]; next: typeof next }>(ctx.api("/history" + qs({ ref: refName, path, cursor: next.cursor, cursorPath: next.cursorPath })));
      setMore((value) => [...value, ...page.commits]);
      setNext(page.next);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const commits = [...(first.data?.commits ?? []), ...more];
  const groups = groupByDay(commits);
  return (
    <>
      <div class="page-head">
        <div><h1>History for <span class="mono" style={{ fontSize: "20px" }}>{path}</span></h1></div>
      </div>
      <div class="code-bar">
        <RefPicker value={refName} hrefFor={(ref) => `${ctx.base}/commits/${encodePath(ref)}/${encodePath(path)}`} />
        <div class="grow"><Crumbs refName={refName} path={path} leaf={false} /></div>
      </div>
      <ErrorState error={first.error} retry={first.reload} />
      {first.loading && !first.data ? <div class="box"><Skeleton rows={8} /></div> : (
        <>
          {!commits.length && <div class="box"><div class="empty"><h3>No history</h3><p>No commits on {refName} change this path.</p></div></div>}
          {groups.map((group) => (
            <div key={group.day} class="commit-group">
              <div class="commit-group-title"><Icon name="commit" />Commits on {group.day}</div>
              <div class="box">{group.commits.map((commit) => <CommitRow key={commit.sha} commit={commit} path={commit.path} />)}</div>
            </div>
          ))}
          {next && <div class="pager"><Button busy={busy} onClick={loadMore}>Load older commits</Button></div>}
        </>
      )}
    </>
  );
}

export function CommitPage({ sha }: { sha: string }) {
  const ctx = useRepo();
  const commit = useApi<{ commit: Commit; files: FilePatch[]; truncated: boolean }>(ctx.api(`/commits/${sha}`));
  const data = commit.data;
  useEffect(() => title(data ? `${data.commit.subject} · ${ctx.owner}/${ctx.name}@${shortSha(sha)}` : "Commit"), [data]);
  if (commit.error) return <ErrorState error={commit.error} retry={commit.reload} />;
  if (!data) return <div class="box"><Skeleton rows={10} /></div>;
  const c = data.commit;
  const body = c.message.slice(c.subject.length).trim();
  const coAuthored = c.committer.name !== c.author.name;
  return (
    <div class="stack">
      <div class="box">
        <div class="commit-header">
          <div class="spread" style={{ alignItems: "flex-start" }}>
            <h1>{c.subject}</h1>
            <Button size="sm" href={treeHref(ctx.base, c.sha, "")} icon="code">Browse files</Button>
          </div>
          {body && <pre>{body}</pre>}
        </div>
        <div class="commit-header-meta">
          <div class="row-flex wrap">
            <Avatar name={c.author.name} size={20} />
            <strong>{c.author.name}</strong>
            <span>authored <Time value={c.author.date} /></span>
            {coAuthored && <span>· committed by <strong>{c.committer.name}</strong></span>}
          </div>
          <div class="row-flex wrap">
            {c.parents.length > 0 && (
              <span>
                {c.parents.length === 1 ? "1 parent" : `${c.parents.length} parents`}{" "}
                {c.parents.map((parent, index) => <>{index > 0 && " + "}<a class="sha" href={`${ctx.base}/commit/${parent}`}>{shortSha(parent)}</a></>)}
              </span>
            )}
            <span>commit <span class="sha" style={{ color: "var(--text)" }}>{c.sha}</span></span>
            <CopyButton text={c.sha} label="Copy SHA" />
          </div>
        </div>
      </div>
      <DiffView files={data.files} truncated={data.truncated} fileHref={blobLink(ctx.base, c.sha)} />
    </div>
  );
}
