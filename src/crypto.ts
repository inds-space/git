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
