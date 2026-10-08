// Compare two refs and open a pull request (also from forks).

import { useEffect, useState } from "preact/hooks";
import { api, ApiError, qs, repoApi, useApi } from "../lib/api";
import { encodePath, plural, shortSha, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate, useLocation } from "../lib/router";
import { signIn, useMe } from "../lib/session";
import type { Branches, Comparison, Pull, Repo } from "../lib/types";
import { Avatar, Button, Empty, ErrorState, MarkdownEditor, Notice, Skeleton, Time } from "../ui/core";
import { blobLink, DiffView } from "../ui/diff";
import { RefPicker } from "../ui/git";
import { Icon } from "../ui/icons";

function parseSpec(spec: string): { base: string; head: string } {
  const index = spec.indexOf("...");
  if (index < 0) return { base: "", head: spec };
  return { base: spec.slice(0, index), head: spec.slice(index + 3) };
}

export function Compare({ spec }: { spec: string }) {
  const ctx = useRepo();
  const me = useMe();
  const { query } = useLocation();
  const defaultBranch = ctx.branches.data?.defaultBranch ?? ctx.info.repository.default_branch;
  const parsed = parseSpec(decodeURIComponent(spec));
  const base = parsed.base || defaultBranch;
  const head = parsed.head;
  const headRepo = query.get("head_repo") ?? "";
  const crossRepo = !!headRepo && headRepo.toLowerCase() !== `${ctx.owner}/${ctx.name}`.toLowerCase();
  const forks = useApi<{ repositories: Repo[] }>(ctx.api("/forks"));
  const [forkOwner, forkName] = headRepo.split("/");
  const forkBranches = useApi<Branches>(crossRepo && forkOwner && forkName ? repoApi(forkOwner, forkName, "/branches") : null);
  const comparison = useApi<Comparison>(head && !crossRepo ? ctx.api("/compare" + qs({ base, head })) : null);
  const openPulls = useApi<{ items: Pull[] }>(head ? ctx.api("/pulls" + qs({ state: "open", per_page: 100 })) : null);
  const existing = openPulls.data?.items.find((pull) => pull.head_branch === head && pull.base_branch === base && (crossRepo ? pull.head_repository?.toLowerCase() === headRepo.toLowerCase() : !pull.cross_repository));

  const [titleText, setTitleText] = useState("");
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; number?: number } | null>(null);

  useEffect(() => title(head ? `Comparing ${base}...${head}` : "Compare changes"), [base, head]);
  useEffect(() => {
    const commits = comparison.data?.commits ?? [];
    if (commits.length === 1) {
      setTitleText(commits[0].subject);
      setBody(commits[0].message.slice(commits[0].subject.length).trim());
    } else if (head && !titleText) {
      setTitleText(head.replace(/^.*\//, "").replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase()));
    }
  }, [comparison.data, head]);

  const go = (nextBase: string, nextHead: string, nextRepo = headRepo) => {
    navigate(`${ctx.base}/compare/${encodePath(nextBase)}...${encodePath(nextHead)}${nextRepo ? qs({ head_repo: nextRepo }) : ""}`, { keepScroll: true });
  };

  const create = async () => {
    if (!me) return signIn();
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ item: Pull }>(ctx.api("/pulls"), { body: { title: titleText.trim(), body, base, head, headRepo: crossRepo ? headRepo : undefined, draft } });
      navigate(`${ctx.base}/pull/${result.item.number}`);
    } catch (caught) {
      const number = caught instanceof ApiError ? (caught.body.number as number | undefined) : undefined;
      setError({ message: caught instanceof Error ? caught.message : "Could not open the pull request", number });
      setBusy(false);
    }
  };

  const data = comparison.data;
  const nothing = data && (data.status === "behind" || !data.commits.length);
  const canOpen = !!head && (crossRepo || (data && !nothing));
  const forkChoices = forks.data?.repositories ?? [];

  return (
    <div class="stack">
      <div class="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h1>{head ? "Open a pull request" : "Compare changes"}</h1>
          <p>Choose two branches to see what changed and start a pull request. You can also compare across forks.</p>
        </div>
      </div>
      <div class="box box-body">
        <div class="row-flex wrap">
          <Icon name="pull" class="muted" />
          <span class="muted small">base</span>
          <RefPicker value={base} onSelect={(ref) => go(ref, head)} label="Choose a base branch" allowCreate={false} />
          <Icon name="arrowLeft" class="muted" />
          {forkChoices.length > 0 && (
            <select class="input input-sm" style={{ width: "auto" }} value={crossRepo ? headRepo : ""} aria-label="Head repository" onChange={(event) => go(base, "", event.currentTarget.value)}>
              <option value="">{ctx.owner}/{ctx.name}</option>
              {forkChoices.map((fork) => <option key={fork.id} value={`${fork.owner_slug}/${fork.name}`}>{fork.owner_slug}/{fork.name}</option>)}
            </select>
          )}
          <span class="muted small">compare</span>
          {crossRepo ? (
            <select class="input input-sm" style={{ width: "auto" }} value={head} aria-label="Head branch" onChange={(event) => go(base, event.currentTarget.value)}>
              <option value="">Choose a branch…</option>
              {(forkBranches.data?.branches ?? []).map((branch) => <option key={branch.name} value={branch.name}>{branch.name}</option>)}
            </select>
          ) : (
            <RefPicker value={head || "choose a branch"} onSelect={(ref) => go(base, ref)} label="Choose a head branch" allowCreate={false} />
          )}
          {data && !nothing && (
            <span class="good small row-flex" style={{ gap: "4px" }}>
              <Icon name="check" />{plural(data.commits.length, "commit")} ahead{data.status === "diverged" ? ", and behind" : ""}
            </span>
          )}
        </div>
      </div>

      {!head ? (
        <div class="box"><Empty icon="pull" title="Pick a branch to compare">
          <p>Pull requests propose merging a branch into {base}. Push a branch first, or let an agent create one.</p>
        </Empty></div>
      ) : (
        <>
          <ErrorState error={comparison.error} retry={comparison.reload} />
          {nothing && <Notice kind="info">There isn't anything to compare: {head} has no commits that {base} doesn't already have.</Notice>}
          {crossRepo && <Notice kind="info" icon="fork">Changes from {headRepo} are copied into this repository when you open the pull request; the diff appears there.</Notice>}
          {existing && (
            <Notice kind="info" icon="pull">
              <span><a href={`${ctx.base}/pull/${existing.number}`}><strong>#{existing.number} {existing.title}</strong></a> already proposes {head} for {base}.</span>
              <Button size="sm" href={`${ctx.base}/pull/${existing.number}`}>View pull request</Button>
            </Notice>
          )}
          {canOpen && !existing && ctx.info.repository.archived === 0 && (
            <div class="composer" style={{ paddingTop: 0 }}>
              {me && <Avatar name={me.username ?? me.name} src={me.image} size={40} />}
              <div class="comment-box">
                <input class="input" style={{ fontSize: "16px", fontWeight: 600 }} value={titleText} onInput={(event) => setTitleText(event.currentTarget.value)} placeholder="Title" aria-label="Title" />
                <MarkdownEditor value={body} onInput={setBody} ctx={{ owner: ctx.owner, repo: ctx.name }} placeholder="Describe the change. “Fixes #12” closes that issue when this merges; @agent asks an agent to help." label="Description" />
                {error && (
                  <Notice kind="error">
                    {error.message}
                    {error.number && <a href={`${ctx.base}/pull/${error.number}`}>View pull request #{error.number}</a>}
                  </Notice>
                )}
                <div class="form-actions">
                  <label class="check" style={{ marginRight: "auto" }}>
                    <input type="checkbox" checked={draft} onChange={(event) => setDraft(event.currentTarget.checked)} />
                    <span>Open as draft<small>Drafts can't be merged until marked ready.</small></span>
                  </label>
                  <Button variant="primary" busy={busy} disabled={!titleText.trim()} onClick={create}>{me ? (draft ? "Open draft pull request" : "Open pull request") : "Sign in to open a pull request"}</Button>
                </div>
              </div>
            </div>
          )}
          {comparison.loading && !data && <div class="box"><Skeleton rows={8} /></div>}
          {data && !nothing && (
            <>
              <div>
                <h2 class="section-title">{plural(data.commits.length, "commit")}</h2>
                <div class="box">
                  {data.commits.slice().reverse().map((commit) => (
                    <div key={commit.sha} class="commit-row">
                      <Avatar name={commit.author.name} size={20} />
                      <div class="grow">
                        <a class="subject" href={`${ctx.base}/commit/${commit.sha}`}>{commit.subject}</a>
                        <div class="meta"><strong>{commit.author.name}</strong> <Time value={commit.committer.date} /></div>
                      </div>
                      <a class="sha-link" href={`${ctx.base}/commit/${commit.sha}`}>{shortSha(commit.sha)}</a>
                    </div>
                  ))}
                </div>
              </div>
              <DiffView files={data.files} truncated={data.truncated} fileHref={blobLink(ctx.base, data.head)} />
            </>
          )}
        </>
      )}
    </div>
  );
}
