// Source view with line numbers, syntax highlighting and linkable lines (#L10-L20).

import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { escapeHtml, highlightLines, languageFor, loadHighlighter } from "../lib/highlight";
import { navigate, useLocation } from "../lib/router";
import { cx } from "./core";

export function splitText(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function useHighlighted(text: string, path: string): string[] | null {
  const [html, setHtml] = useState<string[] | null>(null);
  useEffect(() => {
    setHtml(null);
    const language = languageFor(path);
    if (!language) return;
    let cancelled = false;
    loadHighlighter().then((hljs) => {
      if (cancelled) return;
      const lines = highlightLines(hljs, text.replace(/\r\n/g, "\n").replace(/\n$/, ""), language);
      if (lines) setHtml(lines);
    });
    return () => void (cancelled = true);
  }, [text, path]);
  return html;
}

export function parseLineHash(hash: string): [number, number] | null {
  const found = hash.match(/^L(\d+)(?:-L(\d+))?$/);
  if (!found) return null;
  const start = Number(found[1]);
  const end = Number(found[2] ?? found[1]);
  return [Math.min(start, end), Math.max(start, end)];
}

export function CodeView({ text, path, wrap }: { text: string; path: string; wrap?: boolean }) {
  const lines = useMemo(() => splitText(text), [text]);
  const html = useHighlighted(text, path);
  const { hash } = useLocation();
  const range = parseLineHash(hash);
  const anchor = useRef<number | null>(range?.[0] ?? null);
  const scrolled = useRef(false);

  useEffect(() => {
    if (!range || scrolled.current) return;
    scrolled.current = true;
    document.getElementById(`L${range[0]}`)?.scrollIntoView({ block: "center" });
  }, [range?.[0]]);

  const select = (line: number, extend: boolean) => {
    let next = `L${line}`;
    if (extend && anchor.current) {
      const [a, b] = [Math.min(anchor.current, line), Math.max(anchor.current, line)];
      next = a === b ? `L${a}` : `L${a}-L${b}`;
    } else {
      anchor.current = line;
    }
    scrolled.current = true;
    navigate(`${location.pathname}${location.search}#${next}`, { replace: true, keepScroll: true });
  };

  return (
    <div class={cx("code", wrap && "wrap")}>
      <table>
        <tbody>
          {lines.map((line, index) => {
            const n = index + 1;
            const selected = !!range && n >= range[0] && n <= range[1];
            return (
              <tr key={n} id={`L${n}`} class={selected ? "hl" : undefined}>
                <td class="ln" data-line={n} onClick={(event) => select(n, event.shiftKey)}>{n}</td>
                {html ? (
                  <td class="lc" dangerouslySetInnerHTML={{ __html: html[index] ?? escapeHtml(line) }} />
                ) : (
                  <td class="lc">{line}</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
