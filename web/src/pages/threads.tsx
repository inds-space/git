// Issues and discussions: lists, conversations and new-thread forms.

import { useEffect, useMemo, useState } from "preact/hooks";
import { api, ApiError, qs, useApi } from "../lib/api";
import { plural, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate, setQuery, useLocation } from "../lib/router";
import { signIn, useMe } from "../lib/session";
import type { Agent, Comment, Thread, ThreadList, Viewer } from "../lib/types";
import { Badge, Button, Empty, ErrorState, MarkdownEditor, MenuItem, Notice, Pager, Popover, Skeleton, StatePill, Time, toast, toastError } from "../ui/core";
import { Icon } from "../ui/icons";
import { AuthorLink, CommentCard, Composer, TimelineEvent } from "../ui/thread";

type Kind = "issue" | "discussion";

const CATEGORIES: Array<{ value: string; label: string; emoji: string }> = [
  { value: "general", label: "General", emoji: "💬" },
  { value: "ideas", label: "Ideas", emoji: "💡" },
  { value: "q-a", label: "Q&A", emoji: "🙏" },
  { value: "show-and-tell", label: "Show and tell", emoji: "🙌" },
  { value: "announcements", label: "Announcements", emoji: "📣" },
];

const label = (kind: Kind) => (kind === "issue" ? "issue" : "discussion");
const plural_ = (kind: Kind) => (kind === "issue" ? "issues" : "discussions");

export function useAgents() {
  const ctx = useRepo();
  return useApi<{ agents: Agent[] }>(ctx.api("/agents"));
}

