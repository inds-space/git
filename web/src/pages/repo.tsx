// Repository layout: header, tabs and the page for the current sub-path.

import { lazy, Suspense } from "preact/compat";
import { useEffect, useMemo, useState } from "preact/hooks";
import { api, ApiError, qs, repoApi, useApi } from "../lib/api";
import { count } from "../lib/format";
import { RepoContext, permits, useBranches, useRepo, type RepoCtx } from "../lib/repo";
import { match, navigate } from "../lib/router";
import { ownerChoices, signIn, useMe } from "../lib/session";
import type { Repo, RepoInfo, ThreadList } from "../lib/types";
import { Button, Dialog, ErrorState, Field, Loading, Notice, Skeleton, Tabs, toastError, type TabItem } from "../ui/core";
import { Icon } from "../ui/icons";
import { VisibilityBadge } from "../ui/repo-list";
import { CodePage } from "./code";

const Commits = lazy(() => import("./commits").then((m) => ({ default: m.Commits })));
const CommitPage = lazy(() => import("./commits").then((m) => ({ default: m.CommitPage })));
const Branches = lazy(() => import("./branches").then((m) => ({ default: m.Branches })));
const Compare = lazy(() => import("./compare").then((m) => ({ default: m.Compare })));
const ThreadListPage = lazy(() => import("./threads").then((m) => ({ default: m.ThreadListPage })));
const ThreadPage = lazy(() => import("./threads").then((m) => ({ default: m.ThreadPage })));
const NewThread = lazy(() => import("./threads").then((m) => ({ default: m.NewThread })));
const PullList = lazy(() => import("./pulls").then((m) => ({ default: m.PullList })));
const PullPage = lazy(() => import("./pulls").then((m) => ({ default: m.PullPage })));
const Releases = lazy(() => import("./releases").then((m) => ({ default: m.Releases })));
const ReleasePage = lazy(() => import("./releases").then((m) => ({ default: m.ReleasePage })));
const ReleaseForm = lazy(() => import("./releases").then((m) => ({ default: m.ReleaseForm })));
const Wiki = lazy(() => import("./wiki").then((m) => ({ default: m.Wiki })));
const RepoSettings = lazy(() => import("./repo-settings").then((m) => ({ default: m.RepoSettings })));
const AgentsPage = lazy(() => import("./agents").then((m) => ({ default: m.AgentsPage })));
const Editor = lazy(() => import("./editor").then((m) => ({ default: m.Editor })));
const Upload = lazy(() => import("./editor").then((m) => ({ default: m.Upload })));
const RepoSearch = lazy(() => import("./repo-search").then((m) => ({ default: m.RepoSearch })));
const People = lazy(() => import("./people").then((m) => ({ default: m.People })));

export function RepoPage({ owner, name, rest }: { owner: string; name: string; rest: string }) {
  const info = useApi<RepoInfo>(repoApi(owner, name));
  const data = info.data;
  const ready = data && data.state === "ready";
  const branches = useBranches(owner, name, !!ready && !data.empty);

  // Renamed or transferred: follow the redirect to the canonical name.
  useEffect(() => {
    if (!data) return;
    const repo = data.repository;
    if (repo.owner_slug !== owner || repo.name !== name) {
      navigate(`/${repo.owner_slug}/${repo.name}${rest ? "/" + rest : ""}${location.search}${location.hash}`, { replace: true });
    }
  }, [data?.repository.owner_slug, data?.repository.name]);

  // Forks and imports finish in the background.
  useEffect(() => {
    if (!data || data.state === "ready") return;
    const timer = setTimeout(info.reload, 2500);
    return () => clearTimeout(timer);
  }, [data]);

  const ctx = useMemo<RepoCtx | null>(() => data ? {
    owner: data.repository.owner_slug,
    name: data.repository.name,
    info: data,
    base: `/${data.repository.owner_slug}/${data.repository.name}`,
    api: (path = "") => repoApi(data.repository.owner_slug, data.repository.name, path),
    can: (needed) => permits(data.permission, needed, !!data.repository.archived),
    branches,
    reload: info.reload,
  } : null, [data, branches]);

  if (info.error && !data) return <div class="container page"><ErrorState error={info.error} retry={info.reload} /></div>;
  if (!ctx || !data) return <RepoSkeleton owner={owner} name={name} />;

  return (
    <RepoContext.Provider value={ctx}>
      <RepoHeader rest={rest} />
      <div class="container page">
        {data.state !== "ready" ? (
          <div class="box">
            <div class="empty">
              <Loading />
              <h3>{data.state === "forking" ? "Forking…" : "Importing…"}</h3>
              <p>This takes a few seconds for most repositories. The page updates when it's ready.</p>
            </div>
          </div>
        ) : (
          <>
            {!!data.repository.archived && (
              <Notice kind="warn" icon="archive" class="mb">This repository is archived. It's read-only: you can clone and browse it, but not push or comment.</Notice>
            )}
            <Suspense fallback={<Loading />}>
              <RepoRoutes rest={rest} />
            </Suspense>
          </>
        )}
      </div>
    </RepoContext.Provider>
  );
}

