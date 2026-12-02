/**
 * Checks Plaid webhook verification with a locally made ES256 key pair: a valid token passes, and a wrong body
 * hash, a stale or future `iat`, a wrong alg, a bad signature, an expired key and a missing header all fail.
 * It also checks that a key is fetched once per `kid` and then served from the cache, that a malformed or
 * unknown `kid` causes no repeated lookups, and that lookups are capped per minute.
 */
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { verifyPlaidWebhook, type WebhookKey } from "../src/lib/plaid-webhook";

const b64 = (v: object | Buffer) => (Buffer.isBuffer(v) ? v : Buffer.from(JSON.stringify(v))).toString("base64url");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Makes a P-256 key pair and the JWK Plaid would return for it under `kid`. */
function keyPair(kid: string, expiredAt: number | null = null) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const j = publicKey.export({ format: "jwk" });
  const jwk: WebhookKey = {
    alg: "ES256", crv: "P-256", kid, kty: "EC", use: "sig", x: j.x!, y: j.y!, created_at: 1, expired_at: expiredAt,
  };
  return { privateKey, jwk };
}

/** Signs a JWT the way Plaid does, with header and claims that each case can override. */
function token(priv: KeyObject, kid: string, claims: object, header: object = {}): string {
  const head = `${b64({ alg: "ES256", kid, typ: "JWT", ...header })}.${b64(claims)}`;
  return `${head}.${b64(sign("sha256", Buffer.from(head), { key: priv, dsaEncoding: "ieee-p1363" }))}`;
}

/** Runs every case against 1 cached key set and a fetcher that counts its calls. */
async function main() {
  const now = Date.now(), iat = Math.floor(now / 1000);
  const body = Buffer.from('{\n  "webhook_type": "TRANSACTIONS",\n  "webhook_code": "SYNC_UPDATES_AVAILABLE"\n}');
  const a = keyPair("kid-a"), other = keyPair("kid-a"), old = keyPair("kid-old", iat - 10);
  const jwks = new Map([[a.jwk.kid, a.jwk], [old.jwk.kid, old.jwk]]);
  let fetches = 0;
  const fetchKey = async (kid: string) => {
    fetches++;
    const k = jwks.get(kid);
    if (!k) throw new Error("unknown kid");
    return k;
  };
  const check = (jwt: string | null, b = body, at = now) => verifyPlaidWebhook(b, jwt, fetchKey, at);
  const good = { iat, request_body_sha256: sha(body) };

  assert.deepEqual(await check(token(a.privateKey, "kid-a", good)), { ok: true });
  assert.deepEqual(await check(token(a.privateKey, "kid-a", { ...good, request_body_sha256: sha(body).toUpperCase() })),
    { ok: true }, "upper-case hex is accepted");
  assert.equal(fetches, 1, "the key is cached by kid");

  const reason = async (jwt: string | null, b = body, at = now) => {
    const v = await check(jwt, b, at);
    assert.equal(v.ok, false);
    return v.ok ? "" : v.reason;
  };
  assert.equal(await reason(token(a.privateKey, "kid-a", good), Buffer.from(body.toString().replace("  ", "    "))),
    "body hash mismatch", "re-indented body");
  assert.equal(await reason(token(a.privateKey, "kid-a", { ...good, request_body_sha256: sha(Buffer.from("x")) })),
    "body hash mismatch");
  assert.equal(await reason(token(a.privateKey, "kid-a", { ...good, request_body_sha256: "ab" })),
    "body hash mismatch");
  assert.equal(await reason(token(a.privateKey, "kid-a", { ...good, iat: iat - 301 })), "iat out of range", "stale");
  assert.equal(await reason(token(a.privateKey, "kid-a", { ...good, iat: iat + 3600 })), "iat out of range", "future");
  assert.equal(await reason(token(a.privateKey, "kid-a", { request_body_sha256: sha(body) })), "no iat");
  assert.equal(await reason(token(a.privateKey, "kid-a", good, { alg: "none" })), "alg is not ES256");
  const head = `${b64({ alg: "HS256", kid: "kid-a" })}.${b64(good)}`;
  const hs = `${head}.${b64(createHmac("sha256", a.jwk.x).update(head).digest())}`;
  assert.equal(await reason(hs), "alg is not ES256", "HS256 keyed with the public key");
  assert.equal(await reason(token(other.privateKey, "kid-a", good)), "bad signature", "signed by another key");
  const t = token(a.privateKey, "kid-a", good).split(".");
  assert.equal(await reason(`${t[0]}.${b64({ ...good, iat: iat + 1 })}.${t[2]}`), "bad signature", "claims swapped");
  assert.equal(await reason(token(old.privateKey, "kid-old", good)), "key expired");
  assert.equal(await reason(token(a.privateKey, "kid-x", good)), "key lookup failed", "unknown kid");
  assert.equal(await reason(token(a.privateKey, "kid-x", good)), "unknown kid", "a miss is remembered, not refetched");
  assert.equal(await reason(token(a.privateKey, "", good)), "bad kid");
  assert.equal(await reason(token(a.privateKey, "../../x", good)), "bad kid");
  assert.equal(await reason(null), "missing or malformed Plaid-Verification");
  assert.equal(await reason("a.b"), "missing or malformed Plaid-Verification");
  assert.deepEqual(await check(token(a.privateKey, "kid-a", good), body, now + 2 * 86_400_000 - 1),
    { ok: false, reason: "iat out of range" }, "a day later the key is refetched and the token is stale");
  assert.equal(fetches, 4, "kid-old, kid-x and the refetch after the TTL each fetched once more");
  for (let i = 0; i < 9; i++) await check(token(a.privateKey, `kid-r${i}`, good), body, now + 2 * 86_400_000);
  assert.equal(await reason(token(a.privateKey, "kid-r9", good), body, now + 2 * 86_400_000),
    "key lookups rate limited", "at most 10 lookups a minute");
  assert.equal(fetches, 13);
  console.log("webhook: all checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
