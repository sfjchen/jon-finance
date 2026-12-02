/**
 * Encryption at rest for Plaid access tokens. A token is sealed with AES-256-GCM under `TOKEN_ENC_KEY`
 * (32 random bytes, base64) before it is written to `plaid_items.access_token`, and opened only in
 * server code right before a Plaid call. A database dump or leak then holds no usable bank token.
 * The key lives only in `.env.local` and the Vercel project: losing it means relinking every bank.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "enc:v1:";

/** Reads the 32-byte key from the environment, failing loudly when it is missing or the wrong size. */
function key(): Buffer {
  const k = Buffer.from(process.env.TOKEN_ENC_KEY ?? "", "base64");
  if (k.length !== 32) throw new Error("TOKEN_ENC_KEY must be 32 bytes, base64-encoded");
  return k;
}

/**
 * Throws unless TOKEN_ENC_KEY is usable. Link routes call it before any Plaid call, so a missing key can never
 * leave an exchanged Item at Plaid whose token could not be stored (a burned Trial slot).
 */
export function assertTokenKey(): void {
  key();
}

/** Seals a token as `enc:v1:<iv>:<tag>:<ciphertext>` (base64 parts). A sealed value is returned unchanged. */
export function sealToken(plain: string): string {
  if (plain.startsWith(PREFIX)) return plain;
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return PREFIX + [iv, c.getAuthTag(), ct].map((b) => b.toString("base64")).join(":");
}

/** Opens a sealed token. A value without the prefix is a token stored before encryption and passes through. */
export function openToken(stored: string): string {
  if (!stored.startsWith(PREFIX)) return stored;
  const [iv, tag, ct] = stored.slice(PREFIX.length).split(":").map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !ct) throw new Error("malformed sealed token");
  const d = createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}
