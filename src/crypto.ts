import type { Env } from "./types.ts";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBuffer(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

async function masterKey(env: Env): Promise<CryptoKey> {
  const raw = base64ToBuffer(env.FORGE_MASTER_KEY);
  if (raw.byteLength !== 32) throw new Error("FORGE_MASTER_KEY must decode to exactly 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(env: Env, plaintext: string) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await masterKey(env);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce.buffer },
    key,
    new TextEncoder().encode(plaintext)
  );

  return {
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
    nonce: bytesToBase64(nonce),
    keyVersion: 1
  };
}

export async function decryptSecret(env: Env, ciphertext: string, nonce: string): Promise<string> {
  const key = await masterKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBuffer(nonce) },
    key,
    base64ToBuffer(ciphertext)
  );
  return new TextDecoder().decode(plaintext);
}

async function hmacKey(env: Env, purpose: string): Promise<CryptoKey> {
  const master = await crypto.subtle.importKey("raw", base64ToBuffer(env.FORGE_MASTER_KEY), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(purpose) },
    master,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"]
  );
}

function base64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return new Uint8Array(base64ToBuffer(padded));
}

/** A tamper-proof, expiring token carrying `payload`. */
export async function signToken(env: Env, purpose: string, payload: object, ttlSeconds: number): Promise<string> {
  const body = base64Url(new TextEncoder().encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })));
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env, purpose), new TextEncoder().encode(body));
  return `${body}.${base64Url(new Uint8Array(signature))}`;
}

export async function verifyToken<T>(env: Env, purpose: string, token: string): Promise<T | null> {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", await hmacKey(env, purpose), fromBase64Url(signature), new TextEncoder().encode(body));
  } catch {
    return null;
  }
  if (!valid) return null;
  const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as T & { exp: number };
  return payload.exp > Date.now() / 1000 ? payload : null;
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
