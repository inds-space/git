import { useEffect, useState } from "preact/hooks";
import { api, useApi } from "../lib/api";
import { title } from "../lib/format";
import { useRepo } from "../lib/repo";
import { navigate } from "../lib/router";
import type { WikiPage } from "../lib/types";
import { Button, Empty, ErrorState, Field, Markdown, MarkdownEditor, Notice, Skeleton, Time, toast, toastError, useConfirm } from "../ui/core";
import { Icon } from "../ui/icons";

function slugify(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
}

export function Wiki({ slug, mode }: { slug: string | null; mode: "view" | "edit" | "new" }) {
  const ctx = useRepo();
  const pages = useApi<{ pages: WikiPage[] }>(ctx.api("/wiki"));
  const current = slug ?? (mode === "view" ? pages.data?.pages[0]?.slug ?? null : null);
  const page = useApi<{ page: WikiPage }>(current && mode !== "new" ? ctx.api(`/wiki/${current}`) : null);
  useEffect(() => title(`${page.data?.page.title ?? "Wiki"} · ${ctx.owner}/${ctx.name}`), [page.data]);

  const sidebar = (
    <aside class="box">
      <div class="box-head"><h3>Pages <span class="counter">{pages.data?.pages.length ?? 0}</span></h3></div>
      <nav class="wiki-pages box-body" style={{ padding: "8px" }}>
        {pages.data?.pages.map((item) => <a key={item.slug} href={`${ctx.base}/wiki/${item.slug}`} aria-current={item.slug === current ? "page" : undefined}>{item.title}</a>)}
        {!pages.data?.pages.length && <p class="muted small" style={{ padding: "6px 10px" }}>No pages yet.</p>}
      </nav>
    </aside>
  );

  if (mode !== "view") return <WikiEditor slug={mode === "edit" ? slug : null} existing={page.data?.page} loading={mode === "edit" && page.loading && !page.data} />;
  if (pages.loading && !pages.data) return <Skeleton rows={6} />;
  if (!pages.data?.pages.length) {
    return (
      <div class="box">
        <Empty icon="wiki" title="Welcome to the wiki">
          <p>Wikis hold long-form documentation for this project: guides, decisions, runbooks.</p>
          {ctx.can("write") && <Button variant="primary" href={`${ctx.base}/wiki/_new`}>Create the first page</Button>}
        </Empty>
      </div>
    );
  }

  return (
    <div class="wiki-layout">
      <div>
        <ErrorState error={page.error} retry={page.reload} />
        {page.loading && !page.data ? <Skeleton rows={8} /> : page.data && (
          <>
            <div class="page-head">
              <div>
                <h1>{page.data.page.title}</h1>
                <p class="small">{page.data.page.author_name} edited this page <Time value={page.data.page.updated_at} /></p>
              </div>
              {ctx.can("write") && (
                <div class="row-flex">
                  <Button href={`${ctx.base}/wiki/${page.data.page.slug}/edit`} icon="pencil">Edit</Button>
                  <Button variant="primary" href={`${ctx.base}/wiki/_new`}>New page</Button>
                </div>
              )}
            </div>
            <div class="box readme-body">
              {page.data.page.content?.trim() ? <Markdown source={page.data.page.content} ctx={{ owner: ctx.owner, repo: ctx.name }} /> : <p class="muted">This page is empty.</p>}
            </div>
          </>
        )}
      </div>
      {sidebar}
    </div>
  );
}

function WikiEditor({ slug, existing, loading }: { slug: string | null; existing?: WikiPage; loading: boolean }) {
  const ctx = useRepo();
  const [pageTitle, setPageTitle] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, confirmDialog] = useConfirm();
  useEffect(() => {
    if (existing) {
      setPageTitle(existing.title);
      setContent(existing.content ?? "");
    }
  }, [existing?.slug]);

  if (!ctx.can("write")) return <Notice kind="warn">You need write access to edit the wiki.</Notice>;
  if (loading) return <Skeleton rows={8} />;
  const target = slug ?? (slugify(pageTitle) || "");

  const save = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await api(ctx.api(`/wiki/${target}`), { method: "PUT", body: { title: pageTitle.trim(), content } });
      toast("Page saved");
      navigate(`${ctx.base}/wiki/${target}`);
    } catch (error) {
      toastError(error);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!slug || !(await confirm({ title: `Delete “${pageTitle}”?`, body: <p>The page is removed for everyone.</p>, action: "Delete page" }))) return;
    try {
      await api(ctx.api(`/wiki/${slug}`), { method: "DELETE" });
      navigate(`${ctx.base}/wiki`);
    } catch (error) {
      toastError(error);
    }
  };

  return (
    <div class="container-narrow" style={{ margin: "0 auto" }}>
      {confirmDialog}
      <div class="page-head"><div><h1>{slug ? `Editing ${existing?.title ?? slug}` : "New wiki page"}</h1></div></div>
      <div class="box box-body form">
        <Field label="Title" hint={!slug && target ? <>Address: <code>{ctx.base}/wiki/{target}</code></> : undefined}>
          <input class="input" value={pageTitle} onInput={(event) => setPageTitle(event.currentTarget.value)} autoFocus={!slug} placeholder="Home" />
        </Field>
        <MarkdownEditor value={content} onInput={setContent} ctx={{ owner: ctx.owner, repo: ctx.name }} minRows={18} label="Content" placeholder="Write in Markdown." onSubmit={save} />
        <div class="form-actions">
          {slug && <Button variant="outline-danger" icon="trash" onClick={remove} class="mr-auto">Delete page</Button>}
          <span class="grow" />
          <Button href={slug ? `${ctx.base}/wiki/${slug}` : `${ctx.base}/wiki`}>Cancel</Button>
          <Button variant="primary" busy={busy} disabled={!pageTitle.trim() || !target} onClick={save}><Icon name="check" />Save page</Button>
        </div>
      </div>
    </div>
  );
}
