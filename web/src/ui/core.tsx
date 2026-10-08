// Shared building blocks.

import type { ComponentChildren, JSX, RefObject } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiError } from "../lib/api";
import { fullDate, hue, initials, timeAgo } from "../lib/format";
import { loadHighlighter } from "../lib/highlight";
import { renderMarkdown, type MarkdownContext } from "../lib/markdown";
import { signIn } from "../lib/session";
import { Icon, type IconName } from "./icons";

export function cx(...names: Array<string | false | null | undefined>): string {
  return names.filter(Boolean).join(" ");
}

type ButtonProps = Omit<JSX.HTMLAttributes<HTMLButtonElement>, "icon" | "size"> & {
  variant?: "default" | "primary" | "danger" | "ghost" | "link" | "outline-danger";
  size?: "sm" | "md";
  icon?: IconName;
  busy?: boolean;
  href?: string;
  type?: "button" | "submit";
  disabled?: boolean;
  native?: boolean;
  download?: boolean | string;
  target?: string;
  rel?: string;
};

export function Button({ variant = "default", size = "md", icon, busy, href, children, class: className, disabled, native, download, ...rest }: ButtonProps) {
  const classes = cx("btn", `btn-${variant}`, size === "sm" && "btn-sm", busy && "is-busy", !children && "btn-icon", className as string);
  const content = (
    <>
      {busy ? <span class="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </>
  );
  if (href && !disabled) {
    return <a class={classes} href={href} data-native={native ? "" : undefined} download={download} {...(rest as JSX.HTMLAttributes<HTMLAnchorElement>)}>{content}</a>;
  }
  return <button type="button" class={classes} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>{content}</button>;
}

export function Spinner({ large }: { large?: boolean }) {
  return <span class={cx("spinner", large && "spinner-lg")} role="status" aria-label="Loading" />;
}

export function Loading({ label }: { label?: string }) {
  return (
    <div class="loading">
      <Spinner large />
      {label && <span class="muted">{label}</span>}
    </div>
  );
}

/** Placeholder rows while a list loads. */
export function Skeleton({ rows = 3, class: className }: { rows?: number; class?: string }) {
  return (
    <div class={cx("skeleton", className)} aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => <div key={i} class="skeleton-row" style={{ width: `${92 - ((i * 17) % 35)}%` }} />)}
    </div>
  );
}

export function ErrorState({ error, retry }: { error: ApiError | Error | null; retry?: () => void }) {
  if (!error) return null;
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 401) {
    return (
      <Empty icon="lock" title="Sign in to continue">
        <p>This page needs an IND's Space account.</p>
        <Button variant="primary" onClick={() => signIn()}>Sign in</Button>
      </Empty>
    );
  }
  if (status === 404) {
    return (
      <Empty icon="search" title="Not found">
        <p>It doesn't exist, or you don't have access to it.</p>
        <Button href="/">Go home</Button>
      </Empty>
    );
  }
  return (
    <Notice kind="error">
      {error.message}
      {retry && <Button variant="link" onClick={retry}>Try again</Button>}
    </Notice>
  );
}

export function Notice({ kind = "info", icon, children, class: className }: { kind?: "info" | "error" | "success" | "warn"; icon?: IconName; children: ComponentChildren; class?: string }) {
  const name: IconName = icon ?? (kind === "error" ? "alert" : kind === "success" ? "check" : kind === "warn" ? "alert" : "info");
  return (
    <div class={cx("notice", `notice-${kind}`, className)} role={kind === "error" ? "alert" : undefined}>
      <Icon name={name} />
      <div class="notice-body">{children}</div>
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: IconName; title: string; children?: ComponentChildren }) {
  return (
    <div class="empty">
      {icon && <div class="empty-icon"><Icon name={icon} size={22} /></div>}
      <h3>{title}</h3>
      {children}
    </div>
  );
}

export function Avatar({ name, src, size = 20, square }: { name: string; src?: string | null; size?: number; square?: boolean }) {
  const [failed, setFailed] = useState(false);
  const style = { width: `${size}px`, height: `${size}px`, fontSize: `${Math.max(9, Math.round(size * 0.4))}px` };
  if (src && !failed) {
    return <img class={cx("avatar", square && "avatar-square")} src={src} alt="" width={size} height={size} style={style} loading="lazy" referrerpolicy="no-referrer" onError={() => setFailed(true)} />;
  }
  const h = hue(name);
  return (
    <span class={cx("avatar", square && "avatar-square")} aria-hidden="true" style={{ ...style, background: `hsl(${h} 45% 28%)`, color: `hsl(${h} 90% 88%)` }}>
      {initials(name)}
    </span>
  );
}

