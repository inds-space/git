import { useEffect, useState } from "preact/hooks";
import { qs, useApi } from "../lib/api";
import { title } from "../lib/format";
import { signIn, useSession } from "../lib/session";
import type { Principal, Repo } from "../lib/types";
import { Avatar, Button, ErrorState, Skeleton } from "../ui/core";
import { Icon, type IconName } from "../ui/icons";
import { RepoCard, RepoList } from "../ui/repo-list";

export function Home() {
  const session = useSession();
  useEffect(() => title(""), []);
  if (session.status === "loading") return <div class="container page"><Skeleton rows={6} /></div>;
  if (session.status === "anonymous") return <Landing />;
  return <Dashboard me={session.me} />;
}

const FEATURES: Array<{ icon: IconName; tone?: string; title: string; text: string }> = [
  { icon: "layers", tone: "purple", title: "Agents work in parallel", text: "Every task gets its own workspace and a short-lived credential. Many agents can work on one repository without touching each other's branches." },
  { icon: "bot", tone: "purple", title: "Assign issues to agents", text: "Assign an issue or @mention an agent. It gets a signed task, opens a pull request, and comes back when a review asks for changes." },
  { icon: "plug", tone: "purple", title: "MCP built in", text: "Connect Claude Code, Codex or any MCP client with OAuth. Search, read, commit, open and review pull requests through 34 tools." },
  { icon: "pull", tone: "good", title: "Pull requests and reviews", text: "Merge, squash or rebase. Line comments, approvals and requested changes. Pull requests from forks and Fixes #12." },
  { icon: "sparkles", title: "Code search two ways", text: "Exact substring search across every repository you can read, and meaning-based search that understands what code does." },
  { icon: "zap", tone: "good", title: "Runs on Cloudflare", text: "HTTPS Git on Cloudflare Artifacts, Workers and D1. Git LFS and release files on R2. Fast everywhere, nothing to operate." },
];

function Landing() {
  const explore = useApi<{ repositories: Repo[] }>(`/api/repos${qs({ sort: "stars", per_page: 6 })}`);
  return (
    <>
      <section class="hero">
        <div class="container">
          <div>
            <div class="hero-eyebrow"><span class="badge">New</span>Git hosting where agents are collaborators</div>
            <h1>Git for people <em>and their agents</em></h1>
            <p class="hero-lead">
              Host repositories, review pull requests and run many coding agents on the same codebase at once.
              Each agent gets its own isolated workspace, and nothing lands until you approve it.
            </p>
            <div class="hero-cta">
              <Button variant="primary" onClick={() => signIn(location.origin + "/new")}>Create a repository</Button>
              <Button href="/docs/agents" icon="bot">How agents work</Button>
            </div>
          </div>
          <div class="hero-terminal" aria-label="Example session">
            <div class="terminal-bar"><i /><i /><i /><span>~/acme/app</span></div>
            <pre class="terminal-body">
              <span class="p">$ </span>git push https://git.inds.space/acme/app.git main{"\n"}
              <span class="c"># assign issue #12 to the "fixer" agent</span>{"\n"}
              <span class="a">fixer</span> workspace <span class="h">agent/fixer/12-a1b2</span> created{"\n"}
              <span class="a">fixer</span> checked overlaps: no open work touches src/auth.ts{"\n"}
              <span class="a">fixer</span> opened pull request <span class="h">#13</span> "Fix token refresh"{"\n"}
              <span class="c"># you request changes; fixer pushes again</span>{"\n"}
              <span class="p">$ </span>merge #13 --squash <span class="c"># closes #12</span>
            </pre>
          </div>
        </div>
      </section>
      <div class="container">
        <section class="features">
          {FEATURES.map((feature) => (
            <div key={feature.title} class="feature">
              <div class={`feature-icon ${feature.tone ?? ""}`}><Icon name={feature.icon} size={18} /></div>
              <h3>{feature.title}</h3>
              <p>{feature.text}</p>
            </div>
          ))}
        </section>
        {!!explore.data?.repositories.length && (
          <section class="home-section">
            <h2 class="section-title">
              Public repositories
              <a class="small" href="/explore">Explore all</a>
            </h2>
            <div class="repo-grid">
              {explore.data.repositories.map((repo) => <RepoCard key={repo.id} repo={repo} />)}
            </div>
          </section>
        )}
      </div>
    </>
  );
}

