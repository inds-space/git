// GitHub-flavored Markdown: sanitized, with repository-relative links,
// heading anchors, and #123 / @user / commit references.

import DOMPurify from "dompurify";
import { Marked } from "marked";
import { encodePath } from "./format";

export interface MarkdownContext {
  owner: string;
  repo: string;
  /** Ref and directory that relative links resolve against (READMEs, wiki). */
  ref?: string;
  dir?: string;
}

const marked = new Marked({ gfm: true, breaks: false });

/** Comments and issue bodies treat single newlines as line breaks, like GitHub. */
const markedBreaks = new Marked({ gfm: true, breaks: true });

export function slugify(text: string): string {
  return text.trim().toLowerCase().replace(/<[^>]+>/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i;

function resolve(base: string, relative: string): string {
  const parts = base ? base.split("/") : [];
  for (const segment of relative.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment && segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

function repoLink(ctx: MarkdownContext, target: string, image: boolean): string {
  const [pathPart, hash = ""] = target.split("#");
  const [rawPath, query = ""] = pathPart.split("?");
  const path = resolve(ctx.dir ?? "", decodeURIComponent(rawPath));
  const ref = ctx.ref ?? "HEAD";
  if (image) return `/api/repos/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`;
  const kind = rawPath.endsWith("/") || !path ? "tree" : "blob";
  return `/${ctx.owner}/${ctx.repo}/${kind}/${encodePath(ref)}/${encodePath(path)}${query ? "?" + query : ""}${hash ? "#" + hash : ""}`;
}

const REFERENCE = /(^|[^\w/@#.-])(?:([A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*)#(\d+)|#(\d+)|@([A-Za-z0-9][A-Za-z0-9_-]{0,38})(?![\w@])|\b([0-9a-f]{7,40})\b)/g;

function linkReferences(root: ParentNode, ctx: MarkdownContext | null) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      for (let parent = node.parentElement; parent; parent = parent.parentElement) {
        if (["A", "CODE", "PRE"].includes(parent.tagName)) return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.data;
    REFERENCE.lastIndex = 0;
    if (!REFERENCE.test(text)) continue;
    REFERENCE.lastIndex = 0;
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const match of text.matchAll(REFERENCE)) {
      const [whole, lead, crossRepo, crossNumber, number, user, sha] = match;
      let href: string | null = null;
      let label = whole.slice(lead.length);
      let className = "ref";
      if (crossRepo) href = `/${crossRepo}/issues/${crossNumber}`;
      else if (number && ctx) href = `/${ctx.owner}/${ctx.repo}/issues/${number}`;
      else if (user) {
        href = `/${user}`;
        className = "mention";
      } else if (sha && ctx && /[a-f]/.test(sha) && /\d/.test(sha)) {
        href = `/${ctx.owner}/${ctx.repo}/commit/${sha}`;
        label = sha.slice(0, 7);
        className = "ref ref-sha";
      }
      if (!href) continue;
      const start = match.index! + lead.length;
      fragment.append(text.slice(last, start));
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.className = className;
      anchor.textContent = label;
      fragment.append(anchor);
      last = match.index! + whole.length;
    }
    if (last === 0) continue;
    fragment.append(text.slice(last));
    node.replaceWith(fragment);
  }
}

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.getAttribute("href")) {
    const href = node.getAttribute("href")!;
    if (/^https?:\/\//i.test(href) && !href.startsWith(location.origin)) {
      node.setAttribute("rel", "nofollow noopener noreferrer");
      node.setAttribute("target", "_blank");
    }
  }
  if (node.tagName === "INPUT") {
    if (node.getAttribute("type") !== "checkbox") node.remove();
    else node.setAttribute("disabled", "");
  }
});

export function renderMarkdown(source: string, ctx: MarkdownContext | null = null, options: { breaks?: boolean } = {}): string {
  const raw = (options.breaks ? markedBreaks : marked).parse(source, { async: false }) as string;
  const clean = DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "button", "textarea", "select", "iframe"],
    FORBID_ATTR: ["style", "class", "id", "name"],
    ADD_ATTR: ["target"],
  });
  const template = document.createElement("template");
  template.innerHTML = clean;
  const root = template.content;

  // Heading anchors (ids prefixed so user content cannot clobber the page's).
  const seen = new Map<string, number>();
  for (const heading of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const base = slugify(heading.textContent ?? "") || "section";
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const slug = n ? `${base}-${n}` : base;
    heading.id = `user-content-${slug}`;
    const anchor = document.createElement("a");
    anchor.href = `#${slug}`;
    anchor.className = "anchor";
    anchor.setAttribute("aria-label", `Link to ${heading.textContent}`);
    heading.prepend(anchor);
  }

  if (ctx) {
    for (const link of root.querySelectorAll("a[href]")) {
      const href = link.getAttribute("href")!;
      if (!ABSOLUTE.test(href)) link.setAttribute("href", repoLink(ctx, href, false));
    }
    for (const image of root.querySelectorAll("img[src]")) {
      const src = image.getAttribute("src")!;
      if (!ABSOLUTE.test(src)) image.setAttribute("src", repoLink(ctx, src, true));
    }
  }
  for (const image of root.querySelectorAll("img")) image.setAttribute("loading", "lazy");
  for (const table of root.querySelectorAll("table")) {
    const wrap = document.createElement("div");
    wrap.className = "table-scroll";
    table.replaceWith(wrap);
    wrap.append(table);
  }
  linkReferences(root, ctx);

  const out = document.createElement("div");
  out.append(root);
  return out.innerHTML;
}

// marked emits class="language-x" on code blocks; classes are stripped by the
// sanitizer, so carry the language in a data attribute instead.
marked.use({ renderer: { code: codeRenderer } });
markedBreaks.use({ renderer: { code: codeRenderer } });

function codeRenderer({ text, lang }: { text: string; lang?: string }): string {
  const language = (lang ?? "").match(/^[\w+#-]+/)?.[0] ?? "";
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<pre><code${language ? ` data-lang="${language}"` : ""}>${escaped}</code></pre>\n`;
}

/** Plain-text excerpt of Markdown for list previews. */
export function excerpt(source: string, length = 160): string {
  const text = source.replace(/```[\s\S]*?```/g, " ").replace(/[#>*_`~[\]()!|-]/g, " ").replace(/\s+/g, " ").trim();
  return text.length > length ? text.slice(0, length - 1) + "…" : text;
}
