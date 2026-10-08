// Webhook and agent management, shared by repository and owner settings.

import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { api, useApi } from "../lib/api";
import type { Delivery, Hook } from "../lib/types";
import { Badge, Button, cx, Dialog, Empty, ErrorState, Field, Notice, Skeleton, Time, toast, toastError, useConfirm } from "./core";
import { Icon } from "./icons";

export const WEBHOOK_EVENTS = ["push", "repository", "pull_request", "pull_request_review", "pull_request_comment", "issue", "issue_comment", "discussion", "discussion_comment", "release", "star", "workspace"];
export const AGENT_TRIGGERS: Array<{ value: string; label: string; help: string }> = [
  { value: "assigned", label: "Assigned an issue", help: "Gets a new workspace and works on the issue." },
  { value: "mentioned", label: "@mentioned", help: "In an issue (new workspace) or a pull request (its branch)." },
  { value: "review_requested", label: "Asked to review", help: "Read-only access to review a pull request." },
  { value: "changes_requested", label: "Changes requested on its pull request", help: "Push access to that pull request's branch." },
  { value: "pull_request_opened", label: "Every new pull request", help: "Review everything automatically." },
];

export function SecretOnce({ label, value, children }: { label: string; value: string; children?: ComponentChildren }) {
  return (
    <div class="secret-once">
      <strong class="warn row-flex"><Icon name="key" />{label}</strong>
      <div class="input-group">
        <code class="grow">{value}</code>
      </div>
      <div class="row-flex">
        <Button size="sm" icon="copy" onClick={() => navigator.clipboard.writeText(value).then(() => toast("Copied"), () => toast("Copy failed", "error"))}>Copy</Button>
        <span class="muted small">You won't see it again.</span>
      </div>
      {children}
    </div>
  );
}

