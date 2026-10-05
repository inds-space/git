import type { Env } from "./types";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

async function masterKey(env: Env): Promise<CryptoKey> {
  const raw = base64ToBytes(env.FORGE_MASTER_KEY);
  if (raw.byteLength !== 32) throw new Error("FORGE_MASTER_KEY must decode to exactly 32 bytes");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(env: Env, plaintext: string) {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const key = await masterKey(env);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce },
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
    { name: "AES-GCM", iv: base64ToBytes(nonce) },
    key,
    base64ToBytes(ciphertext)
  );
  return new TextDecoder().decode(plaintext);
}
