import { useEffect, useState } from "preact/hooks";
import { api, useApi } from "../lib/api";
import { title } from "../lib/format";
import { setQuery, useLocation } from "../lib/router";
import { ownerChoices, signIn, useSession } from "../lib/session";
import type { GitKey, Permission } from "../lib/types";
import { Badge, Button, Empty, ErrorState, Field, Notice, Skeleton, Time, toast, toastError, useConfirm } from "../ui/core";
import { HookManager, SecretOnce } from "../ui/hooks";
import { Icon, type IconName } from "../ui/icons";
import { McpSetup, ORIGIN } from "../ui/mcp";

const SECTIONS: Array<{ id: string; label: string; icon: IconName }> = [
  { id: "tokens", label: "Git tokens", icon: "key" },
  { id: "agents", label: "Agents and webhooks", icon: "bot" },
  { id: "mcp", label: "Connect an agent (MCP)", icon: "plug" },
];

export function UserSettings({ section }: { section: string }) {
  const session = useSession();
  useEffect(() => title(SECTIONS.find((item) => item.id === section)?.label ?? "Settings"), [section]);
  if (session.status === "loading") return <div class="container page"><Skeleton rows={6} /></div>;
  if (session.status === "anonymous") {
    return (
      <div class="container container-narrow page">
        <Empty icon="lock" title="Sign in to manage your settings">
          <Button variant="primary" onClick={() => signIn()}>Sign in</Button>
        </Empty>
      </div>
    );
  }
  return (
    <div class="container page">
      <div class="page-head"><div><h1>Settings</h1><p>Git access, agents and integrations for {session.me.username ?? session.me.name}. Your profile and sign-in methods live in your <a href="https://internetfirewall.cloudflareaccess.com/" data-native>Cloudflare Access account</a>.</p></div></div>
      <div class="settings">
        <nav class="settings-nav" aria-label="Settings">
          {SECTIONS.map((item) => <a key={item.id} href={`/settings/${item.id}`} aria-current={section === item.id ? "page" : undefined}><Icon name={item.icon} />{item.label}</a>)}
        </nav>
        <div>
          {section === "tokens" && <Tokens />}
          {section === "agents" && <OwnerHooks />}
          {section === "mcp" && <Mcp />}
          {!SECTIONS.some((item) => item.id === section) && <Empty icon="search" title="Unknown settings page" />}
        </div>
      </div>
    </div>
  );
}

const AREAS: Array<{ value: string; label: string }> = [
  { value: "code", label: "Code (Git, files, branches)" },
  { value: "issues", label: "Issues" },
  { value: "pulls", label: "Pull requests" },
  { value: "discussions", label: "Discussions" },
  { value: "wiki", label: "Wiki" },
  { value: "releases", label: "Releases" },
  { value: "admin", label: "Repository administration" },
];

