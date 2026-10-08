// Conversation pieces shared by issues, discussions and pull requests.

import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { api } from "../lib/api";
import type { MarkdownContext } from "../lib/markdown";
import { signIn, useMe } from "../lib/session";
import type { Comment } from "../lib/types";
import { Avatar, Badge, Button, cx, Markdown, MarkdownEditor, MenuItem, Popover, Time, toastError, useConfirm } from "./core";
import { Icon, type IconName } from "./icons";

export function AuthorLink({ name, agent }: { name: string; agent?: boolean }) {
  if (agent) return <span class="agent-pill"><Icon name="bot" size={12} />{name}</span>;
  return <a class="link-plain" href={`/${encodeURIComponent(name)}`}><strong>{name}</strong></a>;
}

export function CommentCard({ comment, action = "commented", isAuthor, isAgent, canEdit, canDelete, onSave, onDelete, mdCtx, children, anchor }: {
  comment: Pick<Comment, "author_name" | "body" | "created_at" | "updated_at"> & { id?: number };
  action?: ComponentChildren;
  isAuthor?: boolean;
  isAgent?: boolean;
  canEdit?: boolean;
  canDelete?: boolean;
  onSave?: (body: string) => Promise<void>;
  onDelete?: () => Promise<void>;
  mdCtx: MarkdownContext;
  children?: ComponentChildren;
  anchor?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  const edited = comment.updated_at && comment.updated_at !== comment.created_at;

  const save = async () => {
    if (!onSave) return;
    setBusy(true);
    try {
      await onSave(draft);
      setEditing(false);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!onDelete) return;
    if (!(await confirm({ title: "Delete this comment?", body: <p>This can't be undone.</p>, action: "Delete" }))) return;
    try {
      await onDelete();
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <div class="comment" id={anchor}>
      {confirmDialog}
      {isAgent ? <span class="avatar" style={{ width: "40px", height: "40px", background: "var(--purple-soft)", color: "var(--purple)" }}><Icon name="bot" size={20} /></span> : <Avatar name={comment.author_name} size={40} />}
      <div class={cx("comment-box", isAgent ? "is-agent" : isAuthor && "is-author")}>
        <div class="comment-head">
          <div class="grow">
            <AuthorLink name={comment.author_name} agent={isAgent} />
            <span>{action}</span>
            <a class="link-muted" href={anchor ? `#${anchor}` : undefined}><Time value={comment.created_at} /></a>
            {edited && <span class="muted" title={`Edited ${comment.updated_at}`}>· edited</span>}
          </div>
          {isAuthor && <Badge>Author</Badge>}
          {(canEdit || canDelete) && !editing && (
            <Popover
              align="right"
              trigger={({ toggle, open }) => <Button size="sm" variant="ghost" icon="more" aria-label="Comment actions" aria-expanded={open} onClick={toggle} />}
            >
              {(close) => (
                <div onClick={close}>
                  {canEdit && <MenuItem icon="pencil" onClick={() => { setDraft(comment.body); setEditing(true); }}>Edit</MenuItem>}
                  <MenuItem icon="copy" onClick={() => void navigator.clipboard.writeText(location.href.split("#")[0] + (anchor ? `#${anchor}` : ""))}>Copy link</MenuItem>
                  {canDelete && <MenuItem icon="trash" danger onClick={remove}>Delete</MenuItem>}
                </div>
              )}
            </Popover>
          )}
        </div>
        <div class="comment-body">
          {editing ? (
            <div class="stack-sm">
              <MarkdownEditor value={draft} onInput={setDraft} ctx={mdCtx} autoFocus onSubmit={save} />
              <div class="form-actions">
                <Button onClick={() => setEditing(false)}>Cancel</Button>
                <Button variant="primary" busy={busy} onClick={save}>Save</Button>
              </div>
            </div>
          ) : comment.body.trim() ? (
            <Markdown source={comment.body} ctx={mdCtx} breaks />
          ) : (
            <p class="muted"><em>No description provided.</em></p>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}

export function TimelineEvent({ icon, tone, children }: { icon: IconName; tone?: "good" | "bad" | "merged" | "agent"; children: ComponentChildren }) {
  return (
    <div class="event">
      <span class={cx("event-icon", tone)}><Icon name={icon} size={14} /></span>
      <span>{children}</span>
    </div>
  );
}

/** "Add a comment" box at the end of a conversation. */
export function Composer({ path, mdCtx, onPosted, extraActions, disabled, disabledReason }: {
  path: string;
  mdCtx: MarkdownContext;
  onPosted: () => void;
  extraActions?: (body: string, reset: () => void) => ComponentChildren;
  disabled?: boolean;
  disabledReason?: string;
}) {
  const me = useMe();
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  if (!me) {
    return (
      <div class="composer">
        <div class="comment-box" style={{ padding: "16px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
          <span class="text-2">Sign in to join the conversation.</span>
          <Button variant="primary" onClick={() => signIn()}>Sign in to comment</Button>
        </div>
      </div>
    );
  }
  if (disabled) return <div class="composer"><div class="comment-box muted" style={{ padding: "16px" }}>{disabledReason}</div></div>;

  const post = async () => {
    if (!body.trim()) return;
    setBusy(true);
    try {
      await api(path, { body: { body } });
      setBody("");
      onPosted();
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="composer">
      <Avatar name={me.username ?? me.name} src={me.image} size={40} />
      <div class="comment-box">
        <h3 style={{ fontSize: "14px" }}>Add a comment</h3>
        <MarkdownEditor value={body} onInput={setBody} ctx={mdCtx} onSubmit={post} />
        <div class="form-actions">
          <span class="muted small" style={{ marginRight: "auto" }}><Icon name="info" size={12} /> Markdown supported · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> to post</span>
          {extraActions?.(body, () => setBody(""))}
          <Button variant="primary" busy={busy} disabled={!body.trim()} onClick={post}>Comment</Button>
        </div>
      </div>
    </div>
  );
}
