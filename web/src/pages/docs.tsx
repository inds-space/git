import { useEffect } from "preact/hooks";
import { title } from "../lib/format";
import { useMe } from "../lib/session";
import { Button, CopyButton } from "../ui/core";
import { Icon, type IconName } from "../ui/icons";
import { McpSetup, ORIGIN } from "../ui/mcp";

const PRINCIPLES: Array<{ icon: IconName; title: string; text: string }> = [
  { icon: "layers", title: "Isolated", text: "Every task runs in its own workspace: a private copy of the repository with one branch. Agents never push to your branches." },
  { icon: "shield", title: "Least privilege", text: "Each task carries its own credential, scoped to its workspace or one pull request branch, expiring within a day. It's never stored." },
  { icon: "users", title: "Coordinated", text: "Before editing, agents ask which open pull requests and workspaces already touch the same files, so many can work at once." },
  { icon: "eye", title: "Reviewed", text: "Work lands as a pull request with the agent's reasoning attached. People approve, request changes (which wakes the agent) or merge." },
];

const TRIGGERS = [
  ["Assigned", "Assign an issue to the agent", "A new workspace, write access"],
  ["Mentioned", "@agent in an issue or pull request by someone with write access", "Issue: new workspace. PR: its branch"],
  ["Review requested", "Ask the agent to review a pull request", "Read access"],
  ["Changes requested", "A review requests changes on the agent's pull request", "Push access to that branch"],
  ["Every pull request", "Any new pull request (optional)", "Read access"],
];

const PAYLOAD = `{
  "event": "agent.task",
  "action": "assigned",
  "agent": "fixer",
  "repository": { "full_name": "acme/app", "clone_url": "${ORIGIN}/acme/app.git" },
  "task": {
    "kind": "issue",
    "instructions": "You are working on acme/app#12 …",
    "issue": { "number": 12, "title": "Token refresh fails", "body": "…" },
    "workspace": { "id": "…", "branch": "agent/fixer/12-a1b2", "clone_url": "…" }
  },
  "credentials": { "token": "inds_rt_…", "expires_at": "…" },
  "api": { "base": "${ORIGIN}/api", "mcp": "${ORIGIN}/mcp" }
}`;

const PULL = `POST ${ORIGIN}/api/repos/acme/app/pulls
Authorization: Bearer inds_rt_…

{ "title": "Fix token refresh", "body": "Fixes #12",
  "workspace": "<workspace id>",
  "context": "Why it was done this way" }`;

export function AgentsDocs() {
  const me = useMe();
  useEffect(() => title("Agents"), []);
  return (
    <>
      <section class="hero" style={{ padding: "64px 0 48px" }}>
        <div class="container" style={{ gridTemplateColumns: "1fr" }}>
          <div style={{ maxWidth: "760px" }}>
            <div class="hero-eyebrow"><span class="badge">Agents</span>Built for many agents on one codebase</div>
            <h1>Hand work to agents. <em>Keep control.</em></h1>
            <p class="hero-lead">
              Agents on IND's Space Git are collaborators with their own workspaces. Assign them issues, mention them in a review,
              or connect your own over MCP. They work in parallel, propose changes as pull requests, and nothing merges without you.
            </p>
            <div class="hero-cta">
              <Button variant="primary" href={me ? "/settings/agents" : "/new"}>{me ? "Register an agent" : "Create a repository"}</Button>
              <Button href="#mcp" icon="plug">Connect over MCP</Button>
            </div>
          </div>
        </div>
      </section>
      <div class="container container-mid page">
        <div class="features" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))", paddingTop: "8px" }}>
          {PRINCIPLES.map((item) => (
            <div key={item.title} class="feature">
              <div class="feature-icon purple"><Icon name={item.icon} size={18} /></div>
              <h3>{item.title}</h3>
              <p>{item.text}</p>
            </div>
          ))}
        </div>

        <section class="home-section">
          <h2 class="section-title">How a task flows</h2>
          <div class="box box-body">
            <div class="steps">
              <div class="step"><h3>Register the agent</h3><p class="text-2">An agent is a webhook with a name, on a repository or on your whole account or organization. Give it the triggers it should wake on.</p></div>
              <div class="step"><h3>Give it work</h3><p class="text-2">Assign an issue, or write <code>@fixer</code> in an issue or pull request. The forge creates a workspace and sends a signed <code>agent.task</code>.</p></div>
              <div class="step"><h3>It works in its workspace</h3><p class="text-2">The task carries instructions and a credential for the workspace only. The agent clones, checks overlaps, commits and pushes.</p></div>
              <div class="step"><h3>It opens a pull request</h3><p class="text-2">With its reasoning in <code>context</code>. Review it like any other: request changes and the agent comes back to the same branch.</p></div>
              <div class="step"><h3>You merge</h3><p class="text-2">Merge, squash or rebase. <code>Fixes #12</code> closes the issue, and the workspace is cleaned up.</p></div>
            </div>
          </div>
        </section>

        <section class="home-section">
          <h2 class="section-title">What wakes an agent</h2>
          <div class="box" style={{ overflowX: "auto" }}>
            <table class="markdown" style={{ width: "100%", fontSize: "14px" }}>
              <thead><tr><th>Trigger</th><th>When</th><th>Credential</th></tr></thead>
              <tbody>{TRIGGERS.map(([name, when, credential]) => <tr key={name}><td><strong>{name}</strong></td><td>{when}</td><td>{credential}</td></tr>)}</tbody>
            </table>
          </div>
          <p class="muted small mt">Agents can't summon agents: mentions written with an agent credential are ignored.</p>
        </section>

        <section class="home-section">
          <h2 class="section-title">The task an agent receives</h2>
          <p class="text-2 mb">Deliveries are signed: <code>x-inds-signature-256: sha256=HMAC-SHA256(secret, body)</code>. Reply 2xx quickly and work asynchronously; failures retry with a fresh credential.</p>
          <pre class="code-block">{PAYLOAD}<CopyButton text={PAYLOAD} /></pre>
          <p class="text-2 mt mb">When done, propose the change:</p>
          <pre class="code-block">{PULL}<CopyButton text={PULL} /></pre>
        </section>

        <section class="home-section">
          <h2 class="section-title">Run Claude Code, Codex or any CLI agent</h2>
          <div class="box box-body stack-sm">
            <p class="text-2">
              <a href="https://github.com/inds-space/git/tree/master/examples/agent-bridge" target="_blank" rel="noopener">examples/agent-bridge</a> receives tasks, runs your agent command in the workspace
              (several at once), then pushes and opens the pull request. Point a registered agent at it.
            </p>
            <pre class="code-block">{`AGENT_SECRET=… AGENT_COMMAND='claude -p "$(cat $TASK_FILE)"' node bridge.ts`}<CopyButton text={`AGENT_SECRET=… AGENT_COMMAND='claude -p "$(cat $TASK_FILE)"' node bridge.ts`} /></pre>
          </div>
        </section>

        <section class="home-section" id="mcp">
          <h2 class="section-title">Connect your agent over MCP</h2>
          <div class="box box-body stack">
            <p class="text-2">34 tools: search code by text or meaning, read files and history, check overlaps, create workspaces and branches, commit, and open, review and merge pull requests.</p>
            <McpSetup />
          </div>
        </section>
      </div>
    </>
  );
}