function Tokens() {
  const session = useSession();
  const username = session.status === "signed-in" ? session.me.username ?? "USERNAME" : "USERNAME";
  const keys = useApi<{ keys: GitKey[] }>("/api/auth/git-keys");
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(null);
  const [confirm, confirmDialog] = useConfirm();

  const revoke = async (key: GitKey) => {
    if (!(await confirm({ title: `Revoke ${key.name}?`, body: <p>Anything using this token stops working immediately.</p>, action: "Revoke" }))) return;
    try {
      await api(`/api/auth/git-keys/${encodeURIComponent(key.id)}`, { method: "DELETE" });
      toast("Token revoked");
      keys.reload();
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <section class="settings-section">
      {confirmDialog}
      <h2 class="spread">Git tokens {!creating && <Button size="sm" variant="primary" icon="plus" onClick={() => setCreating(true)}>Generate token</Button>}</h2>
      <p>Use a token as your password for HTTPS Git, as a Bearer token for the API and MCP, or give one to an agent. Limit it to what it needs.</p>
      {created && (
        <div class="mb">
          <SecretOnce label={`New token “${created.name}”`} value={created.key}>
            <p class="small text-2">Git asks for a username and password: enter <code>{username}</code> and this token. To skip the prompt:</p>
            <pre class="code-block small">{`git config --global credential.helper store\ngit clone ${ORIGIN}/OWNER/REPO.git`}</pre>
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>Done</Button>
          </SecretOnce>
        </div>
      )}
      {creating && <TokenForm onCancel={() => setCreating(false)} onCreated={(value) => { setCreated(value); setCreating(false); keys.reload(); }} />}
      <ErrorState error={keys.error} retry={keys.reload} />
      {!keys.data ? (!keys.error && <div class="box"><Skeleton rows={3} /></div>) : keys.data.keys.length ? (
        <ul class="list box">
          {keys.data.keys.map((key) => {
            const expired = key.expiresAt && new Date(key.expiresAt).getTime() < Date.now();
            return (
              <li key={key.id}>
                <div class="list-item list-item-static" style={{ alignItems: "center" }}>
                  <Icon name="key" class="list-icon muted" />
                  <div class="list-main">
                    <div class="row-flex wrap">
                      <strong>{key.name}</strong>
                      {key.start && <code class="muted">{key.start}…</code>}
                      <Badge kind={key.permission === "admin" ? "bad" : key.permission === "write" ? "warn" : undefined}>{key.permission}</Badge>
                      {expired && <Badge kind="bad">Expired</Badge>}
                    </div>
                    <div class="list-meta">
                      <span>{key.repositories ? key.repositories.join(", ") : "All repositories"}</span>
                      {key.scopes.length < AREAS.length && <span>{key.scopes.join(", ")}</span>}
                      <span>{key.lastRequest ? <>Last used <Time value={key.lastRequest} /></> : "Never used"}</span>
                      <span>{key.expiresAt ? <>{expired ? "Expired" : "Expires"} <Time value={key.expiresAt} /></> : "No expiry"}</span>
                    </div>
                  </div>
                  <Button size="sm" variant="outline-danger" onClick={() => revoke(key)}>Revoke</Button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : !creating && (
        <div class="box"><Empty icon="key" title="No tokens yet"><p>Generate one to push over HTTPS.</p><Button variant="primary" onClick={() => setCreating(true)}>Generate token</Button></Empty></div>
      )}
    </section>
  );
}

function TokenForm({ onCancel, onCreated }: { onCancel: () => void; onCreated: (value: { name: string; key: string }) => void }) {
  const [name, setName] = useState("");
  const [days, setDays] = useState(90);
  const [permission, setPermission] = useState<Permission>("write");
  const [allRepos, setAllRepos] = useState(true);
  const [repos, setRepos] = useState("");
  const [scopes, setScopes] = useState<string[]>(AREAS.filter((area) => area.value !== "admin").map((area) => area.value));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (value: string) => setScopes((list) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]));

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const repositories = allRepos ? undefined : repos.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
      const result = await api<{ key: string; name: string }>("/api/auth/git-keys", {
        body: { name: name.trim() || "Git access token", expiresIn: days * 86400, permission, repositories, scopes },
      });
      onCreated({ name: result.name, key: result.key });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the token");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="box box-body form mb" onSubmit={submit}>
      <div class="row-flex wrap" style={{ alignItems: "flex-end" }}>
        <div class="grow"><Field label="Name"><input class="input" value={name} onInput={(event) => setName(event.currentTarget.value)} placeholder="Laptop, CI, my agent…" autoFocus maxLength={80} /></Field></div>
        <Field label="Expires in">
          <select class="input" value={days} onChange={(event) => setDays(Number(event.currentTarget.value))}>
            <option value={1}>1 day</option>
            <option value={7}>7 days</option>
            <option value={30}>30 days</option>
            <option value={90}>90 days</option>
            <option value={365}>1 year</option>
          </select>
        </Field>
      </div>
      <fieldset class="choices">
        <legend>Access</legend>
        {(["read", "write", "admin"] as const).map((value) => (
          <label key={value} class="choice">
            <input type="radio" checked={permission === value} onChange={() => setPermission(value)} />
            <span>{value === "read" ? "Read" : value === "write" ? "Read and write" : "Admin"}<small>{value === "read" ? "Clone, fetch and read. Good for CI and review agents." : value === "write" ? "Also push, comment, open and merge pull requests." : "Also change settings, collaborators and webhooks."}</small></span>
          </label>
        ))}
      </fieldset>
      <fieldset class="stack-sm">
        <legend>Repositories</legend>
        <label class="check"><input type="radio" checked={allRepos} onChange={() => setAllRepos(true)} /><span>Every repository I can access</span></label>
        <label class="check"><input type="radio" checked={!allRepos} onChange={() => setAllRepos(false)} /><span>Only these repositories</span></label>
        {!allRepos && <input class="input input-mono" value={repos} onInput={(event) => setRepos(event.currentTarget.value)} placeholder="owner/repo, owner/other" aria-label="Repositories" />}
      </fieldset>
      <fieldset class="stack-sm">
        <legend>Areas</legend>
        <div class="row-flex wrap">
          {AREAS.map((area) => (
            <label key={area.value} class="check small" style={{ width: "240px" }}>
              <input type="checkbox" checked={scopes.includes(area.value)} onChange={() => toggle(area.value)} />
              <span>{area.label}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {error && <Notice kind="error">{error}</Notice>}
      <div class="form-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!scopes.length || (!allRepos && !repos.trim())}>Generate token</Button>
      </div>
    </form>
  );
}

function OwnerHooks() {
  const session = useSession();
  const { query } = useLocation();
  if (session.status !== "signed-in") return null;
  const choices = ownerChoices(session.me);
  const owner = choices.find((choice) => choice.slug === query.get("owner")) ?? choices[0];
  if (!owner) return <Notice kind="warn">Your account needs a username first.</Notice>;
  const base = `/api/owners/${encodeURIComponent(owner.slug)}/hooks`;
  return (
    <>
      {choices.length > 1 && (
        <div class="toolbar">
          <span class="muted small">Owner</span>
          <select class="input input-sm" style={{ width: "auto" }} value={owner.slug} onChange={(event) => setQuery({ owner: event.currentTarget.value })}>
            {choices.map((choice) => <option key={choice.slug} value={choice.slug}>{choice.label}{choice.type === "org" ? " (organization)" : ""}</option>)}
          </select>
        </div>
      )}
      <HookManager key={owner.slug + "agent"} base={base} kind="agent" title={`Agents for every ${owner.slug} repository`} description="Register an agent once and use it on all of these repositories: assign issues to it or @mention it anywhere." />
      <HookManager key={owner.slug + "webhook"} base={base} kind="webhook" title={`Webhooks for every ${owner.slug} repository`} description="Receive events from all repositories this owner has." />
    </>
  );
}

function Mcp() {
  return (
    <>
      <section class="settings-section">
        <h2>Connect an agent with MCP</h2>
        <p>The MCP server gives coding agents the whole platform: search code by text or meaning, read and blame files, check what others are changing, create branches and commits, and open, review and merge pull requests.</p>
        <div class="box box-body stack">
          <McpSetup />
          <dl class="kv">
            <dt>Server</dt><dd class="mono">{ORIGIN}/mcp</dd>
            <dt>Sign-in</dt><dd>OAuth with your Cloudflare Access account (scopes <code>git:read</code>, <code>git:write</code>)</dd>
            <dt>Docs for agents</dt><dd><a href="/llms.txt" data-native>{ORIGIN}/llms.txt</a></dd>
          </dl>
        </div>
      </section>
      <section class="settings-section">
        <h2>Let agents start work on their own</h2>
        <p>Register an agent's webhook on a repository or on your account. When it's assigned an issue or @mentioned, it receives a task with instructions and a short-lived credential for its own workspace. <a href="/docs/agents">How it works</a></p>
      </section>
    </>
  );
}
