import { useEffect, useState } from "preact/hooks";
import { api } from "../lib/api";
import { title } from "../lib/format";
import { navigate } from "../lib/router";
import { ownerChoices, signIn, useSession } from "../lib/session";
import type { Repo } from "../lib/types";
import { Button, Field, Notice, Skeleton } from "../ui/core";
import { Icon } from "../ui/icons";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function nameProblem(name: string): string | null {
  if (!name) return null;
  if (!NAME.test(name) || name.includes("--")) return "Use letters, digits, '.', '_' and '-' (no '--').";
  if (name.toLowerCase().endsWith(".git")) return "Names cannot end with .git.";
  return null;
}

export function NewRepo({ mode }: { mode: "create" | "import" }) {
  const session = useSession();
  const importing = mode === "import";
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [description, setDescription] = useState("");
  const [visibility, setVisibility] = useState<"public" | "private">("private");
  const [readme, setReadme] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => title(importing ? "Import a repository" : "New repository"), [importing]);

  if (session.status === "loading") return <div class="container container-narrow page"><Skeleton rows={5} /></div>;
  if (session.status === "anonymous") {
    return (
      <div class="container container-narrow page">
        <Notice kind="info">
          Sign in with your Cloudflare Access account to create repositories.
          <Button size="sm" variant="primary" onClick={() => signIn()}>Sign in</Button>
        </Notice>
      </div>
    );
  }
  const choices = ownerChoices(session.me);
  const selected = choices.find((choice) => choice.slug === owner) ?? choices[0];
  const problem = nameProblem(name);

  const onUrl = (value: string) => {
    setUrl(value);
    const guess = value.trim().replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "") ?? "";
    if (!name || name === guessFrom(url)) setName(guess);
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (!selected || problem || !name) return;
    setBusy(true);
    setError(null);
    try {
      const body = { name, owner: selected.slug, ownerType: selected.type, description, visibility };
      const result = importing
        ? await api<{ repository: Repo }>("/api/repos/import", { body: { ...body, url: url.trim(), branch: branch.trim() || undefined } })
        : await api<{ repository: Repo }>("/api/repos", { body: { ...body, readme } });
      navigate(`/${result.repository.owner_slug}/${result.repository.name}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not create the repository");
      setBusy(false);
    }
  };

  return (
    <div class="container container-narrow page">
      <div class="page-head">
        <div>
          <h1>{importing ? "Import a repository" : "Create a new repository"}</h1>
          <p>
            {importing
              ? "Copy a public Git repository from any HTTPS host, with its full history. It's a one-time copy; the source isn't kept in sync."
              : "A repository holds your project's files and their history."}{" "}
            {importing ? <a href="/new">Create an empty one instead</a> : <a href="/new/import">Import from another host</a>}
          </p>
        </div>
      </div>
      {!choices.length ? (
        <Notice kind="warn">
          Your Cloudflare Access account needs a username before you can own repositories.{" "}
          <a href="https://internetfirewall.cloudflareaccess.com/" data-native>Set one in your account</a>.
        </Notice>
      ) : (
        <form class="form box box-body" onSubmit={submit}>
          {importing && (
            <>
              <Field label="Source URL" hint="A public https:// clone URL, for example https://github.com/owner/repo.git">
                <input class="input input-mono" type="url" required value={url} onInput={(event) => onUrl(event.currentTarget.value)} placeholder="https://github.com/owner/repo.git" autoFocus />
              </Field>
              <Field label={<>Branch <span class="muted">(optional)</span></>} hint="Leave empty to import every branch and tag.">
                <input class="input input-mono" value={branch} onInput={(event) => setBranch(event.currentTarget.value)} placeholder="main" />
              </Field>
            </>
          )}
          <div class="row-flex wrap" style={{ alignItems: "flex-start" }}>
            <Field label="Owner">
              <select class="input" value={selected?.slug} onChange={(event) => setOwner(event.currentTarget.value)} style={{ minWidth: "180px" }}>
                {choices.map((choice) => <option key={choice.slug} value={choice.slug}>{choice.label}{choice.type === "org" ? " (organization)" : ""}</option>)}
              </select>
            </Field>
            <span class="muted" style={{ fontSize: "22px", marginTop: "26px" }}>/</span>
            <div class="grow">
              <Field label="Repository name" error={problem}>
                <input class="input" required value={name} onInput={(event) => setName(event.currentTarget.value.replace(/\s+/g, "-"))} autoFocus={!importing} maxLength={100} autoComplete="off" spellcheck={false} />
              </Field>
            </div>
          </div>
          <Field label={<>Description <span class="muted">(optional)</span></>}>
            <input class="input" value={description} maxLength={350} onInput={(event) => setDescription(event.currentTarget.value)} />
          </Field>
          <fieldset class="choices">
            <legend>Visibility</legend>
            <label class="choice">
              <input type="radio" name="visibility" checked={visibility === "public"} onChange={() => setVisibility("public")} />
              <Icon name="globe" />
              <span>Public<small>Anyone on the internet can see and clone it. You choose who can push.</small></span>
            </label>
            <label class="choice">
              <input type="radio" name="visibility" checked={visibility === "private"} onChange={() => setVisibility("private")} />
              <Icon name="lock" />
              <span>Private<small>Only you, your organization and collaborators you add can see it.</small></span>
            </label>
          </fieldset>
          {!importing && (
            <label class="check">
              <input type="checkbox" checked={readme} onChange={(event) => setReadme(event.currentTarget.checked)} />
              <span>Add a README<small>Start with one commit so you can clone it right away.</small></span>
            </label>
          )}
          {error && <Notice kind="error">{error}</Notice>}
          <div class="form-actions">
            <Button type="submit" variant="primary" busy={busy} disabled={!name || !!problem || (importing && !url)}>
              {importing ? (busy ? "Importing…" : "Import repository") : "Create repository"}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function guessFrom(url: string): string {
  return url.trim().replace(/\/+$/, "").split("/").pop()?.replace(/\.git$/, "") ?? "";
}
