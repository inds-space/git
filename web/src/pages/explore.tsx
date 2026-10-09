import { useEffect, useState } from "preact/hooks";
import { qs, useApi } from "../lib/api";
import { title } from "../lib/format";
import { setQuery, useLocation } from "../lib/router";
import type { Repo } from "../lib/types";
import { Empty, ErrorState, Pager, Segmented, Skeleton } from "../ui/core";
import { Icon } from "../ui/icons";
import { RepoList } from "../ui/repo-list";

export function Explore() {
  const { query } = useLocation();
  const q = query.get("q") ?? "";
  const sort = query.get("sort") === "stars" ? "stars" : "updated";
  const page = Number(query.get("page")) || 1;
  const [draft, setDraft] = useState(q);
  const repos = useApi<{ repositories: Repo[]; hasMore: boolean; page: number }>(`/api/repos${qs({ q, sort, page, per_page: 30 })}`);
  useEffect(() => title("Explore"), []);

  return (
    <div class="container container-mid page">
      <div class="page-head">
        <div>
          <h1>Explore</h1>
          <p>Public repositories, and everything you have access to.</p>
        </div>
      </div>
      <div class="toolbar">
        <form class="search-input" onSubmit={(event) => { event.preventDefault(); setQuery({ q: draft, page: null }); }}>
          <Icon name="search" />
          <input class="input" type="search" placeholder="Find repositories by name or description" value={draft} onInput={(event) => setDraft(event.currentTarget.value)} aria-label="Find repositories" />
        </form>
        <Segmented
          label="Sort"
          value={sort}
          onChange={(value) => setQuery({ sort: value === "updated" ? null : value, page: null })}
          options={[{ value: "updated", label: "Recently updated" }, { value: "stars", label: "Most stars", icon: "star" }]}
        />
      </div>
      <ErrorState error={repos.error} retry={repos.reload} />
      {repos.loading && !repos.data ? <div class="box"><Skeleton rows={8} /></div> : repos.data?.repositories.length ? (
        <>
          <RepoList repos={repos.data.repositories} />
          <Pager page={page} hasMore={repos.data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />
        </>
      ) : repos.data && (
        <div class="box"><Empty icon="search" title={q ? `No repositories match “${q}”` : "No repositories yet"} /></div>
      )}
    </div>
  );
}
