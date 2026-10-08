import { useEffect, useState } from "preact/hooks";
import { qs, useApi } from "../lib/api";
import { title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { setQuery, useLocation } from "../lib/router";
import type { CodeMatch, SemanticMatch } from "../lib/types";
import { Button, Empty, ErrorState, Notice, Pager, Segmented, Skeleton } from "../ui/core";
import { Icon } from "../ui/icons";
import { CodeResults, SemanticResults } from "../ui/search-results";

export function RepoSearch() {
  const ctx = useRepo();
  const { query } = useLocation();
  const q = query.get("q") ?? "";
  const mode = query.get("type") === "semantic" ? "semantic" : "code";
  const page = Number(query.get("page")) || 1;
  const [draft, setDraft] = useState(q);
  const valid = q.trim().length >= 3;
  const code = useApi<{ results: CodeMatch[]; hasMore: boolean }>(mode === "code" && valid ? ctx.api("/search/code" + qs({ q, page })) : null);
  const semantic = useApi<{ results: SemanticMatch[] }>(mode === "semantic" && q.trim() ? ctx.api("/search/semantic" + qs({ q, limit: 15 })) : null);
  useEffect(() => setDraft(q), [q]);
  useEffect(() => title(q ? `“${q}” in ${ctx.owner}/${ctx.name}` : `Search ${ctx.owner}/${ctx.name}`), [q]);
  const active = mode === "code" ? code : semantic;

  return (
    <div class="container-mid" style={{ margin: "0 auto" }}>
      <form class="toolbar" onSubmit={(event) => { event.preventDefault(); setQuery({ q: draft.trim(), page: null }); }}>
        <div class="search-input">
          <Icon name={mode === "semantic" ? "sparkles" : "search"} />
          <input class="input" type="search" value={draft} onInput={(event) => setDraft(event.currentTarget.value)} placeholder={mode === "semantic" ? "Describe what the code does, e.g. “where are tokens refreshed”" : "Search code, e.g. createWorkspace"} aria-label="Search" autoFocus />
        </div>
        <Segmented label="Search type" value={mode} onChange={(value) => setQuery({ type: value === "code" ? null : value, page: null })} options={[{ value: "code", label: "Exact", icon: "code" }, { value: "semantic", label: "By meaning", icon: "sparkles" }]} />
        <Button type="submit" variant="primary">Search</Button>
      </form>
      {mode === "semantic" && <Notice kind="info" icon="sparkles" class="mb">Meaning-based search finds code by what it does, not the words it uses. It's what agents use through MCP.</Notice>}
      {!q ? (
        <div class="box"><Empty icon="search" title={`Search ${ctx.name}`}><p>Exact search matches any text of 3 or more characters on the default branch. Quote phrases: <code>"two words"</code>.</p></Empty></div>
      ) : mode === "code" && !valid ? (
        <Notice kind="warn">Search terms need at least 3 characters.</Notice>
      ) : (
        <>
          <ErrorState error={active.error} retry={active.reload} />
          {active.loading && !active.data ? <Skeleton rows={8} /> : mode === "code" ? (
            code.data && (code.data.results.length ? (
              <>
                <CodeResults results={code.data.results} query={q} />
                <Pager page={page} hasMore={code.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />
              </>
            ) : <div class="box"><Empty icon="search" title={`No code matches “${q}”`}><p>Try fewer words, or <a href={`${ctx.base}/search${qs({ q, type: "semantic" })}`}>search by meaning</a>.</p></Empty></div>)
          ) : semantic.data && (semantic.data.results.length ? <SemanticResults results={semantic.data.results} /> : (
            <div class="box"><Empty icon="sparkles" title="Nothing found"><p>The index may still be building after the last push.</p></Empty></div>
          ))}
        </>
      )}
    </div>
  );
}