export function Time({ value, prefix }: { value: string | number | null | undefined; prefix?: string }) {
  if (!value) return null;
  return <time datetime={String(value)} title={fullDate(value)}>{prefix}{timeAgo(value)}</time>;
}

export function Badge({ kind, icon, children, title: label }: { kind?: "good" | "bad" | "warn" | "accent" | "merged" | "muted"; icon?: IconName; children: ComponentChildren; title?: string }) {
  return (
    <span class={cx("badge", kind && `badge-${kind}`)} title={label}>
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

export function Counter({ value }: { value: number | undefined }) {
  if (value === undefined) return null;
  return <span class="counter">{value}</span>;
}

/** Large state pill for issues and pull requests. */
export function StatePill({ state, draft, kind }: { state: string; draft?: boolean; kind: "issue" | "pull" | "discussion" }) {
  if (kind === "pull") {
    if (state === "merged") return <span class="state state-merged"><Icon name="merge" />Merged</span>;
    if (state === "closed") return <span class="state state-closed"><Icon name="pullClosed" />Closed</span>;
    if (draft) return <span class="state state-draft"><Icon name="pullDraft" />Draft</span>;
    return <span class="state state-open"><Icon name="pull" />Open</span>;
  }
  if (state === "closed") return <span class={cx("state", kind === "issue" ? "state-done" : "state-closed")}><Icon name={kind === "issue" ? "issueClosed" : "discussion"} />Closed</span>;
  return <span class="state state-open"><Icon name={kind === "issue" ? "issue" : "discussion"} />Open</span>;
}

// Toasts

type Toast = { id: number; text: string; kind: "info" | "error" };
let toastId = 0;
const toastListeners = new Set<(toasts: Toast[]) => void>();
let toasts: Toast[] = [];

export function toast(text: string, kind: "info" | "error" = "info") {
  const item = { id: ++toastId, text, kind };
  toasts = [...toasts, item];
  for (const listener of toastListeners) listener(toasts);
  setTimeout(() => {
    toasts = toasts.filter((entry) => entry.id !== item.id);
    for (const listener of toastListeners) listener(toasts);
  }, kind === "error" ? 6000 : 3200);
}

export function toastError(error: unknown) {
  toast(error instanceof Error ? error.message : "Something went wrong", "error");
}

export function Toaster() {
  const [items, setItems] = useState(toasts);
  useEffect(() => {
    toastListeners.add(setItems);
    return () => void toastListeners.delete(setItems);
  }, []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} class={cx("toast", item.kind === "error" && "toast-error")}>
          <Icon name={item.kind === "error" ? "alert" : "check"} />
          {item.text}
        </div>
      ))}
    </div>
  );
}

export async function copyText(text: string, label = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast("Copy failed — select the text and copy it manually", "error");
  }
}

export function CopyButton({ text, label = "Copy", size = "sm" }: { text: string; label?: string; size?: "sm" | "md" }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size={size}
      variant="ghost"
      icon={done ? "check" : "copy"}
      aria-label={label}
      title={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast("Copy failed", "error");
        }
      }}
    />
  );
}

// Dialogs

export function Dialog({ open, onClose, title: heading, children, wide, footer }: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ComponentChildren;
  wide?: boolean;
  footer?: ComponentChildren;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return createPortal(
    <dialog ref={ref} class={cx("dialog", wide && "dialog-wide")} onClose={onClose} onCancel={(event) => { event.preventDefault(); onClose(); }} onClick={(event) => { if (event.target === ref.current) onClose(); }}>
      {open && (
        <div class="dialog-inner">
          <header class="dialog-head">
            <h2>{heading}</h2>
            <Button variant="ghost" size="sm" icon="x" aria-label="Close" onClick={onClose} />
          </header>
          <div class="dialog-body">{children}</div>
          {footer && <footer class="dialog-foot">{footer}</footer>}
        </div>
      )}
    </dialog>,
    document.body
  );
}

