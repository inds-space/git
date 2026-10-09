import { useEffect, useRef, useState } from "preact/hooks";
import { api, apiHeaders, invalidate, useApi } from "../lib/api";
import { bytes, encodePath, shortSha, title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import type { Release } from "../lib/types";
import { Badge, Button, Empty, ErrorState, Field, Markdown, MarkdownEditor, Notice, Skeleton, Time, toast, toastError, useConfirm } from "../ui/core";
import { RefPicker } from "../ui/git";
import { Icon } from "../ui/icons";

function ReleaseBody({ release, latest, standalone }: { release: Release; latest?: boolean; standalone?: boolean }) {
  const ctx = useRepo();
  const [confirm, confirmDialog] = useConfirm();
  const remove = async () => {
    if (!(await confirm({ title: `Delete ${release.name}?`, body: <p>The release and its files are deleted. The tag <code>{release.tag}</code> stays.</p>, action: "Delete release" }))) return;
    try {
      await api(ctx.api(`/releases/${release.id}`), { method: "DELETE" });
      toast("Release deleted");
      navigate(`${ctx.base}/releases`);
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <div class="release">
      {confirmDialog}
      <div class="release-side">
        <span><Time value={release.published_at ?? release.created_at} /></span>
        <a href={`${ctx.base}/tree/${encodePath(release.tag)}`}><Icon name="tag" />{release.tag}</a>
        {release.target_sha && <a href={`${ctx.base}/commit/${release.target_sha}`}><Icon name="commit" /><span class="sha">{shortSha(release.target_sha)}</span></a>}
      </div>
      <div class="box">
        <div class="box-body stack">
          <div class="spread">
            <div class="row-flex wrap">
              <h2 style={{ fontSize: "22px" }}>{standalone ? release.name : <a class="link-plain" href={`${ctx.base}/releases/tag/${encodePath(release.tag)}`}>{release.name}</a>}</h2>
              {latest && <Badge kind="good">Latest</Badge>}
              {release.prerelease && <Badge kind="warn">Pre-release</Badge>}
              {release.draft && <Badge kind="muted">Draft</Badge>}
            </div>
            {ctx.can("write") && (
              <div class="row-flex">
                <Button size="sm" variant="ghost" icon="pencil" aria-label="Edit release" href={`${ctx.base}/releases/edit/${release.id}`} />
                <Button size="sm" variant="ghost" icon="trash" aria-label="Delete release" onClick={remove} />
              </div>
            )}
          </div>
          <p class="muted small">{release.author} released this <Time value={release.published_at ?? release.created_at} /></p>
          {release.body.trim() ? <Markdown source={release.body} ctx={{ owner: ctx.owner, repo: ctx.name, ref: release.tag }} /> : <p class="muted">No release notes.</p>}
          <div class="box assets">
            <div class="box-head"><h3>Assets <span class="counter">{release.assets.length + 2}</span></h3></div>
            {release.assets.map((asset) => (
              <div key={asset.id} class="asset">
                <Icon name="release" class="muted" />
                <a class="grow truncate" href={asset.url} data-native download>{asset.name}</a>
                <span class="muted">{bytes(asset.size)}</span>
                <span class="muted hide-sm">{asset.download_count} downloads</span>
              </div>
            ))}
            <div class="asset"><Icon name="archive" class="muted" /><a class="grow" href={release.zipball_url} data-native download>Source code (zip)</a></div>
            <div class="asset"><Icon name="archive" class="muted" /><a class="grow" href={release.tarball_url} data-native download>Source code (tar.gz)</a></div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Releases() {
  const ctx = useRepo();
  const releases = useApi<{ releases: Release[]; hasMore: boolean }>(ctx.api("/releases"));
  useEffect(() => title(`Releases · ${ctx.owner}/${ctx.name}`), []);
  const latestId = releases.data?.releases.find((release) => !release.draft && !release.prerelease)?.id;
  return (
    <>
      <div class="page-head">
        <div>
          <h1>Releases</h1>
          <p>Versioned snapshots with notes and downloadable files.</p>
        </div>
        <div class="row-flex">
          <Button href={`${ctx.base}/tags`} icon="tag">Tags</Button>
          {ctx.can("write") && <Button variant="primary" href={`${ctx.base}/releases/new`}>Draft a new release</Button>}
        </div>
      </div>
      <ErrorState error={releases.error} retry={releases.reload} />
      {releases.loading && !releases.data ? <Skeleton rows={6} /> : releases.data?.releases.length ? (
        releases.data.releases.map((release) => <ReleaseBody key={release.id} release={release} latest={release.id === latestId} />)
      ) : releases.data && (
        <div class="box"><Empty icon="tag" title="No releases yet">
          <p>Releases package a tag with notes and files, like binaries or bundles.</p>
          {ctx.can("write") && <Button variant="primary" href={`${ctx.base}/releases/new`}>Create the first release</Button>}
        </Empty></div>
      )}
    </>
  );
}

export function ReleasePage({ tag }: { tag: string }) {
  const ctx = useRepo();
  const release = useApi<{ release: Release }>(ctx.api(`/releases/tags/${encodeURIComponent(tag)}`));
  useEffect(() => title(`${release.data?.release.name ?? tag} · ${ctx.owner}/${ctx.name}`), [release.data]);
  return (
    <>
      <p class="mb"><a href={`${ctx.base}/releases`}><Icon name="arrowLeft" /> All releases</a></p>
      {release.error?.status === 404 ? (
        <div class="box"><Empty icon="tag" title={`No release for ${tag}`}>
          <p>The tag exists without release notes.</p>
          {ctx.can("write") && <Button variant="primary" href={`${ctx.base}/releases/new?tag=${encodeURIComponent(tag)}`}>Create a release from {tag}</Button>}
        </Empty></div>
      ) : <ErrorState error={release.error} />}
      {release.data && <ReleaseBody release={release.data.release} standalone />}
    </>
  );
}

export function ReleaseForm({ id }: { id?: string }) {
  const ctx = useRepo();
  const existing = useApi<{ release: Release }>(id ? ctx.api(`/releases/${id}`) : null);
  const params = new URLSearchParams(location.search);
  const [tag, setTag] = useState(params.get("tag") ?? "");
  const [target, setTarget] = useState(ctx.branches.data?.defaultBranch ?? ctx.info.repository.default_branch);
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [prerelease, setPrerelease] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const release = existing.data?.release;

  useEffect(() => {
    if (!release) return;
    setTag(release.tag);
    setName(release.name === release.tag ? "" : release.name);
    setBody(release.body);
    setPrerelease(release.prerelease);
  }, [release?.id]);
  useEffect(() => title(id ? "Edit release" : "New release"), [id]);

  if (!ctx.can("write")) return <Notice kind="warn">You need write access to publish releases.</Notice>;
  const tagExists = !!ctx.branches.data?.tags.some((item) => item.name === tag.trim());

  const save = async (draft: boolean) => {
    setBusy(true);
    setError(null);
    try {
      let saved: Release;
      if (release) {
        saved = (await api<{ release: Release }>(ctx.api(`/releases/${release.id}`), { method: "PATCH", body: { name, body, prerelease, draft } })).release;
      } else {
        saved = (await api<{ release: Release }>(ctx.api("/releases"), { body: { tag: tag.trim(), target: tagExists ? undefined : target, name, body, prerelease, draft } })).release;
      }
      for (const [index, file] of files.entries()) {
        setProgress(`Uploading ${file.name} (${index + 1}/${files.length})…`);
        const response = await fetch(ctx.api(`/releases/${saved.id}/assets/${encodeURIComponent(file.name)}`), {
          method: "PUT",
          headers: apiHeaders({ "content-type": file.type || "application/octet-stream" }),
          body: file,
          credentials: "same-origin",
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(`${file.name}: ${(data as { error?: string }).error ?? response.statusText}`);
        }
      }
      invalidate(ctx.api());
      ctx.branches.reload();
      toast(draft ? "Draft saved" : "Release published");
      navigate(`${ctx.base}/releases/tag/${encodePath(saved.tag)}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the release");
    } finally {
      setBusy(false);
      setProgress("");
    }
  };

  const removeAsset = async (name: string) => {
    if (!release) return;
    try {
      await api(ctx.api(`/releases/${release.id}/assets/${encodeURIComponent(name)}`), { method: "DELETE" });
      existing.reload();
    } catch (caught) {
      toastError(caught);
    }
  };

  if (id && !release) return existing.error ? <ErrorState error={existing.error} /> : <Skeleton rows={6} />;

  return (
    <div class="container-narrow" style={{ margin: "0 auto" }}>
      <div class="page-head"><div><h1>{release ? `Edit ${release.name}` : "New release"}</h1></div></div>
      <div class="box box-body form">
        <div class="row-flex wrap" style={{ alignItems: "flex-end" }}>
          <Field label="Tag" hint={release ? "Tags can't change after publishing." : tagExists ? "Existing tag" : tag.trim() ? "A new tag is created when you publish." : "For example v1.0.0"}>
            <input class="input input-mono" value={tag} onInput={(event) => setTag(event.currentTarget.value)} disabled={!!release} placeholder="v1.0.0" />
          </Field>
          {!release && !tagExists && (
            <Field label="Target"><div><RefPicker value={target} onSelect={setTarget} label="Tag which branch?" allowCreate={false} /></div></Field>
          )}
        </div>
        <Field label="Title"><input class="input" value={name} onInput={(event) => setName(event.currentTarget.value)} placeholder={tag || "Release title"} /></Field>
        <div class="field">
          <span class="field-label">Release notes</span>
          <MarkdownEditor value={body} onInput={setBody} ctx={{ owner: ctx.owner, repo: ctx.name }} minRows={10} label="Release notes" placeholder="What changed? #123 and @mentions link automatically." />
        </div>
        <div class="field">
          <span class="field-label">Files</span>
          {release?.assets.map((asset) => (
            <div key={asset.id} class="row-flex">
              <Icon name="release" class="muted" />
              <span class="grow truncate">{asset.name}</span>
              <span class="muted small">{bytes(asset.size)}</span>
              <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${asset.name}`} onClick={() => removeAsset(asset.name)} />
            </div>
          ))}
          {files.map((file) => (
            <div key={file.name} class="row-flex">
              <Icon name="upload" class="muted" />
              <span class="grow truncate">{file.name}</span>
              <span class="muted small">{bytes(file.size)}</span>
              <Button size="sm" variant="ghost" icon="x" aria-label={`Remove ${file.name}`} onClick={() => setFiles((list) => list.filter((item) => item !== file))} />
            </div>
          ))}
          <div class="drop-zone" onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); setFiles((list) => [...list, ...Array.from(event.dataTransfer?.files ?? [])]); }}>
            <Icon name="upload" size={20} />
            <span>Drop files here or <button type="button" class="btn-link btn" onClick={() => input.current?.click()}>choose files</button> (up to 100 MB each)</span>
            <input ref={input} type="file" multiple hidden onChange={(event) => setFiles((list) => [...list, ...Array.from(event.currentTarget.files ?? [])])} />
          </div>
        </div>
        <label class="check">
          <input type="checkbox" checked={prerelease} onChange={(event) => setPrerelease(event.currentTarget.checked)} />
          <span>This is a pre-release<small>Shown as not ready for production; it won't be marked Latest.</small></span>
        </label>
        {progress && <Notice kind="info">{progress}</Notice>}
        {error && <Notice kind="error">{error}</Notice>}
        <div class="form-actions">
          <Button busy={busy} disabled={!tag.trim()} onClick={() => save(true)}>Save draft</Button>
          <Button variant="primary" busy={busy} disabled={!tag.trim()} onClick={() => save(false)}>{release && !release.draft ? "Update release" : "Publish release"}</Button>
        </div>
      </div>
    </div>
  );
}
