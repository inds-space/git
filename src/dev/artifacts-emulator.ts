import type { Env } from "../types.ts";

// Development only: when ARTIFACTS_EMULATOR is set (wrangler dev, end-to-end
// tests), the Artifacts binding is replaced by a client for the local emulator
// in test/emulator. Production never sets it.

class EmulatorError extends Error {
  readonly name = "ArtifactsError";
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function rpc<T>(base: string, op: string, args: object): Promise<T> {
  const response = await fetch(`${base}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, args }) });
  const body = (await response.json()) as { result?: T; error?: { code: string; message: string } };
  if (body.error) throw new EmulatorError(body.error.code, body.error.message);
  return body.result as T;
}

function decode(value: { base64: string; type?: string } | null): Blob | null {
  if (!value) return null;
  return new Blob([Uint8Array.from(atob(value.base64), (char) => char.charCodeAt(0))], { type: value.type ?? "" });
}

function repo(base: string, name: string): ArtifactsRepo {
  return {
    createToken: (scope = "write", ttl = 86400) => rpc(base, "createToken", { name, scope, ttl }),
    listTokens: async () => ({ tokens: [], total: 0 }),
    revokeToken: async () => true,
    info: () => rpc(base, "info", { name }),
    readBlob: async (hash) => decode(await rpc(base, "readBlob", { name, hash })),
    readTree: (hash) => rpc(base, "readTree", { name, hash }),
    readCommit: (hash) => rpc(base, "readCommit", { name, hash }),
    readFile: async ({ ref, path }) => decode(await rpc(base, "readFile", { name, ref, path })),
    log: (opts) => rpc(base, "log", { name, opts }),
    fork: (target, opts) => rpc(base, "fork", { name, target, opts }),
    [Symbol.dispose]() {},
  } as ArtifactsRepo;
}

export function emulatedArtifacts(base: string): Artifacts {
  return {
    create: (name, opts) => rpc(base, "create", { name, opts }),
    get: async (name) => {
      await rpc(base, "exists", { name });
      return repo(base, name);
    },
    import: (params) => rpc(base, "import", params),
    delete: (name) => rpc(base, "delete", { name }),
  } as Artifacts;
}

/** The environment with development substitutes applied. */
export function withDevBindings(env: Env): Env {
  if (!env.ARTIFACTS_EMULATOR) return env;
  return { ...env, ARTIFACTS: emulatedArtifacts(env.ARTIFACTS_EMULATOR) };
}
