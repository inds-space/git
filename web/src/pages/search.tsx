import { useEffect, useState } from "preact/hooks";
import { qs, useApi } from "../lib/api";
import { title } from "../lib/format";
import { setQuery, useLocation } from "../lib/router";
import type { CodeMatch, Repo } from "../lib/types";
import { Button, Empty, ErrorState, Notice, Pager, Skeleton, Tabs } from "../ui/core";
import { Icon } from "../ui/icons";
import { RepoList } from "../ui/repo-list";
import { CodeResults } from "../ui/search-results";

export function SearchPage() {
  const { query } = useLocation();
  const q = query.get("q") ?? "";
  const type = query.get("type") === "repositories" ? "repositories" : "code";
  const page = Number(query.get("page")) || 1;
  const [draft, setDraft] = useState(q);
  const valid = q.trim().length >= 3;
  const code = useApi<{ results: CodeMatch[]; hasMore: boolean }>(type === "code" && valid ? `/api/search/code${qs({ q, page })}` : null);
  const repos = useApi<{ repositories: Repo[]; hasMore: boolean }>(q ? `/api/repos${qs({ q, page: type === "repositories" ? page : 1, per_page: type === "repositories" ? 30 : 5 })}` : null);
  useEffect(() => setDraft(q), [q]);
  useEffect(() => title(q ? `Search: ${q}` : "Search"), [q]);

  return (
    <div class="container container-mid page">
      <form class="toolbar" onSubmit={(event) => { event.preventDefault(); setQuery({ q: draft.trim(), page: null }); }}>
        <div class="search-input">
          <Icon name="search" />
          <input class="input" type="search" value={draft} onInput={(event) => setDraft(event.currentTarget.value)} placeholder="Search code and repositories you can read" aria-label="Search" autoFocus />
        </div>
        <Button type="submit" variant="primary">Search</Button>
      </form>
      {q && (
        <div class="subtabs">
          <Tabs items={[
            { href: `/search${qs({ q })}`, label: "Code", icon: "code", active: type === "code" },
            { href: `/search${qs({ q, type: "repositories" })}`, label: "Repositories", icon: "repo", count: repos.data?.repositories.length, active: type === "repositories" },
          ]} />
        </div>
      )}
      {!q ? (
        <div class="box"><Empty icon="search" title="Search everything you can read"><p>Code search matches any 3+ character text across repositories. To search by meaning, open a repository's search.</p></Empty></div>
      ) : type === "code" ? (
        !valid ? <Notice kind="warn">Search terms need at least 3 characters.</Notice> : (
          <>
            <ErrorState error={code.error} retry={code.reload} />
            {code.loading && !code.data ? <Skeleton rows={8} /> : code.data && (code.data.results.length ? (
              <>
                <CodeResults results={code.data.results} query={q} showRepo />
                <Pager page={page} hasMore={code.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />
              </>
            ) : <div class="box"><Empty icon="search" title={`No code matches “${q}”`} /></div>)}
          </>
        )
      ) : (
        <>
          <ErrorState error={repos.error} retry={repos.reload} />
          {repos.loading && !repos.data ? <Skeleton rows={6} /> : repos.data && (repos.data.repositories.length ? (
            <>
              <RepoList repos={repos.data.repositories} />
              <Pager page={page} hasMore={repos.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />
            </>
          ) : <div class="box"><Empty icon="repo" title={`No repositories match “${q}”`} /></div>)}
        </>
      )}
    </div>
  );
}