function RepoSkeleton({ owner, name }: { owner: string; name: string }) {
  return (
    <>
      <div class="repo-head">
        <div class="container">
          <div class="repo-title-row">
            <div class="repo-title"><Icon name="repo" /><a href={`/${owner}`}>{owner}</a><span class="sep">/</span><strong>{name}</strong></div>
          </div>
          <div style={{ height: "48px" }} />
        </div>
      </div>
      <div class="container page"><Skeleton rows={6} /></div>
    </>
  );
}

function RepoRoutes({ rest }: { rest: string }) {
  const path = "/" + rest;
  const p = (pattern: string) => match(pattern, path);
  let m: Record<string, string> | null = null;

  if (path === "/" || (m = p("/tree/*")) || p("/tree")) return <CodePage kind="tree" rest={m?.["*"] ?? ""} />;
  if ((m = p("/blob/*"))) return <CodePage kind="blob" rest={m["*"]} />;
  if ((m = p("/blame/*"))) return <CodePage kind="blame" rest={m["*"]} />;
  if ((m = p("/commits/*")) || p("/commits")) return <Commits rest={m?.["*"] ?? ""} />;
  if ((m = p("/commit/:sha"))) return <CommitPage sha={m.sha} />;
  if (p("/branches")) return <Branches tab="branches" />;
  if (p("/tags")) return <Branches tab="tags" />;
  if ((m = p("/compare/*")) || p("/compare")) return <Compare spec={m?.["*"] ?? ""} />;
  if ((m = p("/edit/*"))) return <Editor mode="edit" rest={m["*"]} />;
  if ((m = p("/new/*"))) return <Editor mode="new" rest={m["*"]} />;
  if ((m = p("/upload/*"))) return <Upload rest={m["*"]} />;
  if (p("/search")) return <RepoSearch />;

  if (p("/issues")) return <ThreadListPage kind="issue" />;
  if (p("/issues/new")) return <NewThread kind="issue" />;
  if ((m = p("/issues/:n"))) return <ThreadPage kind="issue" number={m.n} />;
  if (p("/discussions")) return <ThreadListPage kind="discussion" />;
  if (p("/discussions/new")) return <NewThread kind="discussion" />;
  if ((m = p("/discussions/:n"))) return <ThreadPage kind="discussion" number={m.n} />;
  if (p("/pulls")) return <PullList />;
  if ((m = p("/pull/:n"))) return <PullPage number={m.n} tab="conversation" />;
  if ((m = p("/pull/:n/commits"))) return <PullPage number={m.n} tab="commits" />;
  if ((m = p("/pull/:n/files"))) return <PullPage number={m.n} tab="files" />;

  if (p("/releases")) return <Releases />;
  if (p("/releases/new")) return <ReleaseForm />;
  if ((m = p("/releases/edit/:id"))) return <ReleaseForm id={m.id} />;
  if ((m = p("/releases/tag/*"))) return <ReleasePage tag={m["*"]} />;
  if (p("/wiki")) return <Wiki slug={null} mode="view" />;
  if (p("/wiki/_new")) return <Wiki slug={null} mode="new" />;
  if ((m = p("/wiki/:slug"))) return <Wiki slug={m.slug} mode="view" />;
  if ((m = p("/wiki/:slug/edit"))) return <Wiki slug={m.slug} mode="edit" />;
  if (p("/agents")) return <AgentsPage />;
  if (p("/forks")) return <People kind="forks" />;
  if (p("/stargazers")) return <People kind="stargazers" />;
  if (p("/settings")) return <RepoSettings section="general" />;
  if ((m = p("/settings/:section"))) return <RepoSettings section={m.section} />;
  return <ErrorState error={new ApiError(404, "Not found")} />;
}

function useCounts(enabled: boolean) {
  const { api: path } = useRepo();
  const issues = useApi<ThreadList>(enabled ? path("/issues" + qs({ per_page: 1 })) : null);
  const pulls = useApi<ThreadList>(enabled ? path("/pulls" + qs({ per_page: 1 })) : null);
  return { issues: issues.data?.counts.open, pulls: pulls.data?.counts.open };
}