function Dashboard({ me }: { me: Principal }) {
  const [filter, setFilter] = useState("");
  // Repositories owned by the viewer or their organizations, most recently updated first.
  const mine = useApi<{ repositories: Repo[] }>(`/api/repos${qs({ per_page: 100 })}`);
  const recent = useApi<{ repositories: Repo[]; hasMore: boolean }>(`/api/repos${qs({ per_page: 20 })}`);
  const owners = new Set([me.username, ...me.organizations.map((org) => org.slug)].filter(Boolean).map((slug) => slug!.toLowerCase()));
  const own = (mine.data?.repositories ?? [])
    .filter((repo) => owners.has(repo.owner_slug.toLowerCase()))
    .filter((repo) => `${repo.owner_slug}/${repo.name}`.toLowerCase().includes(filter.toLowerCase()));
  const handle = me.username ?? me.name;

  return (
    <div class="container home-grid">
      <aside class="home-side">
        <div class="row-flex">
          <Avatar name={handle} src={me.image} size={32} />
          <strong class="truncate">{handle}</strong>
        </div>
        <div class="spread">
          <h3>Your repositories</h3>
          <Button size="sm" variant="primary" icon="plus" href="/new">New</Button>
        </div>
        <div class="search-input">
          <Icon name="search" />
          <input class="input input-sm" placeholder="Find a repository…" value={filter} onInput={(event) => setFilter(event.currentTarget.value)} aria-label="Find a repository" />
        </div>
        {mine.loading && !mine.data ? <Skeleton rows={4} /> : (
          <div>
            {own.map((repo) => (
              <a key={repo.id} class="repo-mini" href={`/${repo.owner_slug}/${repo.name}`}>
                <Avatar name={repo.owner_slug} size={18} square />
                <span>{repo.owner_slug}/{repo.name}</span>
                {repo.visibility === "private" && <Icon name="lock" size={12} class="muted" />}
              </a>
            ))}
            {!own.length && !mine.loading && <p class="muted small">{filter ? "No matches." : "You have no repositories yet."}</p>}
          </div>
        )}
        {me.organizations.length > 0 && (
          <>
            <h3 style={{ marginTop: "12px" }}>Organizations</h3>
            {me.organizations.map((org) => (
              <a key={org.id} class="repo-mini" href={`/${org.slug}`}>
                <Avatar name={org.name} size={18} square />
                <span>{org.name}</span>
              </a>
            ))}
          </>
        )}
      </aside>
      <div class="stack">
        <div class="agent-hero">
          <div>
            <h2><Icon name="bot" size={20} class="purple" />Put your agents to work</h2>
            <p>
              Register an agent on a repository, then assign it issues or @mention it. It gets an isolated workspace and
              opens a pull request for you to review. Or connect your MCP client and work from your editor.
            </p>
          </div>
          <div class="row-flex wrap">
            <Button href="/settings/mcp" icon="plug">Connect MCP</Button>
            <Button href="/docs/agents" variant="ghost">Learn how</Button>
          </div>
        </div>
        <section>
          <h2 class="section-title">Recently updated</h2>
          <ErrorState error={recent.error} retry={recent.reload} />
          {recent.loading && !recent.data ? <div class="box"><Skeleton rows={6} /></div> : recent.data?.repositories.length ? (
            <RepoList repos={recent.data.repositories} />
          ) : (
            <div class="box">
              <div class="empty">
                <div class="empty-icon"><Icon name="repo" size={22} /></div>
                <h3>Create your first repository</h3>
                <p>Start empty, add a README, or import an existing public repository from any Git host.</p>
                <div class="row-flex">
                  <Button variant="primary" href="/new">New repository</Button>
                  <Button href="/new/import">Import</Button>
                </div>
              </div>
            </div>
          )}
          {recent.data?.hasMore && <p class="mt"><a href="/explore">Explore more repositories</a></p>}
        </section>
      </div>
    </div>
  );
}
