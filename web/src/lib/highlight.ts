// Syntax highlighting with highlight.js, loaded on first use.

import type { HLJSApi } from "highlight.js";
import { basename, extension } from "./format";

let loading: Promise<HLJSApi> | null = null;
let loaded: HLJSApi | null = null;

export function loadHighlighter(): Promise<HLJSApi> {
  loading ??= Promise.all([
    import("highlight.js/lib/common"),
    import("highlight.js/lib/languages/dockerfile"),
    import("highlight.js/lib/languages/elixir"),
    import("highlight.js/lib/languages/scala"),
    import("highlight.js/lib/languages/dart"),
    import("highlight.js/lib/languages/powershell"),
    import("highlight.js/lib/languages/protobuf"),
    import("highlight.js/lib/languages/cmake"),
  ]).then(([common, dockerfile, elixir, scala, dart, powershell, protobuf, cmake]) => {
    const hljs = common.default;
    const extra = { dockerfile, elixir, scala, dart, powershell, protobuf, cmake };
    for (const [name, module] of Object.entries(extra)) hljs.registerLanguage(name, module.default);
    loaded = hljs;
    return hljs;
  });
  return loading;
}

export function highlighter(): HLJSApi | null {
  return loaded;
}

const BY_EXTENSION: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", json5: "json",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  py: "python", rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", kts: "kotlin", swift: "swift",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cs: "csharp", m: "objectivec",
  php: "php", pl: "perl", lua: "lua", r: "r", scala: "scala", dart: "dart", ex: "elixir", exs: "elixir",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ps1: "powershell",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", env: "ini",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml", svelte: "xml",
  css: "css", scss: "scss", less: "less", sql: "sql", graphql: "graphql", gql: "graphql",
  diff: "diff", patch: "diff", proto: "protobuf", tf: "ini", hcl: "ini", wasm: "wasm",
};

const BY_NAME: Record<string, string> = {
  dockerfile: "dockerfile", makefile: "makefile", gnumakefile: "makefile", "cmakelists.txt": "cmake",
  ".gitignore": "bash", ".env": "ini", ".editorconfig": "ini", "cargo.lock": "ini", gemfile: "ruby", rakefile: "ruby",
};

export function languageFor(path: string): string | null {
  const name = basename(path).toLowerCase();
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith("dockerfile")) return "dockerfile";
  return BY_EXTENSION[extension(path)] ?? null;
}

const MAX_HIGHLIGHT = 400 * 1024;

/** Highlight text and split it into lines of HTML, keeping spans balanced on every line. */
export function highlightLines(hljs: HLJSApi, text: string, language: string | null): string[] | null {
  if (text.length > MAX_HIGHLIGHT) return null;
  let html: string;
  try {
    if (language && hljs.getLanguage(language)) html = hljs.highlight(text, { language, ignoreIllegals: true }).value;
    else return null;
  } catch {
    return null;
  }
  return splitHtmlLines(html);
}

export function splitHtmlLines(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  let line = "";
  const tokens = html.split(/(<span[^>]*>|<\/span>|\n)/);
  for (const token of tokens) {
    if (!token) continue;
    if (token === "\n") {
      lines.push(line + "</span>".repeat(open.length));
      line = open.join("");
    } else if (token.startsWith("<span")) {
      open.push(token);
      line += token;
    } else if (token === "</span>") {
      open.pop();
      line += token;
    } else {
      line += token;
    }
  }
  lines.push(line + "</span>".repeat(open.length));
  return lines;
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
