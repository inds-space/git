export interface AccessConfig {
  teamDomain: string;
  audiences: string[];
  ownerEmail: string;
  allowCookie?: boolean;
}
export interface AccessIdentity { sub: string; email: string; exp: number }
type SigningKey = JsonWebKey & { kid?: string };
const keysets = new Map<string, { expires: number; keys: SigningKey[] }>();

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
}

async function signingKeys(issuer: string, refresh = false): Promise<SigningKey[]> {
  const cached = keysets.get(issuer);
  if (!refresh && cached && cached.expires > Date.now()) return cached.keys;
  const response = await fetch(issuer + "/cdn-cgi/access/certs", { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Access signing keys unavailable");
  const data = await response.json() as { keys?: SigningKey[] };
  if (!Array.isArray(data.keys)) throw new Error("Invalid Access key set");
  keysets.set(issuer, { expires: Date.now() + 300000, keys: data.keys });
  return data.keys;
}

/** Validate the signature and app audience; identity headers alone never grant access. */
export async function accessIdentity(request: Request, config: AccessConfig): Promise<AccessIdentity | null> {
  let token = request.headers.get("cf-access-jwt-assertion");
  if (!token && config.allowCookie) {
    token = request.headers.get("cookie")?.split(";").map(p => p.trim()).find(p => p.startsWith("CF_Authorization="))?.slice(17) ?? null;
  }
  if (!token || token.length > 16384) return null;
  let header: { alg?: string; kid?: string };
  let payload: Record<string, unknown>;
  let parts: string[];
  try {
    parts = token.split(".");
    if (parts.length !== 3) return null;
    header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(decode(parts[1])));
  } catch { return null; }
  const issuer = "https://" + config.teamDomain;
  const now = Math.floor(Date.now() / 1000);
  const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (header.alg !== "RS256" || typeof header.kid !== "string" || payload.iss !== issuer ||
      !config.audiences.some(a => a && audience.includes(a)) || payload.type !== "app" ||
      typeof payload.exp !== "number" || payload.exp <= now ||
      (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf > now)) ||
      typeof payload.iat !== "number" || payload.iat > now + 30 ||
      typeof payload.sub !== "string" || !payload.sub ||
      typeof payload.email !== "string" || payload.email.toLowerCase() !== config.ownerEmail.toLowerCase()) return null;
  let keys = await signingKeys(issuer);
  let jwk = keys.find(k => k.kid === header.kid && k.kty === "RSA" && (!k.alg || k.alg === "RS256"));
  if (!jwk) {
    keys = await signingKeys(issuer, true);
    jwk = keys.find(k => k.kid === header.kid && k.kty === "RSA" && (!k.alg || k.alg === "RS256"));
  }
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]))) return null;
  } catch { return null; }
  return { sub: payload.sub, email: payload.email, exp: payload.exp };
}
