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
  plaid.push({ id: `p${i}`, posted_date: day(i * 4 + 10), amount: -2.9, desc: "MTA Subway" });
  csv.push({ id: `c${i}`, posted_date: day(i * 4 + 9), amount: -2.9, desc: "MTA*NYCT PAYGO NEW YORK NY" });
}
for (const n of [0, 1, 2]) csv.push({ id: `old${n}`, posted_date: day(n), amount: -2.9, desc: "MTA*NYCT PAYGO" });
csv.push({ id: "other", posted_date: day(10), amount: -3.1, desc: "MTA*NYCT PAYGO" });

const first = matchOverlap(plaid, csv, new Set());
assert.equal(first.length, 1500, "every twin is matched, past the 1,000-row page size");
assert.ok(first.every(([c, p]) => c.slice(1) === p.slice(1)), "each CSV row meets its own twin");

// Second run (the next daily sync): only unmatched CSV rows are offered, and matched Plaid rows are taken.
const left = csv.filter((c) => !first.some(([id]) => id === c.id));
const second = matchOverlap(plaid, left, new Set(first.map(([, p]) => p)));
assert.deepEqual(second, [], "CSV-only fares near the start of Plaid history stay live on later runs");

// A $20 gas charge only the CSV has must not hide behind a $20 grocery charge a day later that both feeds have.
const gas = { id: "gas", posted_date: "2026-03-02", amount: -20, desc: "SHELL OIL 5744 PALO ALTO CA" };
const grocCsv = { id: "groc-csv", posted_date: "2026-03-03", amount: -20, desc: "TRADER JOE S #127 PALO ALTO" };
const grocPlaid = { id: "groc-plaid", posted_date: "2026-03-03", amount: -20, desc: "TRADER JOES Trader Joe's" };
assert.deepEqual(matchOverlap([grocPlaid], [gas, grocCsv], new Set()), [["groc-csv", "groc-plaid"]],
  "the CSV row naming the same merchant wins, wherever it sits in the file");
assert.deepEqual(matchOverlap([{ ...grocPlaid, posted_date: "2026-03-02" }], [gas], new Set()), [],
  "a same-day charge at another merchant never hides a CSV-only one");
const amzn = { id: "amzn-plaid", posted_date: "2026-03-04", amount: -31.5, desc: "AMAZON Amazon AMZN MKTP US*2K31" };
assert.deepEqual(matchOverlap([amzn], [{ ...amzn, id: "amzn-csv", posted_date: "2026-03-03",
  desc: "AMZN MKTP US*2K31 AMZN.COM/BILL WA" }], new Set()), [["amzn-csv", "amzn-plaid"]],
  "Plaid's original bank line shares the CSV's words even when its cleaned name does not");

assert.equal(guessCardId("Venmo - Personal", "Venmo Credit Card", null), "venmo-cc");
assert.equal(guessCardId("Chase", "Prime Visa", "Amazon Prime Rewards Visa Signature"), "chase-prime");
assert.equal(guessCardId("Chase", "Freedom Unlimited", null), "chase-cfu");
assert.equal(guessCardId("Chase", "CREDIT CARD", "Ultimate Rewards®"), "chase-cfu");
assert.equal(guessCardId("U.S. Bank", "Smartly Visa", null), "usbank-smartly");
assert.equal(guessCardId("Discover", "Discover it Student", null), "discover-student");
assert.equal(guessCardId("Wells Fargo", "Active Cash", null), null);
console.log("overlap tests passed");
