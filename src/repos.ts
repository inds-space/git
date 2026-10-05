import { canAccessRepo, authenticate, requireAuth } from "./auth";
import type { CiRunner, Env, RepoRow } from "./types";

export async function findRepo(env: Env, owner: string, name: string): Promise<RepoRow | null> {
  return env.DB.prepare(
    "SELECT * FROM repositories WHERE owner_slug = ?1 AND name = ?2"
  ).bind(owner, name).first<RepoRow>();
}

export async function createRepo(request: Request, env: Env): Promise<Response> {
  const principal = await requireAuth(request, env);
  const body = await request.json() as {
    name?: string;
    owner?: string;
    ownerId?: string;
    ownerType?: "user" | "org";
    description?: string;
    visibility?: "public" | "private";
    ciRunner?: CiRunner;
  };

  const name = body.name?.trim();
  const owner = body.owner?.trim() || principal.username?.trim();
  const ownerId = body.ownerId?.trim() || principal.id;
  const ownerType = body.ownerType ?? "user";
  const visibility = body.visibility ?? "private";
  const ciRunner = body.ciRunner ?? env.DEFAULT_CI_RUNNER ?? "sandbox";

  if (!name || !owner || !/^[A-Za-z0-9._-]+$/.test(name) || !/^[A-Za-z0-9._-]+$/.test(owner)) {
    return Response.json({ error: "invalid repository owner or name" }, { status: 400 });
  }

  // TODO: for org repos, verify org membership and create permission with auth.inds.space.
  if (ownerType === "user" && ownerId !== principal.id) {
    return Response.json({ error: "cannot create a repository for another user" }, { status: 403 });
  }

  const artifactName = `${owner.toLowerCase()}--${name.toLowerCase()}`;
  const created = await env.ARTIFACTS.create(artifactName, {
    description: body.description ?? "",
    readOnly: false,
    setDefaultBranch: "main"
  });

  try {
    const result = await env.DB.prepare(
      `INSERT INTO repositories
       (owner_type, owner_id, owner_slug, name, artifact_name, description, visibility, default_branch, ci_runner)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       RETURNING *`
    ).bind(
      ownerType,
      ownerId,
      owner,
      name,
      artifactName,
      body.description ?? "",
      visibility,
      created.defaultBranch ?? "main",
      ciRunner
    ).first<RepoRow>();

    return Response.json({
      repository: result,
      cloneUrl: `https://git.inds.space/${owner}/${name}.git`
    }, { status: 201 });
  } catch (error) {
    await env.ARTIFACTS.delete(artifactName).catch(() => undefined);
    throw error;
  }
}

export async function listRepos(request: Request, env: Env): Promise<Response> {
  const principal = await authenticate(request, env);
  const statement = principal
    ? env.DB.prepare(
        `SELECT DISTINCT r.* FROM repositories r
         LEFT JOIN repository_access a ON a.repo_id = r.id
         WHERE r.visibility = 'public' OR r.owner_id = ?1 OR (a.subject_type = 'user' AND a.subject_id = ?1)
         ORDER BY r.updated_at DESC LIMIT 100`
      ).bind(principal.id)
    : env.DB.prepare(
        `SELECT * FROM repositories WHERE visibility = 'public'
         ORDER BY updated_at DESC LIMIT 100`
      );

  const rows = await statement.all<RepoRow>();
  return Response.json({ repositories: rows.results });
}

export async function getRepo(request: Request, env: Env, owner: string, name: string): Promise<Response> {
  const repo = await findRepo(env, owner, name);
  if (!repo) return new Response("Not Found", { status: 404 });

  const principal = await authenticate(request, env);
  if (!(await canAccessRepo(env, repo, principal, "read"))) {
    return new Response("Not Found", { status: 404 });
  }

  using artifact = await env.ARTIFACTS.get(repo.artifact_name);
  const info = await artifact.info();
  return Response.json({ repository: repo, artifact: info });
}