export function ThreadListPage({ kind }: { kind: Kind }) {
  const ctx = useRepo();
  const { query } = useLocation();
  const state = query.get("state") ?? "open";
  const q = query.get("q") ?? "";
  const category = kind === "discussion" ? query.get("category") ?? "" : "";
  const page = Number(query.get("page")) || 1;
  const [draft, setDraft] = useState(q);
  const list = useApi<ThreadList>(ctx.api(`/${plural_(kind)}` + qs({ state, q, category, page })));
  const agents = useAgents();
  const agentNames = new Set(agents.data?.agents.map((agent) => agent.name));
  useEffect(() => title(`${kind === "issue" ? "Issues" : "Discussions"} · ${ctx.owner}/${ctx.name}`), [kind]);
  useEffect(() => setDraft(q), [q]);

  const counts = list.data?.counts ?? {};
  const base = `${ctx.base}/${plural_(kind)}`;
  const href = (params: Record<string, string | null>) => base + qs({ state, q, category, ...params });

  return (
    <>
      {kind === "discussion" && (
        <div class="page-head">
          <div>
            <h1>Discussions</h1>
            <p>Questions, ideas and announcements that aren't tasks.</p>
          </div>
        </div>
      )}
      <div class="toolbar">
        <form class="search-input" onSubmit={(event) => { event.preventDefault(); setQuery({ q: draft, page: null }); }}>
          <Icon name="search" />
          <input class="input" type="search" value={draft} placeholder={`Search ${plural_(kind)} by title`} onInput={(event) => setDraft(event.currentTarget.value)} aria-label={`Search ${plural_(kind)}`} />
        </form>
        <Button variant="primary" href={`${base}/new`}>New {label(kind)}</Button>
      </div>
      {kind === "discussion" && (
        <div class="row-flex wrap mb">
          <a class={`label-pill`} style={category ? { background: "var(--surface-2)", color: "var(--text-2)" } : undefined} href={href({ category: null, page: null })}>All</a>
          {CATEGORIES.map((item) => (
            <a key={item.value} class="label-pill" style={category === item.value ? undefined : { background: "var(--surface-2)", color: "var(--text-2)" }} href={href({ category: item.value, page: null })}>
              {item.emoji} {item.label}
            </a>
          ))}
        </div>
      )}
      <div class="box">
        <div class="box-head">
          <div class="state-filter">
            <a href={href({ state: "open", page: null })} aria-current={state === "open"}><Icon name={kind === "issue" ? "issue" : "discussion"} />{counts.open ?? 0} Open</a>
            <a href={href({ state: "closed", page: null })} aria-current={state === "closed"}><Icon name="check" />{counts.closed ?? 0} Closed</a>
          </div>
        </div>
        <ErrorState error={list.error} retry={list.reload} />
        {list.loading && !list.data ? <Skeleton rows={6} /> : list.data?.items.length ? (
          <ul class="list">
            {list.data.items.map((item) => (
              <li key={item.id}>
                <div class="list-item">
                  <Icon
                    name={item.state === "closed" ? (kind === "issue" ? "issueClosed" : "check") : kind === "issue" ? "issue" : "discussion"}
                    class={`list-icon ${item.state === "closed" ? (kind === "issue" ? "state-icon-done" : "muted") : "state-icon-open"}`}
                  />
                  <div class="list-main">
                    <div class="row-flex wrap">
                      <a class="list-title" href={`${base}/${item.number}`}>{item.title}</a>
                      {item.category && <Badge>{CATEGORIES.find((c) => c.value === item.category)?.emoji} {CATEGORIES.find((c) => c.value === item.category)?.label}</Badge>}
                      {item.assigned_agent && <span class="agent-pill"><Icon name="bot" size={12} />{item.assigned_agent}</span>}
                    </div>
                    <div class="list-meta">
                      <span>#{item.number} {item.state === "closed" && item.closed_at ? <>closed <Time value={item.closed_at} /></> : <>opened <Time value={item.created_at} /></>} by {agentNames.has(item.author_name) ? <span class="purple">{item.author_name}</span> : item.author_name}</span>
                    </div>
                  </div>
                  <div class="list-side">
                    {!!item.comment_count && <a href={`${base}/${item.number}`}><Icon name="comment" />{item.comment_count}</a>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : list.data && (
          <Empty icon={kind === "issue" ? "issue" : "discussion"} title={q ? `No ${state} ${plural_(kind)} match “${q}”` : state === "open" ? `No open ${plural_(kind)}` : `No closed ${plural_(kind)}`}>
            {kind === "issue" && state === "open" && !q && <p>Issues track bugs and tasks. Assign one to an agent and it opens a pull request.</p>}
          </Empty>
        )}
      </div>
      {list.data && <Pager page={page} hasMore={list.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />}
    </>
  );
}

export function NewThread({ kind }: { kind: Kind }) {
  const ctx = useRepo();
  const me = useMe();
  const agents = useAgents();
  const [titleText, setTitleText] = useState("");
  const [body, setBody] = useState("");
  const [category, setCategory] = useState("general");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => title(`New ${label(kind)} · ${ctx.owner}/${ctx.name}`), [kind]);
  const assignable = (agents.data?.agents ?? []).filter((item) => item.triggers.includes("assigned"));

  if (!me) {
    return <Notice kind="info">Sign in to open {kind === "issue" ? "an issue" : "a discussion"}. <Button size="sm" variant="primary" onClick={() => signIn()}>Sign in</Button></Notice>;
  }

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ item: Thread }>(ctx.api(`/${plural_(kind)}`), { body: { title: titleText.trim(), body, ...(kind === "discussion" ? { category } : {}) } });
      if (agent) {
        await api(ctx.api(`/issues/${result.item.number}`), { method: "PATCH", body: { assignedAgent: agent } }).then(
          () => toast(`Assigned to ${agent}`),
          (caught) => toastError(caught)
        );
      }
      navigate(`${ctx.base}/${plural_(kind)}/${result.item.number}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create it");
      setBusy(false);
    }
  };

  return (
    <div class="columns">
      <div class="composer" style={{ paddingTop: 0 }}>
        <div class="comment-box">
          <h2>{kind === "issue" ? "New issue" : "Start a discussion"}</h2>
          <input class="input" style={{ fontSize: "16px" }} value={titleText} onInput={(event) => setTitleText(event.currentTarget.value)} placeholder="Title" aria-label="Title" autoFocus />
          <MarkdownEditor value={body} onInput={setBody} ctx={{ owner: ctx.owner, repo: ctx.name }} minRows={10} label="Description" placeholder={kind === "issue" ? "Describe the problem or task. Agents read this as their instructions." : "What would you like to discuss?"} onSubmit={submit} />
          {error && <Notice kind="error">{error}</Notice>}
          <div class="form-actions">
            <Button href={`${ctx.base}/${plural_(kind)}`}>Cancel</Button>
            <Button variant="primary" busy={busy} disabled={!titleText.trim()} onClick={submit}>{kind === "issue" ? (agent ? `Create and assign to ${agent}` : "Create issue") : "Start discussion"}</Button>
          </div>
        </div>
      </div>
      <aside class="sidebar-meta">
        {kind === "discussion" ? (
          <section>
            <h3>Category</h3>
            <div class="choices">
              {CATEGORIES.filter((item) => item.value !== "announcements" || ctx.can("write")).map((item) => (
                <label key={item.value} class="choice" style={{ padding: "8px 10px" }}>
                  <input type="radio" name="category" checked={category === item.value} onChange={() => setCategory(item.value)} />
                  <span>{item.emoji} {item.label}</span>
                </label>
              ))}
            </div>
          </section>
        ) : (
          <section>
            <h3>Assign an agent</h3>
            {ctx.can("write") && assignable.length ? (
              <select class="input" value={agent} onChange={(event) => setAgent(event.currentTarget.value)}>
                <option value="">Nobody — I'll handle it</option>
                {assignable.map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
              </select>
            ) : (
              <p>{ctx.can("write") ? <>No agents accept assignments here yet. <a href={`${ctx.base}/agents`}>Set one up</a>.</> : "Repository writers can assign agents."}</p>
            )}
            <p class="small muted" style={{ marginTop: "8px" }}>The agent gets its own workspace and a short-lived credential, then opens a pull request for review.</p>
          </section>
        )}
        <section>
          <h3>Tips</h3>
          <p>Reference other work with <code>#123</code>, mention people or agents with <code>@name</code>.</p>
        </section>
      </aside>
    </div>
  );
}

interface ThreadData {
  item: Thread;
  comments: Comment[];
  viewer: Viewer;
}

export function ThreadPage({ kind, number }: { kind: Kind; number: string }) {
  const ctx = useRepo();
  const thread = useApi<ThreadData>(ctx.api(`/${plural_(kind)}/${number}`));
  const agents = useAgents();
  const agentNames = useMemo(() => new Set(agents.data?.agents.map((agent) => agent.name)), [agents.data]);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const data = thread.data;
  const mdCtx = { owner: ctx.owner, repo: ctx.name };

  useEffect(() => {
    if (data) title(`${data.item.title} · ${kind === "issue" ? "Issue" : "Discussion"} #${data.item.number} · ${ctx.owner}/${ctx.name}`);
  }, [data?.item.title]);

  // Issues, pull requests and discussions share numbers: send #N to the right page.
  useEffect(() => {
    if (!(thread.error instanceof ApiError) || thread.error.status !== 404) return;
    (async () => {
      for (const [path, target] of [["/pulls/", "/pull/"], ["/discussions/", "/discussions/"], ["/issues/", "/issues/"]] as const) {
        if (path === `/${plural_(kind)}/`) continue;
        try {
          await api(ctx.api(path + number));
          navigate(`${ctx.base}${target}${number}`, { replace: true });
          return;
        } catch {}
      }
    })();
  }, [thread.error]);

  if (thread.error) return <ErrorState error={thread.error} retry={thread.reload} />;
  if (!data) return <Skeleton rows={10} />;
  const { item, comments, viewer } = data;
  const apiBase = ctx.api(`/${plural_(kind)}/${item.number}`);

  const update = async (body: Record<string, unknown>) => {
    const result = await api<{ item: Thread }>(apiBase, { method: "PATCH", body });
    thread.mutate((current) => current && { ...current, item: { ...current.item, ...result.item } });
    return result;
  };

  const setState = async (state: "open" | "closed", comment?: string) => {
    try {
      if (comment?.trim()) await api(`${apiBase}/comments`, { body: { body: comment } });
      await update({ state });
      thread.reload();
    } catch (error) {
      toastError(error);
    }
  };

  const saveTitle = async () => {
    try {
      await update({ title: titleDraft.trim() });
      setEditingTitle(false);
    } catch (error) {
      toastError(error);
    }
  };

  const participants = [...new Set([item.author_name, ...comments.map((comment) => comment.author_name)])];

  return (
    <>
      <div class="thread-head">
        <div class="spread" style={{ alignItems: "flex-start" }}>
          {editingTitle ? (
            <form class="row-flex grow" onSubmit={(event) => { event.preventDefault(); void saveTitle(); }}>
              <input class="input grow" style={{ fontSize: "18px" }} value={titleDraft} onInput={(event) => setTitleDraft(event.currentTarget.value)} autoFocus aria-label="Title" />
              <Button type="submit" variant="primary">Save</Button>
              <Button onClick={() => setEditingTitle(false)}>Cancel</Button>
            </form>
          ) : (
            <h1 class="thread-title">{item.title} <span class="number">#{item.number}</span></h1>
          )}
          {!editingTitle && (
            <div class="row-flex">
              {viewer.canEdit && <Button size="sm" onClick={() => { setTitleDraft(item.title); setEditingTitle(true); }}>Edit</Button>}
              <Button size="sm" variant="primary" href={`${ctx.base}/${plural_(kind)}/new`}>New {label(kind)}</Button>
            </div>
          )}
        </div>
        <div class="thread-head-meta">
          <StatePill state={item.state} kind={kind} />
          <span><AuthorLink name={item.author_name} agent={agentNames.has(item.author_name)} /> opened this {label(kind)} <Time value={item.created_at} /> · {plural(comments.length, "comment")}</span>
        </div>
      </div>
      <div class="columns">
        <div class="timeline">
          <CommentCard
            comment={{ ...item, updated_at: item.created_at }}
            action="opened"
            isAuthor
            isAgent={agentNames.has(item.author_name)}
            canEdit={viewer.canEdit}
            mdCtx={mdCtx}
            anchor="description"
            onSave={async (body) => { await update({ body }); }}
          />
          {item.assigned_agent && (
            <TimelineEvent icon="bot" tone="agent"><strong>{item.assigned_agent}</strong> is assigned to this issue and works on it in its own workspace</TimelineEvent>
          )}
          {comments.map((comment) => (
            <CommentCard
              key={comment.id}
              comment={comment}
              anchor={`comment-${comment.id}`}
              isAuthor={comment.author_id === item.author_id}
              isAgent={agentNames.has(comment.author_name)}
              canEdit={viewer.id === comment.author_id}
              canDelete={viewer.id === comment.author_id || viewer.canModerate}
              mdCtx={mdCtx}
              onSave={async (body) => {
                await api(`${apiBase}/comments/${comment.id}`, { method: "PATCH", body: { body } });
                thread.reload();
              }}
              onDelete={async () => {
                await api(`${apiBase}/comments/${comment.id}`, { method: "DELETE" });
                thread.reload();
              }}
            />
          ))}
          {item.state === "closed" && (
            <TimelineEvent icon={kind === "issue" ? "issueClosed" : "check"} tone={kind === "issue" ? "merged" : undefined}>
              This {label(kind)} was closed <Time value={item.closed_at} />
            </TimelineEvent>
          )}
          <Composer
            path={`${apiBase}/comments`}
            mdCtx={mdCtx}
            onPosted={thread.reload}
            disabled={!!ctx.info.repository.archived}
            disabledReason="This repository is archived."
            extraActions={(body, reset) => viewer.canEdit && (
              item.state === "open"
                ? <Button icon={kind === "issue" ? "issueClosed" : "check"} onClick={async () => { await setState("closed", body); reset(); }}>{body.trim() ? "Close with comment" : `Close ${label(kind)}`}</Button>
                : <Button icon="issue" onClick={async () => { await setState("open", body); reset(); }}>Reopen</Button>
            )}
          />
        </div>
        <aside class="sidebar-meta">
          {kind === "issue" && <AgentAssignment item={item} onChange={(agent) => thread.mutate((current) => current && { ...current, item: { ...current.item, assigned_agent: agent } })} />}
          {kind === "discussion" && (
            <section>
              <h3>Category</h3>
              {viewer.canEdit ? (
                <select class="input input-sm" value={item.category} onChange={async (event) => {
                  try {
                    await update({ category: event.currentTarget.value });
                  } catch (error) {
                    toastError(error);
                  }
                }}>
                  {CATEGORIES.map((cat) => <option key={cat.value} value={cat.value}>{cat.emoji} {cat.label}</option>)}
                </select>
              ) : <p>{CATEGORIES.find((cat) => cat.value === item.category)?.emoji} {CATEGORIES.find((cat) => cat.value === item.category)?.label}</p>}
            </section>
          )}
          {kind === "issue" && (
            <section>
              <h3>Development</h3>
              <p>
                <a href={`${ctx.base}/compare`}>Open a pull request</a> and write <code>Fixes #{item.number}</code> in it to close this issue when it merges.
              </p>
            </section>
          )}
          <section>
            <h3>{plural(participants.length, "participant")}</h3>
            <div class="row-flex wrap">
              {participants.map((name) => <AuthorLink key={name} name={name} agent={agentNames.has(name)} />)}
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}

function AgentAssignment({ item, onChange }: { item: Thread; onChange: (agent: string | null) => void }) {
  const ctx = useRepo();
  const agents = useAgents();
  const [busy, setBusy] = useState(false);
  const assignable = (agents.data?.agents ?? []).filter((agent) => agent.triggers.includes("assigned"));
  const canAssign = ctx.can("write");

  const assign = async (agent: string | null) => {
    setBusy(true);
    try {
      await api(ctx.api(`/issues/${item.number}`), { method: "PATCH", body: { assignedAgent: agent } });
      onChange(agent);
      toast(agent ? `${agent} is on it — watch for its pull request` : "Unassigned");
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section>
      <h3>
        Agent
        {canAssign && (
          <Popover
            align="right"
            trigger={({ toggle, open }) => <Button size="sm" variant="ghost" icon="settings" aria-label="Assign an agent" aria-expanded={open} busy={busy} onClick={toggle} />}
          >
            {(close) => (
              <div onClick={close}>
                <div class="menu-head">Assign an agent</div>
                {assignable.map((agent) => (
                  <MenuItem key={agent.name} icon="bot" onClick={() => void assign(agent.name)}>
                    <span class="grow">{agent.name}</span>
                    {item.assigned_agent === agent.name && <Icon name="check" class="good" />}
                  </MenuItem>
                ))}
                {!assignable.length && <div class="picker-empty">No agents accept assignments. <a href={`${ctx.base}/agents`}>Set one up</a></div>}
                {item.assigned_agent && <><div class="menu-sep" /><MenuItem icon="x" onClick={() => void assign(null)}>Unassign</MenuItem></>}
              </div>
            )}
          </Popover>
        )}
      </h3>
      {item.assigned_agent ? (
        <a class="agent-pill" href={`${ctx.base}/agents`}><Icon name="bot" size={12} />{item.assigned_agent}</a>
      ) : <p>{canAssign ? "No agent yet — assign one to have it open a pull request." : "No agent assigned."}</p>}
    </section>
  );
}
