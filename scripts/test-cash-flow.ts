/**
 * Cash-flow tests on synthetic ledger rows: month totals with a refund and a reimbursed purchase,
 * primary and detailed grouping, the drift flag, the trend and the 50/30/20 split.
 * Usage: npx tsx scripts/test-cash-flow.ts
 */
import assert from "node:assert/strict";
import {
  breakdown, fiftyThirtyTwenty, largest, monthTotals, shiftMonth, trend, type CfRow,
} from "../src/lib/analytics/cash-flow";

let n = 0;

/** Builds a ledger row with defaults for an expense in the `FOOD` primary. */
function row(date: string, net: number, o: Partial<CfRow> = {}): CfRow {
  return {
    id: `r${n++}`, posted_date: date, net, merchant_norm: "M", account_name: "Card",
    category_id: "FOOD_GROCERIES", category_name: "Groceries", category_primary: "FOOD",
    category_primary_name: "Food", category_kind: "expense", category_bucket: "need", category_color: "#112233", ...o,
  };
}
const pay = (date: string, net: number) => row(date, net, {
  category_id: "INCOME", category_name: "Income", category_primary: "INCOME", category_primary_name: "Income",
  category_kind: "income", category_bucket: "income",
});
const rent = (date: string, net: number) => row(date, net, {
  category_id: "RENT", category_name: "Rent", category_primary: "RENT", category_primary_name: "Rent",
  category_bucket: "need",
});
const fun = (date: string, net: number) => row(date, net, {
  category_id: "ENT_MOVIES", category_name: "Movies", category_primary: "ENT", category_primary_name: "Fun",
  category_bucket: "want",
});

assert.equal(shiftMonth("2026-01", -1), "2025-12");
assert.equal(shiftMonth("2026-11", 3), "2027-02");

const rows: CfRow[] = [
  pay("2026-10-01", 4000),
  rent("2026-10-02", -1500),
  row("2026-10-05", -100),
  row("2026-10-09", 30), // refund reduces spending
  row("2026-10-12", -50), // 200 dinner, 150 reimbursed: net -50
  fun("2026-10-15", -400),
  row("2026-10-20", 20, { category_kind: "income", category_bucket: "income" }), // positive income row
  row("2026-10-21", -5, { category_kind: "income" }), // negative income row is not income
  row("2026-10-22", -999, { category_kind: "transfer", category_bucket: "transfer" }), // ignored
  // trailing 3 months of groceries and fun
  row("2026-07-10", -60), row("2026-08-10", -60), row("2026-09-10", -60),
  fun("2026-07-10", -100), fun("2026-08-10", -100), fun("2026-09-10", -100),
];

const t = monthTotals(rows, "2026-10");
assert.equal(t.income, 4020);
assert.equal(t.spending, 1500 + 100 - 30 + 50 + 400);
assert.equal(t.net, 4020 - 2020);
assert.ok(Math.abs((t.rate ?? 0) - 2000 / 4020) < 1e-9);
assert.equal(monthTotals(rows, "2026-06").rate, null);
assert.equal(t.otherIn, 0);
const gift = row("2026-09-30", 1000, {
  category_id: "TRANSFER_IN_OTHER_TRANSFER_IN", category_primary: "TRANSFER_IN", category_kind: "transfer",
});
const cardPay = row("2026-09-30", 600, { category_primary: "LOAN_PAYMENTS", category_kind: "transfer" });
const none = monthTotals([gift, cardPay], "2026-09");
assert.equal(none.income, 0);
assert.equal(none.otherIn, 1000);

const b = breakdown(rows, "2026-10");
assert.equal(b.total, 2020);
assert.deepEqual(b.lines.map((l) => l.id), ["RENT", "ENT", "FOOD"]);
const food = b.lines.find((l) => l.id === "FOOD")!;
assert.equal(food.amount, 120);
assert.equal(food.avg3, 60);
assert.equal(food.pct, 1);
assert.equal(food.flag, true); // +60 and +100%
assert.equal(food.kids.length, 1);
assert.equal(food.kids[0].id, "FOOD_GROCERIES");
const ent = b.lines.find((l) => l.id === "ENT")!;
assert.equal(ent.flag, true); // +300 on a 100 average
assert.equal(b.lines.find((l) => l.id === "RENT")!.kids.length, 0); // no detail rows, no children
assert.equal(b.lines.find((l) => l.id === "RENT")!.pct, null); // no history

// Drift needs both 25% and $25.
const d = (cur: number, avg: number) => breakdown([
  fun("2026-10-01", -cur), fun("2026-09-01", -avg), fun("2026-08-01", -avg), fun("2026-07-01", -avg),
], "2026-10").lines[0];
assert.equal(d(110, 100).flag, false); // +10%
assert.equal(d(124, 100).flag, false); // +24% and $24
assert.equal(d(126, 100).flag, true); // +26% and $26
assert.equal(d(26, 20).flag, false); // +30% but only $6
assert.equal(d(30, 100).flag, false); // a drop of 70% is not drift
// 1 month of history averages over that month, not 3.
const young = breakdown([fun("2026-10-01", -150), fun("2026-09-01", -100)], "2026-10").lines[0];
assert.equal(young.avg3, 100);
assert.equal(young.flag, true);

const tr = trend(rows, "2026-10", 12, 2);
assert.equal(tr.months.length, 12);
assert.equal(tr.months[11].month, "2026-10");
assert.equal(tr.months[0].month, "2025-11");
assert.equal(tr.months[11].income, 4020);
assert.equal(tr.months[11].spending, 2020);
assert.deepEqual(tr.cats.map((c) => c.id), ["RENT", "ENT", "other"]);
assert.equal(tr.months[11].by.other, 120);
assert.equal(tr.cats[0].color, "#112233");

const f = fiftyThirtyTwenty(rows, "2026-10");
assert.equal(f.income, 4020);
const [needs, wants, saved] = f.buckets;
assert.equal(needs.amount, 1500 + 120);
assert.equal(wants.amount, 400);
assert.equal(saved.amount, 2000);
assert.equal(f.other, 0);
assert.ok(Math.abs((saved.share ?? 0) - 2000 / 4020) < 1e-9);
assert.deepEqual(f.buckets.map((x) => x.target), [0.5, 0.3, 0.2]);
assert.equal(fiftyThirtyTwenty([], "2026-10").buckets[0].share, null);

const big = largest(rows, "2026-10", 3);
assert.deepEqual(big.map((r) => r.net), [-1500, -400, -100]);

console.log("cash-flow tests passed");
