/**
 * Checks the sync health text of bank connections: healthy, broken sign-in, a webhook warning on an active Item,
 * a bank outage (no Fix), consent ending soon or already ended, and a sync that stopped.
 */
import assert from "node:assert/strict";
import { itemHealth, type ItemHealthRow } from "../src/lib/item-health";

const now = Date.parse("2026-12-02T12:00:00Z"), day = 86_400_000;
const at = (d: number) => new Date(now + d * day).toISOString();
const ok: ItemHealthRow = {
  status: "active", error_code: null, error_message: null, consent_expires_at: at(200), last_synced_at: at(-0.5),
};

assert.equal(itemHealth(ok, now), null);
assert.equal(itemHealth({ ...ok, consent_expires_at: null }, now), null, "no consent date");
assert.equal(itemHealth({ ...ok, status: "removed", error_code: "X" }, now), null);
assert.deepEqual(itemHealth({ ...ok, status: "login_required", error_code: "ITEM_LOGIN_REQUIRED",
  error_message: "the login details of this item have changed" }, now),
{ text: "The bank needs you to sign in again. Use Fix.", fixable: true });
assert.deepEqual(itemHealth({ ...ok, status: "error", error_code: "INSTITUTION_DOWN", error_message: "x" }, now),
  { text: "The bank is not responding. The next sync retries.", fixable: false });
assert.equal(itemHealth({ ...ok, error_code: "NEW_ACCOUNTS_AVAILABLE", error_message: "New accounts." }, now)?.text,
  "New accounts.");
assert.equal(itemHealth({ ...ok, status: "error" }, now)?.text, "The last sync failed.");
assert.match(itemHealth({ ...ok, consent_expires_at: at(10) }, now)?.text ?? "", /^Bank access ends Dec 12, 2026/);
assert.match(itemHealth({ ...ok, consent_expires_at: at(-1) }, now)?.text ?? "", /^Bank access expired/);
assert.deepEqual(itemHealth({ ...ok, last_synced_at: at(-4) }, now),
  { text: "Not synced since Nov 28, 2026.", fixable: false });
assert.equal(itemHealth({ ...ok, last_synced_at: null }, now), null, "a new Item that has not synced yet");
console.log("item-health: all checks passed");
