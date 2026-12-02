/**
 * Monthly report tests on synthetic ledger rows: a refund and a reimbursed purchase in the month facts,
 * category change math against the previous month and the 3-month average, and a privacy check that
 * the LLM prompt holds no person name, account name or cents.
 * Usage: npx tsx scripts/test-report.ts
 */
import assert from "node:assert/strict";
import type { LedgerRow } from "../src/lib/analytics/ledger";
import { buildMonthFacts, factsToPrompt, hashText, monthName, } from "../src/lib/analytics/report";
import { shiftMonth } from "../src/lib/analytics/cash-flow";

const NAMES: Record<string, string> = { FOOD: "Food and drink", INCOME: "Income", RENT: "Rent" };
let n = 0;
/** Builds one synthetic ledger row; `net` defaults to `amount`. */
function row(date: string, amount: number, merchant: string, cat: string, over: Partial<LedgerRow> = {}): LedgerRow {
  const kind = cat === "INCOME" ? "income" : "expense";
  return {
    id: `r${n++}`, posted_date: date, amount, net: amount, merchant_norm: merchant, merchant_raw: null,
    raw_description: merchant.toUpperCase(), category_id: cat, category_name: cat, category_primary: cat,
    category_primary_name: NAMES[cat] ?? "Shopping",
    category_kind: kind, category_bucket: null, category_color: null, account_id: "a1",
    account_name: "Sapphire Reserve 4242", account_kind: "credit", institution_name: "Chase", card_id: null, ...over,
  };
}

const rows: LedgerRow[] = [
  // July to September: food 100, 200, 300 (average 200), shopping only in September
  row("2026-07-10", -100, "Safeway", "FOOD"),
  row("2026-08-10", -200, "Safeway", "FOOD"),
  row("2026-09-10", -300, "Safeway", "FOOD"),
  row("2026-09-12", -50, "Target", "SHOP"),
  // October
  row("2026-10-01", 3000.4, "Employer Inc", "INCOME", { institution_name: "Wells Fargo" }),
  row("2026-10-03", -400.49, "Safeway", "FOOD"),
  row("2026-10-04", -600, "Airbnb", "SHOP", { net: -300 }), // friends repaid 300
  row("2026-10-05", 40, "Target", "SHOP"), // refund
  row("2026-10-06", -90, "Target", "SHOP"),
  row("2026-10-07", -25, "Alex Kim", "FOOD", { institution_name: "Venmo", account_name: "Venmo balance", account_kind: "depository" }),
  row("2026-10-08", -800, "Palo Alto Property Mgmt", "RENT", {
    raw_description: "ZELLE TO PALO ALTO PROPERTY MGMT", institution_name: "Wells Fargo",
  }),
  row("2026-11-02", -999, "Safeway", "FOOD"), // next month, ignored
];

const f = buildMonthFacts(rows, "2026-10");
assert.equal(f.label, "October 2026");
assert.equal(f.txnCount, 7);
assert.equal(f.income, 3000.4);
// spending uses net: 400.49 + 300 - 40 + 90 + 25 + 800
assert.equal(f.spending, 1575.49);
assert.equal(f.net, 1424.91);
assert.equal(f.reimbursed, 300, "the reimbursed part of the Airbnb charge");
assert.ok(Math.abs(f.savingsRate! - 1424.91 / 3000.4) < 1e-9);
assert.deepEqual(f.p2p, { total: 825, count: 2 }, "Venmo and Zelle rows are counted apart");

// A refund nets against its category.
const shop = f.categories.find((c) => c.id === "SHOP")!;
assert.equal(shop.total, 350, "300 + 90 - 40 refund");
assert.equal(shop.prev, 50);
assert.equal(shop.vsPrev, 300);
assert.equal(shop.vsPrevPct, 6);
assert.equal(shop.avg3, 16.67, "(0 + 0 + 50) / 3 over 3 months with data");

// Category change math: food 400.49 vs September 300 and an average of (100 + 200 + 300) / 3.
const food = f.categories.find((c) => c.id === "FOOD")!;
assert.equal(food.total, 425.49, "Safeway plus the Venmo payment categorized as food");
assert.equal(food.vsPrev, 125.49);
assert.equal(food.avg3, 200);
assert.equal(food.vsAvg3, 225.49);
assert.ok(Math.abs(food.vsAvg3Pct! - 225.49 / 200) < 1e-9);
assert.deepEqual(f.categories.map((c) => c.id), ["RENT", "FOOD", "SHOP"], "sorted by spend");

// Merchants and largest purchases leave out person-to-person rows.
assert.deepEqual(f.merchants.map((m) => m.merchant), ["Safeway", "Airbnb", "Target"]);
assert.equal(f.merchants[1]!.total, 300, "Airbnb counts only what was not paid back");
assert.equal(f.merchants.find((m) => m.merchant === "Target")!.total, 50);
assert.deepEqual(f.largest.map((l) => l.merchant), ["Safeway", "Airbnb", "Target"]);
assert.equal(f.largest[1]!.amount, 300);

// Months with no data before them give no average rather than a false 0.
assert.equal(buildMonthFacts(rows, "2026-07").categories[0]!.avg3, null);
assert.equal(shiftMonth("2026-01", -1), "2025-12");
assert.equal(shiftMonth("2026-12", 1), "2027-01");
assert.equal(monthName("2026-10"), "October 2026");

// Privacy: the prompt has no person name, account name, raw description or cents.
const prompt = factsToPrompt(f);
for (const bad of ["Alex", "Kim", "Venmo", "Zelle", "ZELLE", "Sapphire", "4242", "Wells Fargo", "Chase", "PROPERTY"]) {
  assert.ok(!prompt.includes(bad), `prompt must not contain "${bad}"`);
}
for (const m of prompt.matchAll(/\$[\d,]+(\.\d+)?/g)) assert.ok(!m[1], `amount ${m[0]} has cents`);
assert.ok(!/\d\.\d/.test(prompt), "no decimals anywhere in the prompt");
for (const need of ["October 2026", "September 2026", "Airbnb", "Food and drink", "5 to 8 short bullets", "$3,000"]) {
  assert.ok(prompt.includes(need), `prompt should contain "${need}"`);
}
assert.notEqual(hashText(prompt), hashText(factsToPrompt(buildMonthFacts(rows.slice(1), "2026-10"))));
assert.equal(hashText(prompt), hashText(factsToPrompt(buildMonthFacts(rows, "2026-10"))), "hash is stable");

console.log(prompt);
console.log("\nreport: all checks passed");
