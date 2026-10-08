import { useEffect, useState } from "preact/hooks";
import { api, qs } from "../lib/api";
import { encodePath, shortSha, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { Avatar, Badge, Button, Dialog, Empty, ErrorState, Field, Notice, Skeleton, Tabs, Time, toast, toastError, useConfirm } from "../ui/core";
import { RefPicker, treeHref } from "../ui/git";
import { Icon } from "../ui/icons";

export function Branches({ tab }: { tab: "branches" | "tags" }) {
  const ctx = useRepo();
  const data = ctx.branches.data;
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  useEffect(() => title(`${tab === "branches" ? "Branches" : "Tags"} · ${ctx.owner}/${ctx.name}`), [tab]);

  const remove = async (name: string) => {
    const ok = await confirm({ title: `Delete branch ${name}?`, body: <p>Commits only on this branch become unreachable. Open pull requests from it can no longer be merged.</p>, action: "Delete branch" });
    if (!ok) return;
    try {
      await api(ctx.api("/branches" + qs({ name })), { method: "DELETE" });
      toast(`Deleted ${name}`);
      ctx.branches.reload();
    } catch (error) {
      toastError(error);
    }
  };

  const needle = filter.trim().toLowerCase();
  const branches = (data?.branches ?? []).filter((branch) => branch.name.toLowerCase().includes(needle));
  const tags = (data?.tags ?? []).filter((tag) => tag.name.toLowerCase().includes(needle));

  return (
    <>
      {confirmDialog}
      <div class="subtabs">
        <Tabs items={[
          { href: `${ctx.base}/branches`, label: "Branches", icon: "branch", count: data?.branches.length, active: tab === "branches" },
          { href: `${ctx.base}/tags`, label: "Tags", icon: "tag", count: data?.tags.length, active: tab === "tags" },
        ]} />
      </div>
      <div class="toolbar">
        <div class="search-input">
          <Icon name="search" />
          <input class="input" placeholder={`Search ${tab}…`} value={filter} onInput={(event) => setFilter(event.currentTarget.value)} aria-label={`Search ${tab}`} />
        </div>
        {tab === "branches" && ctx.can("write") && <Button variant="primary" icon="branch" onClick={() => setCreating(true)}>New branch</Button>}
        {tab === "tags" && ctx.can("write") && <Button href={`${ctx.base}/releases/new`} icon="tag">New release</Button>}
      </div>
      <ErrorState error={ctx.branches.error} retry={ctx.branches.reload} />
      {!data ? (!ctx.branches.error && <div class="box"><Skeleton rows={6} /></div>) : tab === "branches" ? (
        branches.length ? (
          <ul class="list box">
            {branches.map((branch) => (
              <li key={branch.name}>
                <div class="list-item" style={{ alignItems: "center" }}>
                  <Icon name="branch" class="list-icon muted" />
                  <div class="list-main">
                    <div class="row-flex wrap">
                      <a class="branch-pill" href={treeHref(ctx.base, branch.name, "")}>{branch.name}</a>
                      {branch.default && <Badge kind="accent">Default</Badge>}
                    </div>
                    {branch.commit && (
                      <div class="list-meta">
                        <Avatar name={branch.commit.author.name} size={14} />
                        <span>Updated <Time value={branch.commit.committer.date} /> by {branch.commit.author.name}</span>
                        <a class="sha" href={`${ctx.base}/commit/${branch.sha}`}>{shortSha(branch.sha)}</a>
                        <span class="truncate" style={{ maxWidth: "360px" }}>{branch.commit.subject}</span>
                      </div>
                    )}
                  </div>
                  <div class="row-flex">
                    {!branch.default && <Button size="sm" icon="pull" href={`${ctx.base}/compare/${encodePath(data.defaultBranch ?? "")}...${encodePath(branch.name)}`}>Compare</Button>}
                    {!branch.default && ctx.can("write") && <Button size="sm" variant="ghost" icon="trash" aria-label={`Delete ${branch.name}`} title="Delete branch" onClick={() => remove(branch.name)} />}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : <div class="box"><Empty icon="branch" title={needle ? "No matching branches" : "No branches"} /></div>
      ) : tags.length ? (
        <ul class="list box">
          {tags.map((tag) => (
            <li key={tag.name}>
              <div class="list-item" style={{ alignItems: "center" }}>
                <Icon name="tag" class="list-icon muted" />
                <div class="list-main">
                  <a class="list-title" href={treeHref(ctx.base, tag.name, "")}>{tag.name}</a>
                  <div class="list-meta"><a class="sha" href={`${ctx.base}/commit/${tag.sha}`}>{shortSha(tag.sha)}</a></div>
                </div>
                <div class="row-flex">
                  <Button size="sm" variant="ghost" href={`${ctx.base}/releases/tag/${encodePath(tag.name)}`}>Release</Button>
                  <Button size="sm" variant="ghost" icon="download" href={`${ctx.api("/archive")}?ref=${encodeURIComponent(tag.name)}&format=zip`} native download aria-label="Download ZIP" title="Download ZIP" />
                </div>
              </div>
            </li>
          ))}
        </ul>
      ) : <div class="box"><Empty icon="tag" title={needle ? "No matching tags" : "No tags yet"}><p>Tags mark releases. Create one with <code>git tag v1.0 && git push --tags</code> or by publishing a release.</p></Empty></div>}
      <NewBranchDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function NewBranchDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ctx = useRepo();
  const [name, setName] = useState("");
  const [from, setFrom] = useState(ctx.branches.data?.defaultBranch ?? ctx.info.repository.default_branch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api(ctx.api("/branches"), { body: { name: name.trim(), from } });
      toast(`Created ${name.trim()}`);
      ctx.branches.reload();
      setName("");
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the branch");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title="Create a branch" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} disabled={!name.trim()} onClick={submit}>Create branch</Button></>}>
      <Field label="Branch name"><input class="input input-mono" value={name} onInput={(event) => setName(event.currentTarget.value)} placeholder="feature/my-change" autoFocus /></Field>
      <Field label="Source"><div><RefPicker value={from} onSelect={setFrom} label="Branch from" allowCreate={false} /></div></Field>
      {error && <Notice kind="error">{error}</Notice>}
    </Dialog>
  );
}