function RepoHeader({ rest }: { rest: string }) {
  const ctx = useRepo();
  const { info, base } = ctx;
  const repo = info.repository;
  const section = rest.split("/")[0];
  const counts = useCounts(info.state === "ready");
  const is = (...names: string[]) => names.includes(section);

  const tabs: TabItem[] = [
    { href: base, label: "Code", icon: "code", active: is("", "tree", "blob", "blame", "commits", "commit", "branches", "tags", "compare", "edit", "new", "upload", "search", "forks", "stargazers") },
    { href: `${base}/issues`, label: "Issues", icon: "issue", count: counts.issues, active: is("issues") },
    { href: `${base}/pulls`, label: "Pull requests", icon: "pull", count: counts.pulls, active: is("pulls", "pull") },
    { href: `${base}/agents`, label: "Agents", icon: "bot", active: is("agents") },
    { href: `${base}/discussions`, label: "Discussions", icon: "discussion", active: is("discussions") },
    { href: `${base}/wiki`, label: "Wiki", icon: "wiki", active: is("wiki") },
    { href: `${base}/releases`, label: "Releases", icon: "tag", active: is("releases") },
  ];
  if (ctx.can("admin") || (info.permission === "admin")) tabs.push({ href: `${base}/settings`, label: "Settings", icon: "settings", active: is("settings") });

  return (
    <div class="repo-head">
      <div class="container">
        <div class="repo-title-row">
          <div>
            <div class="repo-title">
              <Icon name={repo.parent_id ? "fork" : "repo"} />
              <a href={`/${repo.owner_slug}`}>{repo.owner_slug}</a>
              <span class="sep">/</span>
              <strong><a href={base}>{repo.name}</a></strong>
              <VisibilityBadge repo={repo} />
            </div>
            {info.parent && <p class="repo-sub">forked from <a href={`/${info.parent.fullName}`}>{info.parent.fullName}</a></p>}
            {repo.source_url && !info.parent && <p class="repo-sub">imported from <a href={repo.source_url} target="_blank" rel="noopener nofollow">{repo.source_url.replace(/^https:\/\//, "")}</a></p>}
          </div>
          <div class="repo-actions">
            <ForkButton repo={repo} />
            <StarButton />
          </div>
        </div>
        <Tabs items={tabs} />
      </div>
    </div>
  );
}

function StarButton() {
  const ctx = useRepo();
  const me = useMe();
  const repo = ctx.info.repository;
  const [starred, setStarred] = useState(ctx.info.viewer.starred);
  const [stars, setStars] = useState(repo.star_count);
  useEffect(() => {
    setStarred(ctx.info.viewer.starred);
    setStars(repo.star_count);
  }, [ctx.info]);
  const toggle = async () => {
    if (!me) return signIn();
    const next = !starred;
    setStarred(next);
    setStars((value) => value + (next ? 1 : -1));
    try {
      await api(ctx.api("/star"), { method: next ? "PUT" : "DELETE" });
    } catch (error) {
      setStarred(!next);
      setStars((value) => value - (next ? 1 : -1));
      toastError(error);
    }
  };
  return (
    <div class="btn-group">
      <Button size="sm" onClick={toggle} aria-pressed={starred}>
        <Icon name="star" class={starred ? "warn" : undefined} />
        {starred ? "Starred" : "Star"}
      </Button>
      <Button size="sm" href={`${ctx.base}/stargazers`} aria-label={`${stars} stars`}>{count(stars)}</Button>
    </div>
  );
}

function ForkButton({ repo }: { repo: Repo }) {
  const ctx = useRepo();
  const me = useMe();
  const [open, setOpen] = useState(false);
  const choices = me ? ownerChoices(me) : [];
  const [owner, setOwner] = useState("");
  const [name, setName] = useState(repo.name);
  const [onlyDefault, setOnlyDefault] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = choices.find((choice) => choice.slug === owner) ?? choices.find((choice) => choice.slug !== repo.owner_slug) ?? choices[0];

  const submit = async () => {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ repository: Repo }>(ctx.api("/forks"), { body: { owner: target.slug, ownerType: target.type, name, defaultBranchOnly: onlyDefault } });
      setOpen(false);
      navigate(`/${result.repository.owner_slug}/${result.repository.name}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Fork failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div class="btn-group">
        <Button size="sm" icon="fork" disabled={ctx.info.empty} onClick={() => (me ? setOpen(true) : signIn())}>Fork</Button>
        <Button size="sm" href={`${ctx.base}/forks`} aria-label={`${repo.fork_count} forks`}>{count(repo.fork_count)}</Button>
      </div>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Fork ${repo.owner_slug}/${repo.name}`}
        footer={<><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" busy={busy} disabled={!target || !name} onClick={submit}>Create fork</Button></>}
      >
        <p class="text-2">A fork is your own copy of this repository. Push to it freely, then open a pull request back to {repo.owner_slug}/{repo.name}.</p>
        {!choices.length ? <Notice kind="warn">Your account needs a username before you can own repositories.</Notice> : (
          <>
            <div class="row-flex" style={{ alignItems: "flex-end" }}>
              <Field label="Owner">
                <select class="input" value={target?.slug} onChange={(event) => setOwner(event.currentTarget.value)}>
                  {choices.map((choice) => <option key={choice.slug} value={choice.slug}>{choice.label}</option>)}
                </select>
              </Field>
              <span class="muted" style={{ fontSize: "20px", paddingBottom: "4px" }}>/</span>
              <div class="grow"><Field label="Name"><input class="input" value={name} onInput={(event) => setName(event.currentTarget.value)} /></Field></div>
            </div>
            <label class="check">
              <input type="checkbox" checked={onlyDefault} onChange={(event) => setOnlyDefault(event.currentTarget.checked)} />
              <span>Copy the {repo.default_branch} branch only</span>
            </label>
          </>
        )}
        {error && <Notice kind="error">{error}</Notice>}
      </Dialog>
    </>
  );
}
