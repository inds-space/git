// Pull requests: list, conversation, commits, files changed with inline review.

import { Fragment } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api, qs, useApi } from "../lib/api";
import { encodePath, plural, shortSha, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { setQuery, useLocation } from "../lib/router";
import { useMe } from "../lib/session";
import type { Commit, FilePatch, Mergeability, Pull, Review, ReviewComment, ThreadList, Viewer, Workspace } from "../lib/types";
import { Avatar, Badge, Button, CopyButton, cx, Empty, ErrorState, Markdown, MarkdownEditor, MenuItem, Pager, Popover, Skeleton, StatePill, Tabs, Time, toast, toastError } from "../ui/core";
import { DiffView, type DiffComments, type Side } from "../ui/diff";
import { Icon } from "../ui/icons";
import { AuthorLink, CommentCard, Composer, TimelineEvent } from "../ui/thread";
import { useAgents } from "./threads";

function pullIcon(pull: Pick<Pull, "state" | "draft">) {
  if (pull.state === "merged") return { name: "merge" as const, cls: "state-icon-merged" };
  if (pull.state === "closed") return { name: "pullClosed" as const, cls: "state-icon-closed" };
  if (pull.draft) return { name: "pullDraft" as const, cls: "state-icon-draft" };
  return { name: "pull" as const, cls: "state-icon-open" };
}

export function PullList() {
  const ctx = useRepo();
  const { query } = useLocation();
  const state = query.get("state") ?? "open";
  const q = query.get("q") ?? "";
  const page = Number(query.get("page")) || 1;
  const [draft, setDraft] = useState(q);
  const list = useApi<ThreadList<Pull>>(ctx.api("/pulls" + qs({ state, q, page })));
  useEffect(() => title(`Pull requests · ${ctx.owner}/${ctx.name}`), []);
  const counts = list.data?.counts ?? {};
  const href = (params: Record<string, string | null>) => `${ctx.base}/pulls` + qs({ state, q, ...params });

  return (
    <>
      <div class="toolbar">
        <form class="search-input" onSubmit={(event) => { event.preventDefault(); setQuery({ q: draft, page: null }); }}>
          <Icon name="search" />
          <input class="input" type="search" value={draft} placeholder="Search pull requests by title" onInput={(event) => setDraft(event.currentTarget.value)} aria-label="Search pull requests" />
        </form>
        <Button variant="primary" href={`${ctx.base}/compare`}>New pull request</Button>
      </div>
      <div class="box">
        <div class="box-head">
          <div class="state-filter">
            <a href={href({ state: "open", page: null })} aria-current={state === "open"}><Icon name="pull" />{counts.open ?? 0} Open</a>
            <a href={href({ state: "merged", page: null })} aria-current={state === "merged"}><Icon name="merge" />{counts.merged ?? 0} Merged</a>
            <a href={href({ state: "closed", page: null })} aria-current={state === "closed"}><Icon name="check" />{counts.closed ?? 0} Closed</a>
          </div>
        </div>
        <ErrorState error={list.error} retry={list.reload} />
        {list.loading && !list.data ? <Skeleton rows={6} /> : list.data?.items.length ? (
          <ul class="list">
            {list.data.items.map((pull) => {
              const icon = pullIcon(pull);
              return (
                <li key={pull.id}>
                  <div class="list-item">
                    <Icon name={icon.name} class={`list-icon ${icon.cls}`} />
                    <div class="list-main">
                      <div class="row-flex wrap">
                        <a class="list-title" href={`${ctx.base}/pull/${pull.number}`}>{pull.title}</a>
                        {pull.draft && pull.state === "open" && <Badge kind="muted">Draft</Badge>}
                        {pull.agent && <span class="agent-pill"><Icon name="bot" size={12} />{pull.agent}</span>}
                      </div>
                      <div class="list-meta">
                        <span>#{pull.number} {pull.state === "merged" ? <>merged <Time value={pull.merged_at} /></> : pull.state === "closed" ? <>closed <Time value={pull.closed_at} /></> : <>opened <Time value={pull.created_at} /></>} by {pull.author_name}</span>
                        <span class="branch-pill">{pull.head_repo_id ? "fork:" : ""}{pull.head_branch}</span>
                        <Icon name="arrowRight" />
                        <span class="branch-pill">{pull.base_branch}</span>
                      </div>
                    </div>
                    <div class="list-side">
                      {!!pull.comment_count && <a href={`${ctx.base}/pull/${pull.number}`}><Icon name="comment" />{pull.comment_count}</a>}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : list.data && (
          <Empty icon="pull" title={`No ${state} pull requests`}>
            {state === "open" && <p>Pull requests propose changes from a branch, a fork or an agent's workspace.</p>}
          </Empty>
        )}
      </div>
      {list.data && <Pager page={page} hasMore={list.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />}
    </>
  );
}

interface PullData {
  item: Pull;
  comments: ReviewComment[];
  reviews: Review[];
  viewer: Viewer;
}

export function PullPage({ number, tab }: { number: string; tab: "conversation" | "commits" | "files" }) {
  const ctx = useRepo();
  const pull = useApi<PullData>(ctx.api(`/pulls/${number}`));
  const commits = useApi<{ commits: Commit[]; truncated: boolean }>(ctx.api(`/pulls/${number}/commits`));
  const files = useApi<{ files: FilePatch[]; truncated: boolean; head: string }>(tab === "files" ? ctx.api(`/pulls/${number}/files`) : null);
  const agents = useAgents();
  const agentNames = useMemo(() => new Set(agents.data?.agents.map((agent) => agent.name)), [agents.data]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const data = pull.data;

  useEffect(() => {
    if (data) title(`${data.item.title} · Pull request #${data.item.number} · ${ctx.owner}/${ctx.name}`);
  }, [data?.item.title]);

  if (pull.error) return <ErrorState error={pull.error} retry={pull.reload} />;
  if (!data) return <Skeleton rows={10} />;
  const item = data.item;
  const base = `${ctx.base}/pull/${item.number}`;
  const commitCount = commits.data?.commits.length;
  const generalComments = data.comments.filter((comment) => !comment.path).length;
  const headRepo = item.head_repository ?? `${ctx.owner}/${ctx.name}`;

  const update = async (body: Record<string, unknown>) => {
    await api(ctx.api(`/pulls/${item.number}`), { method: "PATCH", body });
    pull.reload();
  };

  return (
    <>
      <div class="thread-head" style={{ marginBottom: 0, borderBottom: 0, paddingBottom: 0 }}>
        <div class="spread" style={{ alignItems: "flex-start" }}>
          {editingTitle ? (
            <form class="row-flex grow" onSubmit={async (event) => { event.preventDefault(); try { await update({ title: titleDraft.trim() }); setEditingTitle(false); } catch (error) { toastError(error); } }}>
              <input class="input grow" style={{ fontSize: "18px" }} value={titleDraft} onInput={(event) => setTitleDraft(event.currentTarget.value)} autoFocus aria-label="Title" />
              <Button type="submit" variant="primary">Save</Button>
              <Button onClick={() => setEditingTitle(false)}>Cancel</Button>
            </form>
          ) : (
            <h1 class="thread-title">{item.title} <span class="number">#{item.number}</span></h1>
          )}
          {!editingTitle && (
            <div class="row-flex">
              {data.viewer.canEdit && item.state !== "merged" && <Button size="sm" onClick={() => { setTitleDraft(item.title); setEditingTitle(true); }}>Edit</Button>}
              {item.state === "open" && <Button size="sm" icon="code" href={`/${headRepo}/tree/${encodePath(item.head_branch)}`}>Browse</Button>}
            </div>
          )}
        </div>
        <div class="thread-head-meta">
          <StatePill state={item.state} draft={item.draft} kind="pull" />
          <span>
            <AuthorLink name={item.author_name} agent={!!item.agent} />{" "}
            {item.state === "merged" ? "merged" : "wants to merge"} {commitCount !== undefined ? plural(commitCount, "commit") : "commits"} into{" "}
            <a class="branch-pill" href={`${ctx.base}/tree/${encodePath(item.base_branch)}`}>{item.base_branch}</a> from{" "}
            <a class="branch-pill" href={`/${headRepo}/tree/${encodePath(item.head_branch)}`}>{item.cross_repository ? `${headRepo}:` : ""}{item.head_branch}</a>
            <CopyButton text={item.head_branch} label="Copy branch name" />
          </span>
        </div>
      </div>
      <div class="subtabs" style={{ marginTop: "12px" }}>
        <Tabs items={[
          { href: base, label: "Conversation", icon: "comment", count: generalComments + data.reviews.length, active: tab === "conversation" },
          { href: `${base}/commits`, label: "Commits", icon: "commit", count: commitCount, active: tab === "commits" },
          { href: `${base}/files`, label: "Files changed", icon: "fileDiff", count: files.data?.files.length, active: tab === "files" },
        ]} />
      </div>
      {tab === "conversation" && <Conversation data={data} agentNames={agentNames} reload={pull.reload} update={update} />}
      {tab === "commits" && <PullCommits data={commits.data} error={commits.error} />}
      {tab === "files" && (
        files.error ? <ErrorState error={files.error} retry={files.reload} />
          : !files.data ? <div class="box"><Skeleton rows={10} /></div>
          : <FilesChanged pull={data} files={files.data.files} truncated={files.data.truncated} headSha={files.data.head} reload={pull.reload} />
      )}
    </>
  );
}

function PullCommits({ data, error }: { data?: { commits: Commit[]; truncated: boolean }; error: Error | null }) {
  const ctx = useRepo();
  if (error) return <ErrorState error={error} />;
  if (!data) return <div class="box"><Skeleton rows={6} /></div>;
  return (
    <div class="box">
      {data.commits.slice().reverse().map((commit) => (
        <div key={commit.sha} class="commit-row">
          <Avatar name={commit.author.name} size={20} />
          <div class="grow">
            <a class="subject" href={`${ctx.base}/commit/${commit.sha}`}>{commit.subject}</a>
            <div class="meta"><strong>{commit.author.name}</strong> committed <Time value={commit.committer.date} /></div>
          </div>
          <a class="sha-link" href={`${ctx.base}/commit/${commit.sha}`}>{shortSha(commit.sha)}</a>
        </div>
      ))}
      {data.truncated && <div class="box-foot muted small">Older commits are not shown.</div>}
    </div>
  );
}

type TimelineItem =
  | { type: "comment"; at: string; comment: ReviewComment }
  | { type: "review"; at: string; review: Review; comments: ReviewComment[] }
  | { type: "line"; at: string; comment: ReviewComment; replies: ReviewComment[] };

function Conversation({ data, agentNames, reload, update }: { data: PullData; agentNames: Set<string>; reload: () => void; update: (body: Record<string, unknown>) => Promise<void> }) {
  const ctx = useRepo();
  const { item, viewer } = data;
  const mdCtx = { owner: ctx.owner, repo: ctx.name };
  const apiBase = ctx.api(`/pulls/${item.number}`);

  const timeline = useMemo<TimelineItem[]>(() => {
    const entries: TimelineItem[] = [];
    const byReview = new Map<number, ReviewComment[]>();
    const replies = new Map<number, ReviewComment[]>();
    for (const comment of data.comments) {
      if (comment.in_reply_to) replies.set(comment.in_reply_to, [...(replies.get(comment.in_reply_to) ?? []), comment]);
      else if (comment.review_id) byReview.set(comment.review_id, [...(byReview.get(comment.review_id) ?? []), comment]);
    }
    for (const comment of data.comments) {
      if (comment.in_reply_to || comment.review_id) continue;
      if (comment.path) entries.push({ type: "line", at: comment.created_at, comment, replies: replies.get(comment.id) ?? [] });
      else entries.push({ type: "comment", at: comment.created_at, comment });
    }
    for (const review of data.reviews) {
      const comments = byReview.get(review.id) ?? [];
      if (review.state === "commented" && !review.body && !comments.length) continue;
      entries.push({ type: "review", at: review.created_at, review, comments });
    }
    return entries.sort((a, b) => a.at.localeCompare(b.at));
  }, [data]);

  return (
    <div class="columns">
      <div class="timeline">
        {item.agent && <AgentCard pull={item} />}
        <CommentCard
          comment={{ ...item, updated_at: item.created_at }}
          action="opened this pull request"
          isAuthor
          isAgent={!!item.agent && item.author_name === item.agent}
          canEdit={viewer.canEdit && item.state !== "merged"}
          mdCtx={mdCtx}
          anchor="description"
          onSave={(body) => update({ body })}
        />
        {timeline.map((entry) => {
          if (entry.type === "comment") {
            const comment = entry.comment;
            return (
              <CommentCard
                key={`c${comment.id}`}
                comment={comment}
                anchor={`comment-${comment.id}`}
                isAuthor={comment.author_id === item.author_id}
                isAgent={agentNames.has(comment.author_name)}
                canEdit={viewer.id === comment.author_id}
                canDelete={viewer.id === comment.author_id || viewer.canModerate}
                mdCtx={mdCtx}
                onSave={async (body) => { await api(`${apiBase}/comments/${comment.id}`, { method: "PATCH", body: { body } }); reload(); }}
                onDelete={async () => { await api(`${apiBase}/comments/${comment.id}`, { method: "DELETE" }); reload(); }}
              />
            );
          }
          if (entry.type === "review") {
            const review = entry.review;
            const verb = review.state === "approved" ? "approved these changes" : review.state === "changes_requested" ? "requested changes" : "reviewed";
            return (
              <Fragment key={`r${review.id}`}>
                <TimelineEvent icon={review.state === "approved" ? "check" : review.state === "changes_requested" ? "alert" : "eye"} tone={review.state === "approved" ? "good" : review.state === "changes_requested" ? "bad" : undefined}>
                  <AuthorLink name={review.author_name} agent={agentNames.has(review.author_name)} /> {verb} <Time value={review.created_at} />
                </TimelineEvent>
                {(review.body || entry.comments.length > 0) && (
                  <CommentCard comment={{ author_name: review.author_name, body: review.body, created_at: review.created_at, updated_at: review.created_at }} action={<span class={cx("review-state", review.state)}>{verb}</span>} isAgent={agentNames.has(review.author_name)} mdCtx={mdCtx} anchor={`review-${review.id}`}>
                    {entry.comments.map((comment) => <LineComment key={comment.id} comment={comment} headSha={item.head_sha} />)}
                  </CommentCard>
                )}
              </Fragment>
            );
          }
          return (
            <CommentCard key={`l${entry.comment.id}`} comment={entry.comment} action={<>commented on <a href={`${ctx.base}/pull/${item.number}/files`} class="mono">{entry.comment.path}:{entry.comment.line}</a></>} isAgent={agentNames.has(entry.comment.author_name)} mdCtx={mdCtx}>
              {entry.replies.map((reply) => (
                <div key={reply.id} class="inline-comment" style={{ marginTop: "12px" }}>
                  <div class="inline-comment-head"><Avatar name={reply.author_name} size={18} /><strong>{reply.author_name}</strong><Time value={reply.created_at} /></div>
                  <Markdown source={reply.body} ctx={mdCtx} breaks class="markdown-sm" />
                </div>
              ))}
            </CommentCard>
          );
        })}
        {item.state === "merged" && (
          <TimelineEvent icon="merge" tone="merged">
            <strong>{item.merged_by ?? "Someone"}</strong> merged commit <a class="sha" href={`${ctx.base}/commit/${item.merged_sha}`}>{shortSha(item.merged_sha)}</a> into <span class="branch-pill">{item.base_branch}</span> <Time value={item.merged_at} />
            {item.merge_method && item.merge_method !== "merge" && <> ({item.merge_method})</>}
          </TimelineEvent>
        )}
        {item.state === "closed" && <TimelineEvent icon="pullClosed" tone="bad">This pull request was closed <Time value={item.closed_at} /></TimelineEvent>}
        <MergeBox data={data} reload={reload} update={update} />
        <Composer
          path={`${apiBase}/comments`}
          mdCtx={mdCtx}
          onPosted={reload}
          disabled={!!ctx.info.repository.archived}
          disabledReason="This repository is archived."
          extraActions={(body, reset) => viewer.canEdit && item.state !== "merged" && (
            item.state === "open"
              ? <Button icon="pullClosed" onClick={async () => { try { if (body.trim()) await api(`${apiBase}/comments`, { body: { body } }); await update({ state: "closed" }); reset(); } catch (error) { toastError(error); } }}>{body.trim() ? "Close with comment" : "Close pull request"}</Button>
              : <Button icon="pull" onClick={async () => { try { await update({ state: "open" }); } catch (error) { toastError(error); } }}>Reopen</Button>
          )}
        />
      </div>
      <PullSidebar data={data} agentNames={agentNames} />
    </div>
  );
}

function LineComment({ comment, headSha }: { comment: ReviewComment; headSha: string | null }) {
  const ctx = useRepo();
  return (
    <div class="inline-comment" style={{ marginTop: "12px" }}>
      <div class="inline-comment-head">
        <Icon name="file" size={13} />
        <span class="mono">{comment.path}:{comment.line}</span>
        {comment.commit_sha && headSha && comment.commit_sha !== headSha && <Badge kind="muted">Outdated</Badge>}
      </div>
      <Markdown source={comment.body} ctx={{ owner: ctx.owner, repo: ctx.name }} breaks class="markdown-sm" />
    </div>
  );
}

function AgentCard({ pull }: { pull: Pull }) {
  const ctx = useRepo();
  const workspace = useApi<{ workspace: Workspace }>(pull.workspace_id ? ctx.api(`/workspaces/${pull.workspace_id}`) : null);
  return (
    <div class="comment">
      <span class="avatar" style={{ width: "40px", height: "40px", background: "var(--purple-soft)", color: "var(--purple)" }}><Icon name="bot" size={20} /></span>
      <div class="agent-card grow" style={{ minWidth: 0 }}>
        <div class="agent-card-head">
          <Icon name="sparkles" />
          <strong>Agent work</strong>
          <span class="agent-pill"><Icon name="bot" size={12} />{pull.agent}</span>
          {workspace.data && <span class="muted small row-flex" style={{ gap: "6px" }}><span class={`status-dot ${workspace.data.workspace.status}`} />workspace {workspace.data.workspace.status}</span>}
          <span class="grow" />
          {pull.session_url && <Button size="sm" icon="external" href={pull.session_url} target="_blank" rel="noopener nofollow">Agent session</Button>}
        </div>
        <div class="agent-card-body">
          {pull.context ? (
            <>
              <h4 class="muted small" style={{ marginBottom: "6px", fontWeight: 600 }}>Why it was done this way</h4>
              <Markdown source={pull.context} ctx={{ owner: ctx.owner, repo: ctx.name }} breaks class="markdown-sm" />
            </>
          ) : <p class="muted small">The agent didn't leave notes about its approach.</p>}
          {workspace.data?.workspace.issue && <p class="small muted mt">Working on <a href={`${ctx.base}/issues/${workspace.data.workspace.issue}`}>#{workspace.data.workspace.issue}</a>: {workspace.data.workspace.task}</p>}
        </div>
      </div>
    </div>
  );
}

function MergeBox({ data, reload, update }: { data: PullData; reload: () => void; update: (body: Record<string, unknown>) => Promise<void> }) {
  const ctx = useRepo();
  const { item, viewer } = data;
  const merge = useApi<Mergeability>(item.state === "open" ? ctx.api(`/pulls/${item.number}/mergeability`) : null);
  const [method, setMethod] = useState<"merge" | "squash" | "rebase">(() => {
    try {
      return (localStorage.getItem("merge-method") as "merge" | "squash" | "rebase") || "merge";
    } catch {
      return "merge";
    }
  });
  const [deleteBranch, setDeleteBranch] = useState(!item.cross_repository);
  const [busy, setBusy] = useState(false);

  if (item.state === "merged") {
    return (
      <div class="merge-box">
        <span class="merge-box-icon merged"><Icon name="merge" size={20} /></span>
        <div class="merge-panel is-merged">
          <div class="merge-section">
            <div>
              <h4>Pull request successfully merged and closed</h4>
              <p>The changes are in <span class="branch-pill">{item.base_branch}</span>{item.merged_sha && <> as <a class="sha" href={`${ctx.base}/commit/${item.merged_sha}`}>{shortSha(item.merged_sha)}</a></>}.</p>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (item.state === "closed") return null;

  const m = merge.data;
  const approvals = m?.reviews?.approved ?? 0;
  const changes = m?.reviews?.changes_requested ?? 0;
  const doMerge = async () => {
    setBusy(true);
    try {
      try {
        localStorage.setItem("merge-method", method);
      } catch {}
      const result = await api<{ closedIssues?: number[] }>(ctx.api(`/pulls/${item.number}/merge`), { body: { method, deleteBranch: deleteBranch && !item.cross_repository, expectedHeadSha: m?.head } });
      toast(result.closedIssues?.length ? `Merged — closed ${result.closedIssues.map((n) => "#" + n).join(", ")}` : "Merged");
      reload();
      ctx.branches.reload();
    } catch (error) {
      toastError(error);
      merge.reload();
    } finally {
      setBusy(false);
    }
  };

  const tone = !m ? "muted" : m.mergeable && !item.draft ? "good" : m.reason === "conflict" ? "bad" : "warn";
  const methodLabel = { merge: "Create a merge commit", squash: "Squash and merge", rebase: "Rebase and merge" }[method];
  const methodHelp = {
    merge: "All commits are added to the base branch with a merge commit.",
    squash: "The commits are combined into one commit on the base branch.",
    rebase: "The commits are replayed onto the base branch, without a merge commit.",
  };

  return (
    <div class="merge-box">
      <span class={`merge-box-icon ${tone}`}><Icon name={tone === "good" ? "merge" : tone === "bad" ? "alert" : "pull"} size={20} /></span>
      <div class={cx("merge-panel", tone === "good" && "is-good")}>
        <div class="merge-section">
          <Icon name={approvals ? "check" : changes ? "alert" : "eye"} class={approvals && !changes ? "good" : changes ? "bad" : "muted"} />
          <div>
            <h4>{changes ? "Changes requested" : approvals ? `${plural(approvals, "approval")}` : "No reviews yet"}</h4>
            <p>{changes ? `${plural(changes, "reviewer")} asked for changes.` : approvals ? "Reviewers approved these changes." : "Anyone with write access can review. Ask an agent from the sidebar."}</p>
          </div>
        </div>
        <div class="merge-section">
          {!m ? <><span class="spinner" /><div><h4>Checking mergeability…</h4></div></> : m.mergeable ? (
            <>
              <Icon name="check" class="good" />
              <div>
                <h4>{m.fastForward ? "This branch can be fast-forwarded" : "This branch has no conflicts with the base branch"}</h4>
                <p>Merging can be performed automatically.</p>
              </div>
            </>
          ) : m.reason === "conflict" ? (
            <>
              <Icon name="alert" class="bad" />
              <div>
                <h4>This branch has conflicts that must be resolved</h4>
                <p>Resolve them locally (or ask the agent) and push. Conflicting files:</p>
                <ul class="mono small" style={{ margin: "6px 0 0", paddingLeft: "18px" }}>{(m.conflicts ?? []).map((path) => <li key={path}>{path}</li>)}</ul>
              </div>
            </>
          ) : (
            <>
              <Icon name="alert" class="warn" />
              <div>
                <h4>{m.reason === "missing_branch" ? "The head branch was deleted" : m.reason === "up_to_date" ? "Nothing to merge" : m.reason === "too_large" ? "Too large to merge here" : "Not mergeable"}</h4>
                <p>{m.reason === "too_large" ? "These branches diverged too far; merge locally and push." : m.reason === "up_to_date" ? "The base branch already contains these commits." : "Restore the branch or close this pull request."}</p>
              </div>
            </>
          )}
        </div>
        {item.draft && (
          <div class="merge-section">
            <Icon name="pullDraft" class="muted" />
            <div class="grow">
              <h4>This pull request is still a draft</h4>
              <p>It can't be merged until it's marked ready for review.</p>
            </div>
            {viewer.canEdit && <Button size="sm" onClick={() => update({ draft: false }).catch(toastError)}>Ready for review</Button>}
          </div>
        )}
        <div class="merge-actions">
          {viewer.canMerge ? (
            <>
              <div class="btn-group">
                <Button variant={m?.mergeable && !item.draft ? "primary" : "default"} class={m?.mergeable && !item.draft ? "btn-good" : undefined} busy={busy} disabled={!m?.mergeable || item.draft} onClick={doMerge}>{methodLabel}</Button>
                <Popover
                  align="right"
                  trigger={({ toggle, open }) => <Button variant={m?.mergeable && !item.draft ? "primary" : "default"} class={m?.mergeable && !item.draft ? "btn-good" : undefined} icon="chevronDown" aria-label="Merge method" aria-expanded={open} disabled={!m?.mergeable || item.draft} onClick={toggle} />}
                >
                  {(close) => (
                    <div onClick={close} style={{ width: "320px" }}>
                      {(["merge", "squash", "rebase"] as const).map((value) => (
                        <MenuItem key={value} onClick={() => setMethod(value)}>
                          <Icon name="check" class={method === value ? "good" : "check-mark"} />
                          <span class="grow" style={{ padding: "6px 0" }}>
                            <strong style={{ display: "block" }}>{{ merge: "Create a merge commit", squash: "Squash and merge", rebase: "Rebase and merge" }[value]}</strong>
                            <span class="muted small" style={{ whiteSpace: "normal" }}>{methodHelp[value]}</span>
                          </span>
                        </MenuItem>
                      ))}
                    </div>
                  )}
                </Popover>
              </div>
              {!item.cross_repository && (
                <label class="check small" style={{ alignItems: "center" }}>
                  <input type="checkbox" checked={deleteBranch} onChange={(event) => setDeleteBranch(event.currentTarget.checked)} />
                  Delete <span class="branch-pill">{item.head_branch}</span> after merging
                </label>
              )}
            </>
          ) : <span class="muted small">Only people with write access can merge.</span>}
        </div>
      </div>
    </div>
  );
}

function PullSidebar({ data, agentNames }: { data: PullData; agentNames: Set<string> }) {
  const ctx = useRepo();
  const agents = useAgents();
  const { item } = data;
  const [busy, setBusy] = useState(false);
  const latest = new Map<string, Review>();
  for (const review of data.reviews) if (review.state !== "commented" || !latest.has(review.author_name)) latest.set(review.author_name, review);
  const reviewers = [...latest.values()];
  const reviewAgents = (agents.data?.agents ?? []).filter((agent) => agent.triggers.includes("review_requested"));
  const fixes = [...`${item.title}\n${item.body}`.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi)].map((match) => Number(match[1]));

  const requestReview = async (agent: string) => {
    setBusy(true);
    try {
      await api(ctx.api(`/pulls/${item.number}/agent-review`), { body: { agent } });
      toast(`Asked ${agent} to review`);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside class="sidebar-meta">
      <section>
        <h3>
          Reviewers
          {ctx.can("write") && item.state === "open" && (
            <Popover align="right" trigger={({ toggle, open }) => <Button size="sm" variant="ghost" icon="bot" aria-label="Request an agent review" aria-expanded={open} busy={busy} onClick={toggle} />}>
              {(close) => (
                <div onClick={close}>
                  <div class="menu-head">Ask an agent to review</div>
                  {reviewAgents.map((agent) => <MenuItem key={agent.name} icon="bot" onClick={() => void requestReview(agent.name)}>{agent.name}</MenuItem>)}
                  {!reviewAgents.length && <div class="picker-empty">No agents accept review requests. <a href={`${ctx.base}/agents`}>Set one up</a></div>}
                </div>
              )}
            </Popover>
          )}
        </h3>
        {reviewers.length ? (
          <div class="stack-sm">
            {reviewers.map((review) => (
              <div key={review.id} class="row-flex">
                <AuthorLink name={review.author_name} agent={agentNames.has(review.author_name)} />
                <span class="grow" />
                <Icon name={review.state === "approved" ? "check" : review.state === "changes_requested" ? "alert" : "comment"} class={review.state === "approved" ? "good" : review.state === "changes_requested" ? "bad" : "muted"} />
              </div>
            ))}
          </div>
        ) : <p>No reviews yet.</p>}
      </section>
      {item.agent && (
        <section>
          <h3>Agent</h3>
          <a class="agent-pill" href={`${ctx.base}/agents`}><Icon name="bot" size={12} />{item.agent}</a>
          <p class="small muted" style={{ marginTop: "6px" }}>Requesting changes sends this agent back to work on the branch.</p>
        </section>
      )}
      <section>
        <h3>Development</h3>
        {fixes.length ? <p>Merging closes {fixes.map((n, i) => <>{i > 0 && ", "}<a href={`${ctx.base}/issues/${n}`}>#{n}</a></>)}.</p> : <p>Write <code>Fixes #123</code> in the description to close an issue on merge.</p>}
      </section>
      <section>
        <h3>Checkout locally</h3>
        <pre class="code-block small">{`git fetch origin pull/${item.number}/head:pr-${item.number}\ngit switch pr-${item.number}`}<CopyButton text={`git fetch origin pull/${item.number}/head:pr-${item.number} && git switch pr-${item.number}`} /></pre>
      </section>
    </aside>
  );
}

// Files changed, with inline comments and a pending review.

interface Pending {
  path: string;
  side: Side;
  line: number;
  body: string;
}

function FilesChanged({ pull, files, truncated, headSha, reload }: { pull: PullData; files: FilePatch[]; truncated: boolean; headSha: string; reload: () => void }) {
  const ctx = useRepo();
  const me = useMe();
  const { item } = pull;
  const mdCtx = { owner: ctx.owner, repo: ctx.name };
  const apiBase = ctx.api(`/pulls/${item.number}`);
  const [open, setOpen] = useState<{ path: string; side: Side; line: number } | null>(null);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState<Pending[]>([]);
  const [replyTo, setReplyTo] = useState<number | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const canComment = !!me && item.state === "open" && !ctx.info.repository.archived;

  const threads = useMemo(() => {
    const map = new Map<string, ReviewComment[]>();
    const roots = pull.comments.filter((comment) => comment.path && comment.line && !comment.in_reply_to && (!comment.commit_sha || comment.commit_sha === item.head_sha));
    for (const root of roots) {
      const key = `${root.path}:${root.side ?? "new"}:${root.line}`;
      map.set(key, [...(map.get(key) ?? []), root, ...pull.comments.filter((comment) => comment.in_reply_to === root.id)]);
    }
    return map;
  }, [pull]);

  const postSingle = async () => {
    if (!open || !draft.trim()) return;
    setBusy(true);
    try {
      await api(`${apiBase}/comments`, { body: { body: draft, path: open.path, line: open.line, side: open.side } });
      setOpen(null);
      setDraft("");
      reload();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const postReply = async (root: number) => {
    if (!reply.trim()) return;
    setBusy(true);
    try {
      await api(`${apiBase}/comments`, { body: { body: reply, inReplyTo: root } });
      setReplyTo(null);
      setReply("");
      reload();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const comments: DiffComments = {
    start: canComment ? (path, side, line) => { setOpen({ path, side, line }); setDraft(""); } : undefined,
    render: (path, side, line) => {
      const thread = threads.get(`${path}:${side}:${line}`) ?? [];
      const queued = pending.filter((entry) => entry.path === path && entry.side === side && entry.line === line);
      const isOpen = open && open.path === path && open.side === side && open.line === line;
      if (!thread.length && !queued.length && !isOpen) return null;
      const root = thread[0];
      return (
        <div class="inline-thread">
          {thread.map((comment) => (
            <div key={comment.id} class="inline-comment">
              <div class="inline-comment-head"><Avatar name={comment.author_name} size={18} /><strong>{comment.author_name}</strong><Time value={comment.created_at} /></div>
              <Markdown source={comment.body} ctx={mdCtx} breaks class="markdown-sm" />
            </div>
          ))}
          {queued.map((entry, index) => (
            <div key={`p${index}`} class="inline-comment">
              <div class="inline-comment-head"><Badge kind="warn">Pending</Badge><span class="grow" /><Button size="sm" variant="ghost" icon="trash" aria-label="Remove pending comment" onClick={() => setPending((list) => list.filter((value) => value !== entry))} /></div>
              <Markdown source={entry.body} ctx={mdCtx} breaks class="markdown-sm" />
            </div>
          ))}
          {isOpen && (
            <div class="stack-sm">
              <MarkdownEditor value={draft} onInput={setDraft} ctx={mdCtx} autoFocus minRows={3} onSubmit={postSingle} />
              <div class="form-actions">
                <Button size="sm" onClick={() => setOpen(null)}>Cancel</Button>
                <Button size="sm" busy={busy} disabled={!draft.trim()} onClick={postSingle}>Add single comment</Button>
                <Button size="sm" variant="primary" disabled={!draft.trim()} onClick={() => { setPending((list) => [...list, { ...open!, body: draft }]); setOpen(null); setDraft(""); }}>
                  {pending.length ? "Add review comment" : "Start a review"}
                </Button>
              </div>
            </div>
          )}
          {root && canComment && !isOpen && (replyTo === root.id ? (
            <div class="stack-sm">
              <MarkdownEditor value={reply} onInput={setReply} ctx={mdCtx} autoFocus minRows={2} onSubmit={() => postReply(root.id)} label="Reply" />
              <div class="form-actions">
                <Button size="sm" onClick={() => setReplyTo(null)}>Cancel</Button>
                <Button size="sm" variant="primary" busy={busy} disabled={!reply.trim()} onClick={() => postReply(root.id)}>Reply</Button>
              </div>
            </div>
          ) : <input class="input input-sm" placeholder="Reply…" onFocus={() => { setReplyTo(root.id); setReply(""); }} aria-label="Reply" />)}
        </div>
      );
    },
  };

  return (
    <DiffView
      files={files}
      truncated={truncated}
      fileHref={(path) => `/${item.head_repository ?? `${ctx.owner}/${ctx.name}`}/blob/${headSha}/${encodePath(path)}`}
      comments={comments}
      toolbar={canComment && <ReviewButton pull={item} pending={pending} onDone={() => { setPending([]); reload(); }} />}
    />
  );
}

function ReviewButton({ pull, pending, onDone }: { pull: Pull; pending: Pending[]; onDone: () => void }) {
  const ctx = useRepo();
  const me = useMe();
  const [body, setBody] = useState("");
  const [state, setState] = useState<"commented" | "approved" | "changes_requested">("commented");
  const [busy, setBusy] = useState(false);
  const own = me?.id === pull.author_id;
  const canJudge = ctx.can("write") && !own;

  const submit = async (close: () => void) => {
    setBusy(true);
    try {
      await api(ctx.api(`/pulls/${pull.number}/reviews`), { body: { state, body, comments: pending.map(({ path, line, side, body: text }) => ({ path, line, side, body: text })) } });
      toast(state === "approved" ? "Approved" : state === "changes_requested" ? "Changes requested" : "Review submitted");
      setBody("");
      close();
      onDone();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      align="right"
      trigger={({ toggle, open }) => (
        <Button size="sm" variant="primary" onClick={toggle} aria-expanded={open}>
          Review changes{pending.length > 0 && <span class="counter" style={{ background: "hsl(220 30% 8% / .25)", color: "inherit" }}>{pending.length}</span>}
          <Icon name="chevronDown" size={12} />
        </Button>
      )}
    >
      {(close) => (
        <div class="review-panel">
          <h3>Finish your review</h3>
          <MarkdownEditor value={body} onInput={setBody} ctx={{ owner: ctx.owner, repo: ctx.name }} minRows={4} placeholder="Leave a comment" label="Review summary" />
          <div class="choices">
            <label class="choice"><input type="radio" name="review" checked={state === "commented"} onChange={() => setState("commented")} /><span>Comment<small>General feedback without explicit approval.</small></span></label>
            <label class="choice" style={canJudge ? undefined : { opacity: .5 }}><input type="radio" name="review" disabled={!canJudge} checked={state === "approved"} onChange={() => setState("approved")} /><span>Approve<small>{own ? "You can't approve your own pull request." : "Give your approval to merge these changes."}</small></span></label>
            <label class="choice" style={canJudge ? undefined : { opacity: .5 }}><input type="radio" name="review" disabled={!canJudge} checked={state === "changes_requested"} onChange={() => setState("changes_requested")} /><span>Request changes<small>{pull.agent ? `Sends ${pull.agent} back to work on your feedback.` : "Feedback that must be addressed before merging."}</small></span></label>
          </div>
          <div class="form-actions">
            <Button variant="primary" busy={busy} disabled={state === "commented" && !body.trim() && !pending.length} onClick={() => submit(close)}>Submit review{pending.length ? ` (${pending.length})` : ""}</Button>
          </div>
        </div>
      )}
    </Popover>
  );
}

