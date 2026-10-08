import { useEffect, useState } from "preact/hooks";
import { qs, useApi } from "../lib/api";
import { count, title } from "../lib/format";
import { setQuery, useLocation } from "../lib/router";
import { useMe } from "../lib/session";
import type { Owner, Repo } from "../lib/types";
import { Avatar, Badge, Button, Empty, ErrorState, Pager, Skeleton, Tabs } from "../ui/core";
import { Icon } from "../ui/icons";
import { RepoList } from "../ui/repo-list";

export function Profile({ owner }: { owner: string }) {
  const { query } = useLocation();
  const me = useMe();
  const tab = query.get("tab") === "stars" ? "stars" : "repositories";
  const page = Number(query.get("page")) || 1;
  const [filter, setFilter] = useState("");
  const profile = useApi<{ owner: Owner; repositories: Repo[]; hasMore: boolean; starredCount: number }>(`/api/owners/${encodeURIComponent(owner)}${qs({ page, per_page: 50 })}`);
  const starred = useApi<{ repositories: Repo[] }>(tab === "stars" ? `/api/owners/${encodeURIComponent(owner)}/starred` : null);
  const data = profile.data;
  useEffect(() => title(data ? `${data.owner.slug}${data.owner.name && data.owner.name !== data.owner.slug ? ` (${data.owner.name})` : ""}` : owner), [data]);

  if (profile.error) return <div class="container page"><ErrorState error={profile.error} retry={profile.reload} /></div>;
  if (!data) return <div class="container page"><Skeleton rows={8} /></div>;
  const person = data.owner;
  const isMe = me?.username?.toLowerCase() === person.slug.toLowerCase();
  const isOrgAdmin = person.type === "org" && me?.organizations.some((org) => org.slug.toLowerCase() === person.slug.toLowerCase() && /owner|admin/.test(org.role));
  const repos = (tab === "stars" ? starred.data?.repositories : data.repositories) ?? [];
  const shown = repos.filter((repo) => `${repo.name} ${repo.description}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div class="container profile">
      <aside class="profile-card">
        <Avatar name={person.name || person.slug} src={person.avatar_url} size={160} square={person.type === "org"} />
        <div>
          <h1>{person.name || person.slug}</h1>
          <div class="handle">{person.slug}</div>
        </div>
        <div class="row-flex wrap">
          {person.type === "org" ? <Badge icon="users">Organization</Badge> : <Badge icon="user">User</Badge>}
        </div>
        <ul class="facts">
          <li><Icon name="repo" />{count(data.repositories.length)}{data.hasMore ? "+" : ""} repositories</li>
          {person.type === "user" && <li><Icon name="star" /><a href={`/${person.slug}?tab=stars`}>{count(data.starredCount)} starred</a></li>}
        </ul>
        {(isMe || isOrgAdmin) && (
          <div class="stack-sm">
            <Button icon="plus" href="/new">New repository</Button>
            <Button icon="bot" variant="ghost" href={`/settings/agents${person.type === "org" ? qs({ owner: person.slug }) : ""}`}>Agents and webhooks</Button>
          </div>
        )}
      </aside>
      <div>
        <div class="subtabs">
          <Tabs items={[
            { href: `/${person.slug}`, label: "Repositories", icon: "repo", count: data.repositories.length, active: tab === "repositories" },
            ...(person.type === "user" ? [{ href: `/${person.slug}?tab=stars`, label: "Stars", icon: "star" as const, count: data.starredCount, active: tab === "stars" }] : []),
          ]} />
        </div>
        <div class="toolbar">
          <div class="search-input">
            <Icon name="search" />
            <input class="input" value={filter} onInput={(event) => setFilter(event.currentTarget.value)} placeholder="Find a repository…" aria-label="Find a repository" />
          </div>
        </div>
        {tab === "stars" && starred.loading && !starred.data ? <div class="box"><Skeleton rows={6} /></div> : shown.length ? (
          <RepoList repos={shown} showOwner={tab === "stars"} />
        ) : (
          <div class="box"><Empty icon={tab === "stars" ? "star" : "repo"} title={filter ? "No matching repositories" : tab === "stars" ? "No stars yet" : `${person.slug} has no ${isMe ? "" : "public "}repositories yet`} /></div>
        )}
        {tab === "repositories" && !filter && <Pager page={page} hasMore={data.hasMore} onPage={(next) => setQuery({ page: next > 1 ? String(next) : null })} />}
      </div>
    </div>
  );
}
