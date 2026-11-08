import { fail, json, noContent, readJson } from "./http.ts";
import { hashToken } from "./tokens.ts";
import { ALL_AREAS, type AuthPrincipal, type Env, type Permission } from "./types.ts";

export interface PersonalTokenRow {
  id: string; user_id: string; name: string; start: string; token_hash: string;
  permission: Permission; repositories: string | null; scopes: string;
  created_at: string; expires_at: string; last_request: string | null;
}

export function tokenGrant(row: PersonalTokenRow) {
  return {kind:"pat" as const,id:row.id,permission:row.permission,repositories:row.repositories ? JSON.parse(row.repositories) as string[] : null,scopes:JSON.parse(row.scopes) as string[]};
}

export async function personalToken(env: Env, credential: string): Promise<PersonalTokenRow | null> {
  return env.DB.prepare("SELECT * FROM git_personal_tokens WHERE token_hash=?1 AND expires_at > ?2")
    .bind(await hashToken(credential),new Date().toISOString()).first<PersonalTokenRow>();
}

export async function managePersonalTokens(request: Request, env: Env, principal: AuthPrincipal, id?: string): Promise<Response> {
  if (principal.authType !== "session") throw fail(403,"Sign in with Cloudflare Access to manage Git tokens");
  if (id) {
    await env.DB.prepare("DELETE FROM git_personal_tokens WHERE id=?1 AND user_id=?2").bind(id,principal.id).run();
    return noContent();
  }
  if (request.method === "GET") {
    const rows=await env.DB.prepare("SELECT * FROM git_personal_tokens WHERE user_id=?1 ORDER BY created_at DESC LIMIT 100").bind(principal.id).all<PersonalTokenRow>();
    return json({keys:rows.results.map(row=>({name:row.name,start:row.start,expiresAt:row.expires_at,createdAt:row.created_at,lastRequest:row.last_request,...tokenGrant(row)}))});
  }
  const body=await readJson<{name:string;permission:Permission;repositories:string[];scopes:string[];expiresIn:number}>(request,16384);
  const permission=body.permission??"write";
  if (!["read","write","admin"].includes(permission)) throw fail(400,"Invalid token permission");
  const repositories=body.repositories??null;
  if (repositories && (!Array.isArray(repositories)||repositories.length>100||!repositories.length||repositories.some(r=>typeof r!=="string"||!/^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(r)))) throw fail(400,"Invalid repositories");
  const scopes=body.scopes??[...ALL_AREAS];
  if (!Array.isArray(scopes)||!scopes.length||scopes.some(s=>!(ALL_AREAS as readonly string[]).includes(s))) throw fail(400,"Invalid token scopes");
  const ttl=body.expiresIn??90*86400;
  if (!Number.isFinite(ttl)||ttl<86400||ttl>365*86400) throw fail(400,"Expiry must be between 1 and 365 days");
  const name=body.name??"Git access token";
  if (typeof name!=="string"||!name.trim()||name.length>80) throw fail(400,"Invalid token name");
  const key="inds_git_"+Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
  const row={id:crypto.randomUUID(),name:name.trim(),start:key.slice(0,16),expiresAt:new Date(Date.now()+ttl*1000).toISOString(),createdAt:new Date().toISOString()};
  await env.DB.prepare("INSERT INTO git_personal_tokens(id,user_id,name,start,token_hash,permission,repositories,scopes,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)")
    .bind(row.id,principal.id,row.name,row.start,await hashToken(key),permission,repositories?JSON.stringify(repositories.map(r=>r.toLowerCase())):null,JSON.stringify(scopes),row.createdAt,row.expiresAt).run();
  return json({...row,key,permission,repositories,scopes},{status:201});
}
