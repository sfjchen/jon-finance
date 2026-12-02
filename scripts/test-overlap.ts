/**
 * Overlap reconciliation tests: a CSV backfill and Plaid history that cover the same card must count
 * each transaction once, with more rows than one database page and across repeated runs.
 * Usage: npx tsx scripts/test-overlap.ts
 */
import assert from "node:assert/strict";
import { matchOverlap, type OverlapRow } from "../src/lib/pipeline/overlap";
import { guessCardId } from "../src/lib/analytics/rewards";

/** Returns the ISO date `n` days after 2025-01-01. */
function day(n: number): string {
  return new Date(Date.UTC(2025, 0, 1 + n)).toISOString().slice(0, 10);
}

// 1,500 daily $2.90 fares in both feeds, the CSV copy posted 1 day earlier, plus 3 CSV-only fares
// from just before Plaid's history starts.
const plaid: OverlapRow[] = [], csv: OverlapRow[] = [];
for (let i = 0; i < 1500; i++) {
  plaid.push({ id: `p${i}`, posted_date: day(i * 4 + 10), amount: -2.9 });
  csv.push({ id: `c${i}`, posted_date: day(i * 4 + 9), amount: -2.9 });
}
for (const n of [0, 1, 2]) csv.push({ id: `old${n}`, posted_date: day(n), amount: -2.9 });
csv.push({ id: "other", posted_date: day(10), amount: -3.1 });

const first = matchOverlap(plaid, csv, new Set());
assert.equal(first.length, 1500, "every twin is matched, past the 1,000-row page size");
assert.ok(first.every(([c, p]) => c.slice(1) === p.slice(1)), "each CSV row meets its own twin");

// Second run (the next daily sync): only unmatched CSV rows are offered, and matched Plaid rows are taken.
const left = csv.filter((c) => !first.some(([id]) => id === c.id));
const second = matchOverlap(plaid, left, new Set(first.map(([, p]) => p)));
assert.deepEqual(second, [], "CSV-only fares near the start of Plaid history stay live on later runs");

assert.equal(guessCardId("Venmo - Personal", "Venmo Credit Card", null), "venmo-cc");
assert.equal(guessCardId("Chase", "Prime Visa", "Amazon Prime Rewards Visa Signature"), "chase-prime");
assert.equal(guessCardId("Chase", "Freedom Unlimited", null), "chase-cfu");
assert.equal(guessCardId("Chase", "CREDIT CARD", "Ultimate Rewards®"), "chase-cfu");
assert.equal(guessCardId("U.S. Bank", "Smartly Visa", null), "usbank-smartly");
assert.equal(guessCardId("Discover", "Discover it Student", null), "discover-student");
assert.equal(guessCardId("Wells Fargo", "Active Cash", null), null);
console.log("overlap tests passed");
