// Agents on one repository: who can be dispatched, what's in flight, and where.

import { useEffect, useState } from "preact/hooks";
import { api, qs, useApi } from "../lib/api";
import { plural, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import type { Agent, Workspace } from "../lib/types";
import { Badge, Button, CopyButton, Empty, ErrorState, Notice, Segmented, Skeleton, Time, toast, toastError, useConfirm } from "../ui/core";
import { Icon } from "../ui/icons";
import { McpSetup } from "../ui/mcp";

interface ActiveWork {
  kind: "pull_request" | "workspace";
  number?: number;
  workspace?: string;
  title: string;
  agent: string | null;
  author?: string;
  branch: string;
  files: string[];
}

const TRIGGER_LABELS: Record<string, string> = {
  assigned: "assigned an issue",
  mentioned: "@mentioned",
  review_requested: "asked to review",
  changes_requested: "changes requested",
  pull_request_opened: "every new pull request",
};

export function AgentsPage() {
  const ctx = useRepo();
  const agents = useApi<{ agents: Agent[] }>(ctx.api("/agents"));
  const [status, setStatus] = useState<"active" | "all">("active");
  const workspaces = useApi<{ workspaces: Workspace[] }>(ctx.api("/workspaces" + qs({ status: status === "all" ? "all" : null })));
  useEffect(() => title(`Agents · ${ctx.owner}/${ctx.name}`), []);
  const list = agents.data?.agents ?? [];

  return (
    <div class="stack">
      <div class="agent-hero">
        <div>
          <h2><Icon name="bot" size={22} class="purple" />Agents on {ctx.name}</h2>
          <p>
            Agents are teammates you can hand work to. Assign an issue or @mention one; it gets an isolated workspace and a
            short-lived credential, opens a pull request, and comes back when a review requests changes. Nothing lands until someone merges it.
          </p>
        </div>
        <div class="row-flex wrap">
          {ctx.can("admin") && <Button variant="primary" icon="plus" href={`${ctx.base}/settings/agents`}>Register an agent</Button>}
          <Button href="/docs/agents" variant="ghost">How it works</Button>
        </div>
      </div>

      <section>
        <h2 class="section-title">Available agents</h2>
        <ErrorState error={agents.error} retry={agents.reload} />
        {agents.loading && !agents.data ? <div class="box"><Skeleton rows={3} /></div> : list.length ? (
          <ul class="list box">
            {list.map((agent) => (
              <li key={agent.name}>
                <div class="list-item list-item-static">
                  <span class="avatar" style={{ width: "32px", height: "32px", background: "var(--purple-soft)", color: "var(--purple)" }}><Icon name="bot" /></span>
                  <div class="list-main">
                    <div class="row-flex wrap">
                      <strong>{agent.name}</strong>
                      <Badge kind="muted">{agent.scope === "owner" ? `all ${ctx.owner} repositories` : "this repository"}</Badge>
                    </div>
                    <div class="list-meta">Wakes when {agent.triggers.map((trigger) => TRIGGER_LABELS[trigger] ?? trigger).join(", ")}</div>
                  </div>
                  <div class="list-side">
                    {agent.triggers.includes("assigned") && <a href={`${ctx.base}/issues/new`}><Icon name="issue" />Give it an issue</a>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : agents.data && (
          <div class="box">
            <Empty icon="bot" title="No agents yet">
              <p>Register an agent's webhook URL in settings. <code>examples/agent-bridge</code> turns any CLI agent (Claude Code, Codex, …) into one.</p>
              {ctx.can("admin") && <Button variant="primary" href={`${ctx.base}/settings/agents`}>Register an agent</Button>}
            </Empty>
          </div>
        )}
      </section>

      <section>
        <div class="section-title">
          <span>Workspaces</span>
          <Segmented label="Show" value={status} onChange={setStatus} options={[{ value: "active", label: "Active" }, { value: "all", label: "All" }]} />
        </div>
        <ErrorState error={workspaces.error} retry={workspaces.reload} />
        {workspaces.loading && !workspaces.data ? <div class="box"><Skeleton rows={3} /></div> : workspaces.data?.workspaces.length ? (
          <ul class="list box">
            {workspaces.data.workspaces.map((workspace) => <WorkspaceRow key={workspace.id} workspace={workspace} onClosed={workspaces.reload} />)}
          </ul>
        ) : workspaces.data && (
          <div class="box"><Empty icon="layers" title={status === "active" ? "No work in progress" : "No workspaces yet"}>
            <p>Each task runs in its own workspace: a private copy of the repository with one branch. They appear here while agents work.</p>
          </Empty></div>
        )}
      </section>

      <ActiveWorkMap />

      <section>
        <h2 class="section-title">Connect your own agent</h2>
        <div class="box box-body stack">
          <p class="text-2">Work on {ctx.owner}/{ctx.name} from Claude Code, Codex or any MCP client: search code by meaning, read files, check overlaps, commit and open pull requests.</p>
          <McpSetup />
        </div>
      </section>
    </div>
  );
}

function WorkspaceRow({ workspace, onClosed }: { workspace: Workspace; onClosed: () => void }) {
  const ctx = useRepo();
  const [confirm, confirmDialog] = useConfirm();
  const close = async () => {
    if (!(await confirm({ title: "Close this workspace?", body: <p>Its credential stops working and any open pull request from it is closed.</p>, action: "Close workspace" }))) return;
    try {
      await api(ctx.api(`/workspaces/${workspace.id}/close`), { method: "POST" });
      toast("Workspace closed");
      onClosed();
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <li>
      {confirmDialog}
      <div class="list-item list-item-static">
        <span class={`status-dot ${workspace.status}`} style={{ marginTop: "7px" }} title={workspace.status} />
        <div class="list-main">
          <div class="row-flex wrap">
            <strong class="truncate" style={{ maxWidth: "520px" }}>{workspace.task}</strong>
            {workspace.agent && <span class="agent-pill"><Icon name="bot" size={12} />{workspace.agent}</span>}
            <Badge kind={workspace.status === "open" ? "accent" : workspace.status === "proposed" ? "good" : workspace.status === "merged" ? "merged" : "muted"}>
              {workspace.status === "open" ? "Working" : workspace.status === "proposed" ? "Pull request open" : workspace.status === "merged" ? "Merged" : "Closed"}
            </Badge>
          </div>
          <div class="list-meta">
            <span class="branch-pill">{workspace.branch}</span>
            <span>from {workspace.base_branch}</span>
            {workspace.issue && <a href={`${ctx.base}/issues/${workspace.issue}`}><Icon name="issue" />#{workspace.issue}</a>}
            {workspace.pull_request && <a href={`${ctx.base}/pull/${workspace.pull_request}`}><Icon name="pull" />#{workspace.pull_request}</a>}
            <span>started <Time value={workspace.created_at} /></span>
          </div>
        </div>
        <div class="row-flex">
          {workspace.clone_url && <CopyButton text={workspace.clone_url} label="Copy workspace clone URL" />}
          {ctx.can("write") && (workspace.status === "open" || workspace.status === "proposed") && <Button size="sm" variant="ghost" onClick={close}>Close</Button>}
        </div>
      </div>
    </li>
  );
}

function ActiveWorkMap() {
  const ctx = useRepo();
  const [paths, setPaths] = useState("");
  const [query, setQuery] = useState("");
  const work = useApi<{ overlaps: ActiveWork[]; conflictFree: boolean; workspacesNotChecked: number }>(ctx.api("/overlaps" + qs({ paths: query })));
  return (
    <section>
      <h2 class="section-title">Who is changing what</h2>
      <div class="box">
        <div class="box-head">
          <p class="muted small">Open pull requests and workspaces, and the files they change. Agents check this before editing so they don't collide.</p>
          <form class="input-group" style={{ minWidth: "280px" }} onSubmit={(event) => { event.preventDefault(); setQuery(paths.trim()); }}>
            <input class="input input-sm input-mono" placeholder="src/auth.ts, docs/" value={paths} onInput={(event) => setPaths(event.currentTarget.value)} aria-label="Paths to check" />
            <Button size="sm" type="submit" icon="search">Check</Button>
          </form>
        </div>
        <ErrorState error={work.error} retry={work.reload} />
        {work.loading && !work.data ? <Skeleton rows={3} /> : work.data && (
          work.data.overlaps.length ? (
            <ul class="list">
              {work.data.overlaps.map((item) => (
                <li key={item.kind + (item.number ?? item.workspace)}>
                  <div class="list-item list-item-static">
                    <Icon name={item.kind === "pull_request" ? "pull" : "layers"} class="list-icon state-icon-open" />
                    <div class="list-main">
                      <div class="row-flex wrap">
                        {item.kind === "pull_request" ? <a class="list-title" href={`${ctx.base}/pull/${item.number}`}>{item.title} <span class="muted">#{item.number}</span></a> : <strong>{item.title}</strong>}
                        {item.agent && <span class="agent-pill"><Icon name="bot" size={12} />{item.agent}</span>}
                      </div>
                      <div class="list-meta" style={{ fontFamily: "var(--mono)" }}>
                        {item.files.slice(0, 8).map((file) => <span key={file}>{file}</span>)}
                        {item.files.length > 8 && <span>+{item.files.length - 8} more</span>}
                      </div>
                    </div>
                    <span class="muted small nowrap">{plural(item.files.length, "file")}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div class="box-body">
              <Notice kind="success" icon="check">{query ? `Nothing in flight touches ${query}. Safe to start.` : "Nothing in flight right now."}</Notice>
            </div>
          )
        )}
        {!!work.data?.workspacesNotChecked && <div class="box-foot muted small">{plural(work.data.workspacesNotChecked, "workspace")} could not be checked.</div>}
      </div>
    </section>
  );
}
