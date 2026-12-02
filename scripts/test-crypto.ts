/**
 * Checks token sealing: a sealed token opens to the original, differs on every call, passes through when
 * it was stored before encryption, and fails to open when it was tampered with or the key is wrong. A missing or
 * short key fails the check the link routes run before any Plaid call.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { assertTokenKey, openToken, sealToken } from "../src/lib/crypto";

process.env.TOKEN_ENC_KEY = randomBytes(32).toString("base64");
const plain = "access-production-00000000-0000-0000-0000-000000000000";
const a = sealToken(plain), b = sealToken(plain);
assert.ok(a.startsWith("enc:v1:") && !a.includes(plain));
assert.notEqual(a, b, "a fresh nonce per call");
assert.equal(openToken(a), plain);
assert.equal(sealToken(a), a, "sealing twice changes nothing");
assert.equal(openToken(plain), plain, "a token stored before encryption passes through");
assert.throws(() => openToken(a.slice(0, -4) + "AAAA"), "a changed ciphertext is rejected");
process.env.TOKEN_ENC_KEY = randomBytes(32).toString("base64");
assert.throws(() => openToken(a), "another key cannot open it");
process.env.TOKEN_ENC_KEY = "short";
assert.throws(() => sealToken(plain), /32 bytes/);
assert.throws(() => assertTokenKey(), /32 bytes/, "the link routes refuse before any Plaid call");
delete process.env.TOKEN_ENC_KEY;
assert.throws(() => assertTokenKey(), /32 bytes/);
console.log("crypto: all checks passed");