/** Ask before a destructive action; resolves true when confirmed. */
export function useConfirm() {
  const [state, setState] = useState<{ title: string; body: ComponentChildren; action: string; danger: boolean; typed?: string; resolve: (ok: boolean) => void } | null>(null);
  const [typed, setTyped] = useState("");
  const confirm = (options: { title: string; body: ComponentChildren; action?: string; danger?: boolean; typed?: string }) =>
    new Promise<boolean>((resolve) => {
      setTyped("");
      setState({ action: "Confirm", danger: true, ...options, resolve });
    });
  const close = (ok: boolean) => {
    state?.resolve(ok);
    setState(null);
  };
  const element = (
    <Dialog
      open={!!state}
      onClose={() => close(false)}
      title={state?.title ?? ""}
      footer={state && (
        <>
          <Button onClick={() => close(false)}>Cancel</Button>
          <Button variant={state.danger ? "danger" : "primary"} disabled={!!state.typed && typed !== state.typed} onClick={() => close(true)}>{state.action}</Button>
        </>
      )}
    >
      {state?.body}
      {state?.typed && (
        <label class="field">
          <span class="field-label">Type <code>{state.typed}</code> to confirm</span>
          <input class="input" value={typed} onInput={(event) => setTyped(event.currentTarget.value)} autoFocus />
        </label>
      )}
    </Dialog>
  );
  return [confirm, element] as const;
}

// Popovers and menus

export function useClickOutside(ref: RefObject<HTMLElement>, onOutside: () => void, active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onPointer = (event: Event) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onOutside();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onOutside();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [active]);
}

