/**
 * Verification of Plaid webhooks (https://plaid.com/docs/api/webhooks/webhook-verification/). Plaid signs
 * each webhook with a JWT in the `Plaid-Verification` header: ES256 over a P-256 key named by `kid`, an `iat`
 * at most 5 minutes old, and `request_body_sha256` holding the hex SHA-256 of the exact body bytes.
 * The module is plain (not `server-only`) so `scripts/test-webhook.ts` can import it; the key lookup is
 * passed in, which keeps the Plaid client and its secrets out of here. A forged header cannot turn this route into
 * a stream of Plaid calls: a `kid` must look like 1, an unknown `kid` is remembered for 10 minutes, and at most 10
 * key lookups run per minute on 1 server instance.
 */
import { createHash, createPublicKey, timingSafeEqual, verify, type JsonWebKey } from "node:crypto";

/** The JWK fields `/webhook_verification_key/get` returns. */
export interface WebhookKey {
  alg: string;
  crv: string;
  kid: string;
  kty: string;
  use: string;
  x: string;
  y: string;
  created_at: number;
  expired_at: number | null;
}

export type KeyFetcher = (kid: string) => Promise<WebhookKey>;
export type Verdict = { ok: true } | { ok: false; reason: string };

const MAX_AGE_S = 5 * 60;
/** Clock skew allowed for an `iat` slightly ahead of this server's clock. */
const FUTURE_SKEW_S = 60;
/** Keys are refetched after a day, so a key Plaid has since expired stops being trusted. */
const KEY_TTL_MS = 24 * 60 * 60_000;
const MISS_TTL_MS = 10 * 60_000;
const FETCHES_PER_MIN = 10;
const keys = new Map<string, { key: WebhookKey; at: number }>();
const misses = new Map<string, number>();
let fetches: number[] = [];

/** Decodes 1 base64url JWT segment as JSON, returning null when it is not an object. */
function segment(part: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a webhook: the JWT from `Plaid-Verification`, the key it names, its age, and the hash of the
 * raw body. Returns `{ ok: true }` or the first reason it fails. Keys are cached in memory by `kid`.
 */
export async function verifyPlaidWebhook(
  body: Buffer, jwt: string | null, fetchKey: KeyFetcher, now = Date.now(),
): Promise<Verdict> {
  const parts = (jwt ?? "").split(".");
  if (parts.length !== 3) return { ok: false, reason: "missing or malformed Plaid-Verification" };
  const [h64, p64, s64] = parts as [string, string, string];
  const header = segment(h64);
  if (header?.alg !== "ES256") return { ok: false, reason: "alg is not ES256" };
  const kid = header.kid;
  if (typeof kid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(kid)) return { ok: false, reason: "bad kid" };

  let cached = keys.get(kid);
  if (!cached || now - cached.at > KEY_TTL_MS) {
    if (now - (misses.get(kid) ?? -Infinity) < MISS_TTL_MS) return { ok: false, reason: "unknown kid" };
    fetches = fetches.filter((t) => now - t < 60_000);
    if (fetches.length >= FETCHES_PER_MIN) return { ok: false, reason: "key lookups rate limited" };
    fetches.push(now);
    try {
      cached = { key: await fetchKey(kid), at: now };
    } catch {
      misses.set(kid, now);
      return { ok: false, reason: "key lookup failed" };
    }
    keys.set(kid, cached);
  }
  const { key } = cached;
  if (key.expired_at !== null && key.expired_at * 1000 <= now) return { ok: false, reason: "key expired" };
  if (key.kty !== "EC" || key.crv !== "P-256") return { ok: false, reason: "unexpected key type" };

  let good = false;
  try {
    const jwk: JsonWebKey = { kty: key.kty, crv: key.crv, x: key.x, y: key.y };
    const pub = createPublicKey({ key: jwk, format: "jwk" });
    const sig = Buffer.from(s64, "base64url");
    good = verify("sha256", Buffer.from(`${h64}.${p64}`), { key: pub, dsaEncoding: "ieee-p1363" }, sig);
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "bad signature" };

  const claims = segment(p64);
  const iat = claims?.iat, sent = claims?.request_body_sha256;
  if (typeof iat !== "number") return { ok: false, reason: "no iat" };
  const age = now / 1000 - iat;
  if (age > MAX_AGE_S || age < -FUTURE_SKEW_S) return { ok: false, reason: "iat out of range" };
  if (typeof sent !== "string") return { ok: false, reason: "no body hash" };

  const want = Buffer.from(createHash("sha256").update(body).digest("hex"), "utf8");
  const got = Buffer.from(sent.toLowerCase(), "utf8");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "body hash mismatch" };
  return { ok: true };
}
