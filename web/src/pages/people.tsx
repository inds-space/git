import { useEffect } from "preact/hooks";
import { useApi } from "../lib/api";
import { title } from "../lib/format";
import { useRepo } from "../lib/repo";
import type { Repo } from "../lib/types";
import { Avatar, Empty, ErrorState, Skeleton, Time } from "../ui/core";
import { RepoList } from "../ui/repo-list";

export function People({ kind }: { kind: "forks" | "stargazers" }) {
  const ctx = useRepo();
  const forks = useApi<{ repositories: Repo[] }>(kind === "forks" ? ctx.api("/forks") : null);
  const stars = useApi<{ stargazers: Array<{ slug: string; name: string; avatar_url: string | null; created_at: string }> }>(kind === "stargazers" ? ctx.api("/stargazers") : null);
  const active = kind === "forks" ? forks : stars;
  useEffect(() => title(`${kind === "forks" ? "Forks" : "Stargazers"} · ${ctx.owner}/${ctx.name}`), [kind]);
  return (
    <>
      <div class="page-head"><div><h1>{kind === "forks" ? "Forks" : "Stargazers"}</h1></div></div>
      <ErrorState error={active.error} retry={active.reload} />
      {active.loading && !active.data ? <div class="box"><Skeleton rows={5} /></div> : kind === "forks" ? (
        forks.data?.repositories.length ? <RepoList repos={forks.data.repositories} /> : <div class="box"><Empty icon="fork" title="No forks yet"><p>Forks are personal copies people use to propose changes.</p></Empty></div>
      ) : stars.data?.stargazers.length ? (
        <div class="repo-grid">
          {stars.data.stargazers.map((person) => (
            <a key={person.slug} class="repo-card link-plain" href={`/${person.slug}`}>
              <div class="row-flex">
                <Avatar name={person.slug} src={person.avatar_url} size={40} />
                <div class="grow">
                  <strong>{person.name || person.slug}</strong>
                  <div class="muted small">{person.slug} · starred <Time value={person.created_at} /></div>
                </div>
              </div>
            </a>
          ))}
        </div>
      ) : <div class="box"><Empty icon="star" title="No stars yet" /></div>}
    </>
  );
}