export function Popover({ trigger, children, align = "left", class: className, width }: {
  trigger: (props: { open: boolean; toggle: () => void }) => ComponentChildren;
  children: (close: () => void) => ComponentChildren;
  align?: "left" | "right";
  class?: string;
  width?: number;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useClickOutside(ref, () => setOpen(false), open);
  useLayoutEffect(() => {
    // Keep the panel on screen on narrow viewports.
    const element = panel.current;
    if (!open || !element) return;
    element.style.removeProperty("--shift");
    const rect = element.getBoundingClientRect();
    const overflowRight = rect.right - (window.innerWidth - 8);
    const overflowLeft = 8 - rect.left;
    if (overflowRight > 0) element.style.setProperty("--shift", `${-overflowRight}px`);
    else if (overflowLeft > 0) element.style.setProperty("--shift", `${overflowLeft}px`);
  }, [open]);
  return (
    <div class={cx("popover", className)} ref={ref}>
      {trigger({ open, toggle: () => setOpen((value) => !value) })}
      {open && (
        <div ref={panel} class={cx("popover-panel", align === "right" && "popover-right")} style={width ? { width: `${width}px` } : undefined}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuItem({ icon, href, onClick, children, danger, native }: { icon?: IconName; href?: string; onClick?: () => void; children: ComponentChildren; danger?: boolean; native?: boolean }) {
  const className = cx("menu-item", danger && "menu-item-danger");
  if (href) return <a class={className} href={href} data-native={native ? "" : undefined} onClick={onClick}>{icon && <Icon name={icon} />}{children}</a>;
  return <button type="button" class={className} onClick={onClick}>{icon && <Icon name={icon} />}{children}</button>;
}

// Navigation

export interface TabItem {
  href: string;
  label: string;
  icon?: IconName;
  count?: number;
  active?: boolean;
}

export function Tabs({ items, class: className }: { items: TabItem[]; class?: string }) {
  return (
    <nav class={cx("tabs", className)}>
      {items.map((item) => (
        <a key={item.href} href={item.href} class="tab" aria-current={item.active ? "page" : undefined}>
          {item.icon && <Icon name={item.icon} />}
          <span>{item.label}</span>
          {item.count !== undefined && item.count > 0 && <span class="counter">{item.count}</span>}
        </a>
      ))}
    </nav>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label }: { value: T; options: Array<{ value: T; label: ComponentChildren; icon?: IconName }>; onChange: (value: T) => void; label: string }) {
  return (
    <div class="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>
          {option.icon && <Icon name={option.icon} />}
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Pager({ page, hasMore, onPage }: { page: number; hasMore: boolean; onPage: (page: number) => void }) {
  if (page <= 1 && !hasMore) return null;
  return (
    <nav class="pager" aria-label="Pagination">
      <Button size="sm" icon="arrowLeft" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</Button>
      <span class="muted">Page {page}</span>
      <Button size="sm" disabled={!hasMore} onClick={() => onPage(page + 1)}>Next<Icon name="arrowRight" /></Button>
    </nav>
  );
}

// Forms

export function Field({ label, hint, children, error }: { label: ComponentChildren; hint?: ComponentChildren; children: ComponentChildren; error?: string | null }) {
  return (
    <label class="field">
      <span class="field-label">{label}</span>
      {children}
      {error ? <span class="field-error">{error}</span> : hint && <span class="field-hint">{hint}</span>}
    </label>
  );
}

/** Run an async action with busy state and error toasts. */
export function useAction<A extends unknown[]>(action: (...args: A) => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const run = async (...args: A) => {
    if (busy) return;
    setBusy(true);
    try {
      await action(...args);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return [run, busy] as const;
}

// Markdown

export function Markdown({ source, ctx, breaks, class: className }: { source: string; ctx?: MarkdownContext | null; breaks?: boolean; class?: string }) {
  const html = useMemo(() => renderMarkdown(source, ctx ?? null, { breaks }), [source, ctx?.owner, ctx?.repo, ctx?.ref, ctx?.dir, breaks]);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const blocks = ref.current?.querySelectorAll<HTMLElement>("pre > code[data-lang]");
    if (!blocks?.length) return;
    let cancelled = false;
    loadHighlighter().then((hljs) => {
      if (cancelled) return;
      for (const block of blocks) {
        const language = block.dataset.lang!.toLowerCase();
        if (!hljs.getLanguage(language)) continue;
        block.innerHTML = hljs.highlight(block.textContent ?? "", { language, ignoreIllegals: true }).value;
        block.classList.add("hljs");
      }
    });
    return () => void (cancelled = true);
  }, [html]);
  return <div ref={ref} class={cx("markdown", className)} dangerouslySetInnerHTML={{ __html: html }} />;
}

const TOOLBAR: Array<{ icon: IconName; label: string; wrap: [string, string]; line?: boolean }> = [
  { icon: "heading", label: "Heading", wrap: ["### ", ""], line: true },
  { icon: "bold", label: "Bold", wrap: ["**", "**"] },
  { icon: "italic", label: "Italic", wrap: ["_", "_"] },
  { icon: "quote", label: "Quote", wrap: ["> ", ""], line: true },
  { icon: "code", label: "Code", wrap: ["`", "`"] },
  { icon: "link", label: "Link", wrap: ["[", "](url)"] },
  { icon: "list", label: "List", wrap: ["- ", ""], line: true },
];

/** Markdown textarea with Write/Preview tabs, like GitHub's comment box. */
export function MarkdownEditor({ value, onInput, ctx, placeholder, minRows = 6, autoFocus, onSubmit, label = "Comment" }: {
  value: string;
  onInput: (value: string) => void;
  ctx?: MarkdownContext | null;
  placeholder?: string;
  minRows?: number;
  autoFocus?: boolean;
  onSubmit?: () => void;
  label?: string;
}) {
  const [tab, setTab] = useState<"write" | "preview">("write");
  const ref = useRef<HTMLTextAreaElement>(null);
  const apply = (item: (typeof TOOLBAR)[number]) => {
    const textarea = ref.current;
    if (!textarea) return;
    const { selectionStart: start, selectionEnd: end } = textarea;
    const selected = value.slice(start, end);
    const lineStart = item.line ? value.lastIndexOf("\n", start - 1) + 1 : start;
    const before = value.slice(0, lineStart);
    const middle = item.line ? value.slice(lineStart, end) : selected;
    const next = before + item.wrap[0] + middle + item.wrap[1] + value.slice(end);
    onInput(next);
    requestAnimationFrame(() => {
      textarea.focus();
      const cursor = lineStart + item.wrap[0].length + middle.length;
      textarea.setSelectionRange(item.line ? cursor : start + item.wrap[0].length, item.line ? cursor : start + item.wrap[0].length + selected.length);
    });
  };
  return (
    <div class="md-editor">
      <div class="md-editor-head">
        <div class="md-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === "write"} onClick={() => setTab("write")}>Write</button>
          <button type="button" role="tab" aria-selected={tab === "preview"} onClick={() => setTab("preview")}>Preview</button>
        </div>
        {tab === "write" && (
          <div class="md-toolbar">
            {TOOLBAR.map((item) => (
              <button key={item.label} type="button" class="md-tool" title={item.label} aria-label={item.label} onClick={() => apply(item)}>
                <Icon name={item.icon} size={15} />
              </button>
            ))}
          </div>
        )}
      </div>
      {tab === "write" ? (
        <textarea
          ref={ref}
          class="md-input"
          aria-label={label}
          value={value}
          rows={minRows}
          placeholder={placeholder ?? "Leave a comment. Markdown, #123 and @mentions work."}
          autoFocus={autoFocus}
          onInput={(event) => onInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (onSubmit && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
      ) : (
        <div class="md-preview">
          {value.trim() ? <Markdown source={value} ctx={ctx} breaks /> : <p class="muted">Nothing to preview.</p>}
        </div>
      )}
    </div>
  );
}