function Deliveries({ path }: { path: string }) {
  const deliveries = useApi<{ deliveries: Delivery[] }>(path);
  const [open, setOpen] = useState<string | null>(null);
  if (deliveries.error) return <ErrorState error={deliveries.error} />;
  if (!deliveries.data) return <Skeleton rows={3} />;
  if (!deliveries.data.deliveries.length) return <p class="muted small" style={{ padding: "12px 16px" }}>No deliveries yet.</p>;
  return (
    <ul class="list">
      {deliveries.data.deliveries.map((delivery) => {
        const ok = delivery.status === "delivered";
        return (
          <li key={delivery.id}>
            <button type="button" class="list-item" style={{ width: "100%", border: 0, borderTop: "1px solid var(--border)", background: "none", textAlign: "left", cursor: "pointer", alignItems: "center" }} onClick={() => setOpen(open === delivery.id ? null : delivery.id)}>
              <Icon name={ok ? "check" : delivery.status === "pending" ? "clock" : "alert"} class={ok ? "delivery-ok" : delivery.status === "pending" ? "muted" : "delivery-bad"} />
              <span class="mono small grow truncate">{delivery.event}</span>
              <span class="muted small">{delivery.response_status ?? "—"}</span>
              <span class="muted small">{delivery.attempts} {delivery.attempts === 1 ? "attempt" : "attempts"}</span>
              <span class="muted small"><Time value={delivery.created_at} /></span>
            </button>
            {open === delivery.id && (
              <div style={{ padding: "0 16px 12px" }}>
                <dl class="kv">
                  <dt>Delivery</dt><dd class="mono small">{delivery.id}</dd>
                  <dt>Status</dt><dd>{delivery.status}{delivery.next_attempt_at && <> · retries <Time value={delivery.next_attempt_at} /></>}</dd>
                </dl>
                {delivery.response_body && <pre class="code-block small" style={{ marginTop: "8px", maxHeight: "200px", overflow: "auto" }}>{delivery.response_body}</pre>}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function HookManager({ base, kind, title: heading, description }: { base: string; kind: "webhook" | "agent"; title: string; description: ComponentChildren }) {
  const hooks = useApi<{ hooks: Hook[] }>(base);
  const [creating, setCreating] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ name: string; secret: string } | null>(null);
  const [confirm, confirmDialog] = useConfirm();
  const list = (hooks.data?.hooks ?? []).filter((hook) => hook.kind === kind);

  const toggle = async (hook: Hook) => {
    try {
      await api(`${base}/${hook.id}`, { method: "PATCH", body: { active: !hook.active } });
      hooks.reload();
    } catch (error) {
      toastError(error);
    }
  };
  const remove = async (hook: Hook) => {
    if (!(await confirm({ title: `Remove ${hook.name ?? hook.url}?`, body: <p>{kind === "agent" ? "The agent stops receiving tasks. Open work stays." : "Events stop being delivered."}</p>, action: "Remove" }))) return;
    try {
      await api(`${base}/${hook.id}`, { method: "DELETE" });
      hooks.reload();
    } catch (error) {
      toastError(error);
    }
  };
  const ping = async (hook: Hook) => {
    try {
      await api(`${base}/${hook.id}/ping`, { method: "POST" });
      toast("Ping sent");
      setExpanded(hook.id);
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <section class="settings-section">
      {confirmDialog}
      <h2 class="spread">{heading}<Button size="sm" variant="primary" icon="plus" onClick={() => setCreating(true)}>{kind === "agent" ? "Register agent" : "Add webhook"}</Button></h2>
      <p>{description}</p>
      {secret && (
        <div class="mb">
          <SecretOnce label={`Signing secret for ${secret.name}`} value={secret.secret}>
            <p class="small text-2">Verify each delivery: <code>x-inds-signature-256</code> is <code>sha256=</code> + HMAC-SHA256 of the raw body with this secret.</p>
            <Button size="sm" variant="ghost" onClick={() => setSecret(null)}>Done</Button>
          </SecretOnce>
        </div>
      )}
      <ErrorState error={hooks.error} retry={hooks.reload} />
      {hooks.loading && !hooks.data ? <div class="box"><Skeleton rows={3} /></div> : list.length ? (
        <ul class="list box">
          {list.map((hook) => (
            <li key={hook.id}>
              <div class="list-item list-item-static" style={{ alignItems: "center" }}>
                <Icon name={kind === "agent" ? "bot" : "webhook"} class={cx("list-icon", hook.active ? (kind === "agent" ? "purple" : "good") : "muted")} />
                <div class="list-main">
                  <div class="row-flex wrap">
                    {hook.name && <strong>{hook.name}</strong>}
                    <span class={cx("mono small truncate", hook.name && "muted")} style={{ maxWidth: "420px" }}>{hook.url}</span>
                    {!hook.active && <Badge kind="muted">Paused</Badge>}
                  </div>
                  <div class="list-meta">{hook.events.includes("*") ? "All events" : hook.events.join(", ")}</div>
                </div>
                <div class="row-flex">
                  <Button size="sm" variant="ghost" onClick={() => setExpanded(expanded === hook.id ? null : hook.id)}>Deliveries</Button>
                  <Button size="sm" variant="ghost" onClick={() => ping(hook)}>Ping</Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle(hook)}>{hook.active ? "Pause" : "Resume"}</Button>
                  <Button size="sm" variant="ghost" icon="trash" aria-label="Remove" onClick={() => remove(hook)} />
                </div>
              </div>
              {expanded === hook.id && <div style={{ borderTop: "1px solid var(--border)", background: "var(--bg-2)" }}><Deliveries path={`${base}/${hook.id}/deliveries`} /></div>}
            </li>
          ))}
        </ul>
      ) : hooks.data && (
        <div class="box"><Empty icon={kind === "agent" ? "bot" : "webhook"} title={kind === "agent" ? "No agents registered" : "No webhooks"} /></div>
      )}
      <HookDialog
        open={creating}
        kind={kind}
        base={base}
        onClose={() => setCreating(false)}
        onCreated={(hook, value) => { setCreating(false); setSecret({ name: hook.name ?? hook.url, secret: value }); hooks.reload(); }}
      />
    </section>
  );
}

function HookDialog({ open, kind, base, onClose, onCreated }: { open: boolean; kind: "webhook" | "agent"; base: string; onClose: () => void; onCreated: (hook: Hook, secret: string) => void }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [allEvents, setAllEvents] = useState(true);
  const [events, setEvents] = useState<string[]>(kind === "agent" ? ["assigned", "mentioned", "review_requested", "changes_requested"] : ["push", "pull_request"]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggleEvent = (event: string) => setEvents((list) => list.includes(event) ? list.filter((item) => item !== event) : [...list, event]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body = kind === "agent"
        ? { kind, name: name.trim(), url: url.trim(), events }
        : { kind, url: url.trim(), events: allEvents ? ["*"] : events };
      const result = await api<{ hook: Hook; secret: string }>(base, { body });
      setName("");
      setUrl("");
      onCreated(result.hook, result.secret);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={kind === "agent" ? "Register an agent" : "Add a webhook"}
      wide
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!url.trim() || (kind === "agent" && !name.trim()) || (!allEvents || kind === "agent" ? !events.length : false)} onClick={submit}>{kind === "agent" ? "Register agent" : "Add webhook"}</Button></>}
    >
      {kind === "agent" && (
        <Field label="Name" hint="People assign and @mention the agent by this name. Lowercase letters, digits and dashes.">
          <input class="input input-mono" value={name} onInput={(event) => setName(event.currentTarget.value.toLowerCase())} placeholder="fixer" maxLength={39} autoFocus />
        </Field>
      )}
      <Field label={kind === "agent" ? "Task URL" : "Payload URL"} hint={kind === "agent" ? "Receives signed agent.task deliveries (POST, JSON) with instructions and a short-lived credential." : "Receives signed JSON events (POST)."}>
        <input class="input input-mono" type="url" value={url} onInput={(event) => setUrl(event.currentTarget.value)} placeholder="https://agents.example.com/tasks" autoFocus={kind !== "agent"} />
      </Field>
      {kind === "agent" ? (
        <fieldset class="choices">
          <legend>Wake the agent when it's…</legend>
          {AGENT_TRIGGERS.map((trigger) => (
            <label key={trigger.value} class="choice" style={{ padding: "8px 12px" }}>
              <input type="checkbox" checked={events.includes(trigger.value)} onChange={() => toggleEvent(trigger.value)} />
              <span>{trigger.label}<small>{trigger.help}</small></span>
            </label>
          ))}
        </fieldset>
      ) : (
        <fieldset class="stack-sm">
          <legend>Events</legend>
          <label class="check"><input type="radio" checked={allEvents} onChange={() => setAllEvents(true)} /><span>Everything</span></label>
          <label class="check"><input type="radio" checked={!allEvents} onChange={() => setAllEvents(false)} /><span>Only selected events</span></label>
          {!allEvents && (
            <div class="row-flex wrap" style={{ paddingLeft: "26px" }}>
              {WEBHOOK_EVENTS.map((event) => (
                <label key={event} class="check small" style={{ width: "200px" }}>
                  <input type="checkbox" checked={events.includes(event)} onChange={() => toggleEvent(event)} />
                  <span class="mono">{event}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
      )}
      <Notice kind="info">A signing secret is generated and shown once after saving.</Notice>
      {error && <Notice kind="error">{error}</Notice>}
    </Dialog>
  );
}
