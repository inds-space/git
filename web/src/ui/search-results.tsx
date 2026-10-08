import type { CodeMatch, SemanticMatch } from "../lib/types";
import { encodePath } from "../lib/format";
import { Icon } from "./icons";

function highlight(text: string, terms: string[]) {
  if (!terms.length) return text;
  const pattern = new RegExp(`(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  return text.split(pattern).map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part));
}

export function searchTerms(query: string): string[] {
  return (query.match(/"[^"]+"|\S+/g) ?? []).map((term) => term.replace(/^"|"$/g, "")).filter((term) => term.length >= 3);
}

export function CodeResults({ results, query, showRepo }: { results: CodeMatch[]; query: string; showRepo?: boolean }) {
  const terms = searchTerms(query);
  return (
    <>
      {results.map((result) => {
        const base = `/${result.repository}/blob/HEAD/${encodePath(result.path)}`;
        return (
          <div key={result.repository + result.path} class="box search-result">
            <div class="search-result-head">
              <Icon name="file" class="muted" />
              {showRepo && <><a href={`/${result.repository}`} class="muted">{result.repository}</a><span class="sep">/</span></>}
              <a href={base}>{result.path}</a>
            </div>
            <div class="search-lines">
              {result.lines.map((line) => (
                <a key={line.line} href={`${base}#L${line.line}`}>
                  <span class="ln">{line.line}</span>
                  <span class="lc">{highlight(line.text, terms)}</span>
                </a>
              ))}
              {!result.lines.length && <span class="muted small" style={{ padding: "0 16px" }}>Matches the path.</span>}
            </div>
          </div>
        );
      })}
    </>
  );
}

export function SemanticResults({ results }: { results: SemanticMatch[] }) {
  return (
    <>
      {results.map((result) => {
        const href = `/${result.repository}/blob/HEAD/${encodePath(result.path)}#L${result.start_line}-L${result.end_line}`;
        const lines = (result.text ?? "").split("\n");
        return (
          <div key={result.repository + result.path + result.start_line} class="box search-result">
            <div class="search-result-head">
              <Icon name="sparkles" class="purple" />
              <a href={href}>{result.path}</a>
              <span class="muted small">lines {result.start_line}–{result.end_line}</span>
              <span class="grow" />
              <span class="score" title="Similarity">{(result.score * 100).toFixed(0)}% match</span>
            </div>
            {result.text && (
              <div class="search-lines">
                {lines.slice(0, 12).map((line, index) => (
                  <a key={index} href={`/${result.repository}/blob/HEAD/${encodePath(result.path)}#L${result.start_line + index}`}>
                    <span class="ln">{result.start_line + index}</span>
                    <span class="lc">{line}</span>
                  </a>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
