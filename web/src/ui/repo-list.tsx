import type { Repo } from "../lib/types";
import { count } from "../lib/format";
import { Badge, Time } from "./core";
import { Icon } from "./icons";

export function VisibilityBadge({ repo }: { repo: Pick<Repo, "visibility" | "archived"> }) {
  return (
    <>
      <Badge kind={repo.visibility === "private" ? "warn" : undefined}>{repo.visibility === "private" ? "Private" : "Public"}</Badge>
      {!!repo.archived && <Badge kind="muted" icon="archive">Archived</Badge>}
    </>
  );
}

export function RepoItem({ repo, showOwner = true }: { repo: Repo; showOwner?: boolean }) {
  return (
    <li>
      <div class="list-item">
        <Icon name={repo.parent_id ? "fork" : "repo"} class="list-icon muted" />
        <div class="list-main">
          <div class="row-flex wrap">
            <a class="list-title" href={`/${repo.owner_slug}/${repo.name}`}>
              {showOwner && <span class="muted" style={{ fontWeight: 500 }}>{repo.owner_slug} / </span>}
              {repo.name}
            </a>
            <VisibilityBadge repo={repo} />
          </div>
          {repo.description && <p class="text-2" style={{ marginTop: "4px", fontSize: "13.5px" }}>{repo.description}</p>}
          <div class="list-meta">
            {repo.star_count > 0 && <span class="meta-item"><Icon name="star" />{count(repo.star_count)}</span>}
            {repo.fork_count > 0 && <span class="meta-item"><Icon name="fork" />{count(repo.fork_count)}</span>}
            {repo.source_url && <span class="meta-item"><Icon name="download" />Imported</span>}
            <span>Updated <Time value={repo.pushed_at ?? repo.updated_at} /></span>
          </div>
        </div>
      </div>
    </li>
  );
}

export function RepoList({ repos, showOwner = true }: { repos: Repo[]; showOwner?: boolean }) {
  return (
    <ul class="list box">
      {repos.map((repo) => <RepoItem key={repo.id} repo={repo} showOwner={showOwner} />)}
    </ul>
  );
}

export function RepoCard({ repo }: { repo: Repo }) {
  return (
    <div class="repo-card">
      <div class="repo-card-title">
        <Icon name={repo.parent_id ? "fork" : "repo"} class="muted" />
        <a href={`/${repo.owner_slug}/${repo.name}`}>
          <span class="muted" style={{ fontWeight: 500 }}>{repo.owner_slug}/</span>{repo.name}
        </a>
        <VisibilityBadge repo={repo} />
      </div>
      {repo.description ? <p>{repo.description}</p> : <p class="muted">No description</p>}
      <div class="list-meta" style={{ marginTop: 0 }}>
        <span class="meta-item"><Icon name="star" />{count(repo.star_count)}</span>
        <span class="meta-item"><Icon name="fork" />{count(repo.fork_count)}</span>
        <span>Updated <Time value={repo.pushed_at ?? repo.updated_at} /></span>
      </div>
    </div>
  );
}
