import { useEffect, useState } from "preact/hooks";
import { api, ApiError, useApi } from "../lib/api";
import { plural, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import { ownerChoices, useMe } from "../lib/session";
import type { Permission, RepoInfo } from "../lib/types";
import { Avatar, Badge, Button, Empty, ErrorState, Field, Notice, Skeleton, Time, toast, toastError, useConfirm } from "../ui/core";
import { HookManager, SecretOnce } from "../ui/hooks";
import { Icon, type IconName } from "../ui/icons";

const SECTIONS: Array<{ id: string; label: string; icon: IconName; group?: string }> = [
  { id: "general", label: "General", icon: "settings" },
  { id: "collaborators", label: "Collaborators", icon: "users", group: "Access" },
  { id: "keys", label: "Deploy keys", icon: "key" },
  { id: "agents", label: "Agents", icon: "bot", group: "Automation" },
  { id: "hooks", label: "Webhooks", icon: "webhook" },
  { id: "search", label: "Code search", icon: "search" },
];

export function RepoSettings({ section }: { section: string }) {
  const ctx = useRepo();
  useEffect(() => title(`Settings · ${ctx.owner}/${ctx.name}`), []);
  if (ctx.info.permission !== "admin") return <ErrorState error={new ApiError(403, "You need admin access to change settings.")} />;
  return (
    <div class="settings">
      <nav class="settings-nav" aria-label="Settings">
        {SECTIONS.map((item) => (
          <>
            {item.group && <div class="settings-group">{item.group}</div>}
            <a key={item.id} href={`${ctx.base}/settings${item.id === "general" ? "" : "/" + item.id}`} aria-current={section === item.id ? "page" : undefined}><Icon name={item.icon} />{item.label}</a>
          </>
        ))}
      </nav>
      <div>
        {section === "general" && <General />}
        {section === "collaborators" && <Collaborators />}
        {section === "keys" && <DeployKeys />}
        {section === "agents" && (
          <HookManager
            base={ctx.api("/hooks")}
            kind="agent"
            title="Agents"
            description={<>Agents receive <code>agent.task</code> deliveries when they're assigned, mentioned or asked to review, with a credential scoped to a fresh workspace. Agents registered on <a href="/settings/agents">your account or organization</a> also work here.</>}
          />
        )}
        {section === "hooks" && (
          <HookManager base={ctx.api("/hooks")} kind="webhook" title="Webhooks" description="Send signed JSON events to other services when things happen in this repository. Failed deliveries retry for six hours." />
        )}
        {section === "search" && <SearchIndex />}
      </div>
    </div>
  );
}

function General() {
  const ctx = useRepo();
  const me = useMe();
  const repo = ctx.info.repository;
  const [name, setName] = useState(repo.name);
  const [description, setDescription] = useState(repo.description);
  const [defaultBranch, setDefaultBranch] = useState(repo.default_branch);
  const [busy, setBusy] = useState<string | null>(null);
  const [transferTo, setTransferTo] = useState("");
  const [confirm, confirmDialog] = useConfirm();
  const archived = !!repo.archived;

  const patch = async (key: string, body: Record<string, unknown>, done?: string) => {
    setBusy(key);
    try {
      const result = await api<{ repository: RepoInfo["repository"] }>(ctx.api(), { method: "PATCH", body });
      if (done) toast(done);
      if (result.repository.owner_slug !== repo.owner_slug || result.repository.name !== repo.name) {
        navigate(`/${result.repository.owner_slug}/${result.repository.name}/settings`, { replace: true });
      }
      ctx.reload();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(null);
    }
  };

  const choices = me ? ownerChoices(me).filter((choice) => choice.slug.toLowerCase() !== repo.owner_slug.toLowerCase()) : [];

  return (
    <>
      {confirmDialog}
      <section class="settings-section">
        <h2>General</h2>
        <div class="form">
          <Field label="Repository name" hint="The old name keeps redirecting, including for Git remotes.">
            <div class="input-group">
              <input class="input" value={name} onInput={(event) => setName(event.currentTarget.value)} disabled={archived} />
              <Button busy={busy === "name"} disabled={archived || !name.trim() || name === repo.name} onClick={() => patch("name", { name: name.trim() }, "Renamed")}>Rename</Button>
            </div>
          </Field>
          <Field label="Description">
            <div class="input-group">
              <input class="input" value={description} maxLength={350} onInput={(event) => setDescription(event.currentTarget.value)} disabled={archived} />
              <Button busy={busy === "description"} disabled={archived || description === repo.description} onClick={() => patch("description", { description }, "Saved")}>Save</Button>
            </div>
          </Field>
          <Field label="Default branch" hint="What people see first and clone by default, and where pull requests target.">
            <div class="input-group">
              <select class="input" value={defaultBranch} onChange={(event) => setDefaultBranch(event.currentTarget.value)} disabled={archived || !ctx.branches.data?.branches.length}>
                {(ctx.branches.data?.branches ?? [{ name: repo.default_branch }]).map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}
              </select>
              <Button busy={busy === "branch"} disabled={archived || defaultBranch === repo.default_branch} onClick={() => patch("branch", { defaultBranch }, "Default branch updated")}>Update</Button>
            </div>
          </Field>
        </div>
      </section>

      <section class="settings-section">
        <h2>Danger zone</h2>
        <ul class="list box danger">
          <li>
            <div class="list-item list-item-static">
              <div class="list-main">
                <strong>Change visibility</strong>
                <p class="muted small">This repository is {repo.visibility}. {repo.visibility === "public" ? "Making it private hides it from everyone without access." : "Making it public lets anyone see and clone it."}</p>
              </div>
              <Button variant="outline-danger" busy={busy === "visibility"} disabled={archived} onClick={async () => {
                const next = repo.visibility === "public" ? "private" : "public";
                if (await confirm({ title: `Make ${repo.name} ${next}?`, body: <p>{next === "public" ? "Everyone will be able to see its code, issues and pull requests." : "Stars and forks by people without access stop showing it."}</p>, action: `Make ${next}` })) patch("visibility", { visibility: next }, `Now ${next}`);
              }}>Make {repo.visibility === "public" ? "private" : "public"}</Button>
            </div>
          </li>
          {choices.length > 0 && (
            <li>
              <div class="list-item list-item-static">
                <div class="list-main">
                  <strong>Transfer ownership</strong>
                  <p class="muted small">Move it to another account or organization you administer. Links and remotes redirect.</p>
                </div>
                <div class="row-flex">
                  <select class="input input-sm" style={{ width: "auto" }} value={transferTo} onChange={(event) => setTransferTo(event.currentTarget.value)} disabled={archived}>
                    <option value="">Choose…</option>
                    {choices.map((choice) => <option key={choice.slug} value={choice.slug}>{choice.label}</option>)}
                  </select>
                  <Button variant="outline-danger" disabled={!transferTo || archived} busy={busy === "transfer"} onClick={async () => {
                    const target = choices.find((choice) => choice.slug === transferTo)!;
                    if (await confirm({ title: `Transfer to ${target.slug}?`, body: <p>{repo.owner_slug}/{repo.name} becomes {target.slug}/{repo.name}.</p>, action: "Transfer", typed: repo.name })) patch("transfer", { owner: target.slug, ownerType: target.type }, "Transferred");
                  }}>Transfer</Button>
                </div>
              </div>
            </li>
          )}
          <li>
            <div class="list-item list-item-static">
              <div class="list-main">
                <strong>{archived ? "Unarchive this repository" : "Archive this repository"}</strong>
                <p class="muted small">{archived ? "Make it writable again." : "Make it read-only: no pushes, issues, comments or merges."}</p>
              </div>
              <Button variant="outline-danger" busy={busy === "archive"} onClick={async () => {
                if (await confirm({ title: archived ? "Unarchive?" : "Archive this repository?", body: <p>{archived ? "Pushes and conversations are allowed again." : "You can unarchive it later."}</p>, action: archived ? "Unarchive" : "Archive" })) patch("archive", { archived: !archived }, archived ? "Unarchived" : "Archived");
              }}>{archived ? "Unarchive" : "Archive"}</Button>
            </div>
          </li>
          <li>
            <div class="list-item list-item-static">
              <div class="list-main">
                <strong>Delete this repository</strong>
                <p class="muted small">Deletes the code, history, issues, pull requests, releases and agent workspaces. This can't be undone.</p>
              </div>
              <Button variant="danger" onClick={async () => {
                const full = `${repo.owner_slug}/${repo.name}`;
                if (!(await confirm({ title: `Delete ${full}?`, body: <Notice kind="error">Everything in this repository is permanently deleted.</Notice>, action: "Delete forever", typed: full }))) return;
                try {
                  await api(ctx.api(), { method: "DELETE", body: { confirm: full } });
                  toast(`Deleted ${full}`);
                  navigate("/");
                } catch (error) {
                  toastError(error);
                }
              }}>Delete</Button>
            </div>
          </li>
        </ul>
      </section>
    </>
  );
}

interface Collaborator {
  id: string;
  username: string | null;
  name: string | null;
  avatar_url: string | null;
  permission: Permission;
}

const PERMISSION_HELP: Record<Permission, string> = {
  read: "Read: clone, open issues and comment",
  write: "Write: push, merge, manage issues and assign agents",
  admin: "Admin: everything, including settings and deletion",
};

function Collaborators() {
  const ctx = useRepo();
  const people = useApi<{ collaborators: Collaborator[] }>(ctx.api("/collaborators"));
  const [username, setUsername] = useState("");
  const [permission, setPermission] = useState<Permission>("write");
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();

  const add = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    try {
      await api(ctx.api(`/collaborators/${encodeURIComponent(username.trim().replace(/^@/, ""))}`), { method: "PUT", body: { permission } });
      toast(`Added ${username.trim()}`);
      setUsername("");
      people.reload();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  const change = async (person: Collaborator, next: Permission) => {
    try {
      await api(ctx.api(`/collaborators/${encodeURIComponent(person.username ?? person.id)}`), { method: "PUT", body: { permission: next } });
      people.reload();
    } catch (error) {
      toastError(error);
    }
  };
  const remove = async (person: Collaborator) => {
    if (!(await confirm({ title: `Remove ${person.username ?? person.name}?`, body: <p>They lose access granted on this repository.</p>, action: "Remove" }))) return;
    try {
      await api(ctx.api(`/collaborators/${encodeURIComponent(person.username ?? person.id)}`), { method: "DELETE" });
      people.reload();
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <section class="settings-section">
      {confirmDialog}
      <h2>Collaborators</h2>
      <p>{ctx.info.repository.owner_type === "org" ? `Members of ${ctx.owner} get access through the organization. ` : ""}Add people by their IND's Space username.</p>
      <form class="box box-body row-flex wrap mb" onSubmit={add}>
        <div class="search-input grow" style={{ minWidth: "200px" }}>
          <Icon name="user" />
          <input class="input" value={username} onInput={(event) => setUsername(event.currentTarget.value)} placeholder="username" aria-label="Username" />
        </div>
        <select class="input" style={{ width: "auto" }} value={permission} onChange={(event) => setPermission(event.currentTarget.value as Permission)} aria-label="Permission">
          <option value="read">Read</option>
          <option value="write">Write</option>
          <option value="admin">Admin</option>
        </select>
        <Button type="submit" variant="primary" busy={busy} disabled={!username.trim()}>Add collaborator</Button>
        <p class="muted small" style={{ width: "100%" }}>{PERMISSION_HELP[permission]}</p>
      </form>
      <ErrorState error={people.error} retry={people.reload} />
      {!people.data ? (!people.error && <div class="box"><Skeleton rows={3} /></div>) : people.data.collaborators.length ? (
        <ul class="list box">
          {people.data.collaborators.map((person) => (
            <li key={person.id}>
              <div class="list-item list-item-static" style={{ alignItems: "center" }}>
                <Avatar name={person.username ?? person.name ?? "?"} src={person.avatar_url} size={32} />
                <div class="list-main">
                  <strong>{person.username ?? person.id}</strong>
                  {person.name && <div class="muted small">{person.name}</div>}
                </div>
                <select class="input input-sm" style={{ width: "auto" }} value={person.permission} onChange={(event) => change(person, event.currentTarget.value as Permission)} aria-label="Permission">
                  <option value="read">Read</option>
                  <option value="write">Write</option>
                  <option value="admin">Admin</option>
                </select>
                <Button size="sm" variant="ghost" icon="trash" aria-label="Remove" onClick={() => remove(person)} />
              </div>
            </li>
          ))}
        </ul>
      ) : <div class="box"><Empty icon="users" title="No collaborators yet" /></div>}
    </section>
  );
}

interface DeployKey {
  id: string;
  title: string;
  permission: "read" | "write";
  createdAt: string;
  lastUsedAt: string | null;
}

function DeployKeys() {
  const ctx = useRepo();
  const keys = useApi<{ keys: DeployKey[] }>(ctx.api("/keys"));
  const [keyTitle, setKeyTitle] = useState("");
  const [permission, setPermission] = useState<"read" | "write">("read");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ title: string; token: string } | null>(null);
  const [confirm, confirmDialog] = useConfirm();

  const create = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    try {
      const result = await api<{ key: DeployKey; token: string }>(ctx.api("/keys"), { body: { title: keyTitle.trim(), permission } });
      setCreated({ title: result.key.title, token: result.token });
      setKeyTitle("");
      keys.reload();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (key: DeployKey) => {
    if (!(await confirm({ title: `Delete ${key.title}?`, body: <p>Anything using this key can no longer clone or push.</p>, action: "Delete key" }))) return;
    try {
      await api(ctx.api(`/keys/${key.id}`), { method: "DELETE" });
      keys.reload();
    } catch (error) {
      toastError(error);
    }
  };
  const clone = ctx.info.cloneUrl.replace("https://", `https://deploy:TOKEN@`);

  return (
    <section class="settings-section">
      {confirmDialog}
      <h2>Deploy keys</h2>
      <p>Credentials for machines (CI, servers) that need this one repository over Git, not tied to a person.</p>
      {created && (
        <div class="mb">
          <SecretOnce label={`Deploy key “${created.title}”`} value={created.token}>
            <p class="small text-2">Clone with <code>{clone}</code> or use it as the password for any username.</p>
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>Done</Button>
          </SecretOnce>
        </div>
      )}
      <form class="box box-body row-flex wrap mb" onSubmit={create}>
        <input class="input grow" style={{ minWidth: "200px" }} value={keyTitle} onInput={(event) => setKeyTitle(event.currentTarget.value)} placeholder="Title, e.g. Production server" aria-label="Title" />
        <select class="input" style={{ width: "auto" }} value={permission} onChange={(event) => setPermission(event.currentTarget.value as "read" | "write")} aria-label="Access">
          <option value="read">Read-only</option>
          <option value="write">Read and write</option>
        </select>
        <Button type="submit" variant="primary" busy={busy} disabled={!keyTitle.trim()}>Add deploy key</Button>
      </form>
      <ErrorState error={keys.error} retry={keys.reload} />
      {!keys.data ? (!keys.error && <div class="box"><Skeleton rows={2} /></div>) : keys.data.keys.length ? (
        <ul class="list box">
          {keys.data.keys.map((key) => (
            <li key={key.id}>
              <div class="list-item list-item-static" style={{ alignItems: "center" }}>
                <Icon name="key" class="list-icon muted" />
                <div class="list-main">
                  <div class="row-flex"><strong>{key.title}</strong><Badge kind={key.permission === "write" ? "warn" : undefined}>{key.permission === "write" ? "Read/write" : "Read-only"}</Badge></div>
                  <div class="list-meta">Added <Time value={key.createdAt} /> · {key.lastUsedAt ? <>last used <Time value={key.lastUsedAt} /></> : "never used"}</div>
                </div>
                <Button size="sm" variant="ghost" icon="trash" aria-label="Delete key" onClick={() => remove(key)} />
              </div>
            </li>
          ))}
        </ul>
      ) : <div class="box"><Empty icon="key" title="No deploy keys" /></div>}
    </section>
  );
}

function SearchIndex() {
  const ctx = useRepo();
  const status = useApi<{ index: { status: string; indexed_sha?: string; updated_at?: string; error?: string | null }; files: number; chunks: number }>(ctx.api("/search/status"));
  const [busy, setBusy] = useState(false);
  const reindex = async () => {
    setBusy(true);
    try {
      await api(ctx.api("/search/reindex"), { method: "POST" });
      toast("Reindexing started");
      setTimeout(status.reload, 2000);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  const data = status.data;
  return (
    <section class="settings-section">
      <h2>Code search</h2>
      <p>The default branch is indexed after every push, for exact search and for meaning-based search used by agents.</p>
      <ErrorState error={status.error} retry={status.reload} />
      {!data ? (!status.error && <div class="box"><Skeleton rows={2} /></div>) : (
        <div class="box box-body stack">
          <dl class="kv">
            <dt>Status</dt><dd><Badge kind={data.index.status === "idle" ? (data.index.error ? "warn" : "good") : data.index.status === "indexing" ? "accent" : "muted"}>{data.index.status === "idle" ? "Up to date" : data.index.status === "indexing" ? "Indexing…" : "Not indexed yet"}</Badge></dd>
            <dt>Indexed</dt><dd>{plural(data.files, "file")} · {plural(data.chunks, "chunk")}</dd>
            {data.index.indexed_sha && <><dt>Commit</dt><dd><a class="sha" href={`${ctx.base}/commit/${data.index.indexed_sha}`}>{data.index.indexed_sha.slice(0, 12)}</a></dd></>}
            {data.index.updated_at && <><dt>Updated</dt><dd><Time value={data.index.updated_at} /></dd></>}
            {data.index.error && <><dt>Error</dt><dd class="bad">{data.index.error}</dd></>}
          </dl>
          <div><Button busy={busy} icon="history" onClick={reindex}>Rebuild index</Button></div>
        </div>
      )}
    </section>
  );
}
