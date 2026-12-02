/**
 * Wealth analytics tests on synthetic data: reward rates for each program type (including a rotating
 * quarter, its cap and an excluded category), best-card choice and reward leak, emergency-fund months,
 * allocation, concentration and the Roth split.
 * Usage: npx tsx scripts/test-wealth.ts
 */
import assert from "node:assert/strict";
import {
  allocation, buildPositions, concentrated, isRoth, latestHoldings, totals, type HoldIn, type SecIn,
} from "../src/lib/analytics/investments";
import {
  breakdown, buckets, changeSince, daysBetween, emergencyMonths, essentialMonthly, rebuildHistory, shiftDays,
  type RebuildAcct,
} from "../src/lib/analytics/net-worth";
import {
  buildRanks, cardStatus, keysFor, parseProgram, rateOf, rewardLeak, toPurchases, whichCard, type Purchase,
  type RewardCard,
} from "../src/lib/analytics/rewards";

/** Builds a reward card from the same JSON the init migration seeds. */
function card(id: string, json: unknown): RewardCard {
  const program = parseProgram(json);
  assert.ok(program, `program ${id} parses`);
  return { id, name: id, program };
}

const venmo = card("venmo", {
  type: "auto_top_category", tiers: [0.03, 0.02, 0.01], categories: ["dining", "grocery", "gas", "transportation"],
});
const smartly = card("smartly", { type: "flat", base: 0.02, excluded: ["education", "insurance"] });
const prime = card("prime", { type: "fixed", base: 0.01, rates: { amazon: 0.05, gas: 0.02, dining: 0.02 } });
const cfu = card("cfu", { type: "fixed", base: 0.015, rates: { dining: 0.03, drugstore: 0.03 } });
const discover = card("discover", {
  type: "rotating", base: 0.01, bonus: 0.05, quarterly_cap: 1500,
  calendar: { "2026Q3": ["gas", "drugstore"], "2026Q4": ["entertainment", "dining"] },
});
const cards = [venmo, smartly, prime, cfu, discover];

const PRIMARIES = ["FOOD_AND_DRINK", "GENERAL_MERCHANDISE", "GENERAL_SERVICES", "TRANSPORTATION"];

/** Builds a purchase with the reward keys of a ledger category. */
function buy(date: string, amount: number, cat: string, merchant: string, card_id: string | null): Purchase {
  const primary = PRIMARIES.find((p) => cat.startsWith(p)) ?? null;
  return { date, amount, keys: keysFor(cat, primary, merchant), card_id, merchant };
}

// Category and merchant mapping.
assert.deepEqual(keysFor("FOOD_AND_DRINK_RESTAURANT", "FOOD_AND_DRINK", "nopa"), ["dining"]);
assert.deepEqual(keysFor("FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK", "safeway"), ["grocery"]);
assert.deepEqual(keysFor("GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", "GENERAL_MERCHANDISE", "amazon"), ["amazon"]);
assert.deepEqual(keysFor("FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK", "whole foods"), ["whole_foods", "grocery"]);
assert.deepEqual(keysFor("RENT_AND_UTILITIES_RENT", "RENT_AND_UTILITIES", "landlord"), []);
assert.equal(parseProgram({ type: "mystery" }), null);

// Reward rate per program type.
const dining = buy("2026-11-05", 100, "FOOD_AND_DRINK_RESTAURANT", "nopa", "smartly");
const amazon = buy("2026-11-06", 100, "GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", "amazon", "smartly");
const tuition = buy("2026-11-07", 100, "GENERAL_SERVICES_EDUCATION", "stanford", "smartly");
const gasQ4 = buy("2026-11-08", 100, "TRANSPORTATION_GAS", "shell", "smartly");
const gasQ3 = buy("2026-08-08", 100, "TRANSPORTATION_GAS", "shell", "smartly");
const ranks = buildRanks(cards, [dining, dining, gasQ4, amazon]);
assert.equal(rateOf(smartly, dining, ranks), 0.02, "flat base");
assert.equal(rateOf(smartly, tuition, ranks), 0, "flat excluded category earns nothing");
assert.equal(rateOf(prime, amazon, ranks), 0.05, "fixed bonus");
assert.equal(rateOf(prime, tuition, ranks), 0.01, "fixed base");
assert.equal(rateOf(cfu, tuition, ranks), 0.015, "fixed base above 1%");
assert.equal(rateOf(discover, dining, ranks), 0.05, "rotating Q4 dining");
assert.equal(rateOf(discover, gasQ4, ranks), 0.01, "rotating gas is not in Q4");
assert.equal(rateOf(discover, gasQ3, ranks), 0.05, "rotating gas in Q3");
assert.equal(rateOf(venmo, dining, ranks), 0.03, "auto-top: dining is the top category");
assert.equal(rateOf(venmo, gasQ4, ranks), 0.02, "auto-top: gas is second");
assert.equal(rateOf(venmo, amazon, ranks), 0.01, "auto-top: other categories earn the last tier");

// Which-card matrix.
const rows = whichCard([dining, amazon, tuition], cards, buildRanks(cards, [dining, amazon, tuition]));
const by = new Map(rows.map((r) => [r.key, r]));
assert.equal(by.get("dining")?.best, "discover", "dining: Q4 discover 5% beats venmo 3%");
assert.equal(by.get("amazon")?.best, "prime");
assert.equal(by.get("education")?.best, "cfu", "excluded spend: cfu 1.5% beats smartly 0%");
assert.equal(rows[0]?.label, "Dining", "rows sort by spend, ties keep input order");

// Reward leak: dining on Smartly (2% vs Discover 5%), Amazon on Prime (best), tuition on Smartly (0 vs CFU 1.5%).
const mix = [dining, amazon, { ...amazon, card_id: "prime" }, tuition, { ...dining, card_id: null }];
const leak = rewardLeak(mix, cards, ranks);
assert.equal(+leak.earned.toFixed(2), 2 + 2 + 5 + 0, "earned on cards used");
assert.equal(+leak.best.toFixed(2), 5 + 5 + 5 + 1.5, "earned on best cards");
assert.equal(+leak.leak.toFixed(2), 3 + 3 + 0 + 1.5, "leak = best - earned, debit purchase excluded");
assert.equal(leak.merchants[0]?.merchant, "nopa");
assert.equal(leak.merchants.find((m) => m.merchant === "amazon")?.leak.toFixed(2), "3.00", "Amazon on smartly");

// The rotating cap: a 1,500 bonus pool, then base rate.
const big = buy("2026-11-10", 1_400, "FOOD_AND_DRINK_RESTAURANT", "omakase", "discover");
const next = buy("2026-11-12", 500, "FOOD_AND_DRINK_RESTAURANT", "omakase", "discover");
const capped = rewardLeak([big, next], [discover, smartly], buildRanks([discover, smartly], [big, next]));
const second = 100 * 0.05 + 400 * 0.01;
assert.equal(+capped.earned.toFixed(2), +(1_400 * 0.05 + second).toFixed(2), "cap splits the 2nd purchase");
assert.equal(+capped.leak.toFixed(2), +(500 * 0.02 - second).toFixed(2), "past the cap, smartly wins");

// Utilization and due dates.
const acct = { current_balance: 400, credit_limit: 1_000, card_limit: null };
const stmt = {
  last_statement_balance: 300, last_statement_issue_date: "2026-11-15", next_payment_due_date: "2026-12-05",
  minimum_payment_amount: 35, last_payment_amount: null, last_payment_date: null, is_overdue: false,
};
const st = cardStatus(acct, stmt, "2026-12-01");
assert.equal(st.util, 0.4);
assert.ok(st.utilFlag && st.dueFlag && st.dueIn === 4);
assert.ok(!cardStatus(acct, { ...stmt, next_payment_due_date: "2026-12-20" }, "2026-12-01").dueFlag, "due in 19 days");
assert.ok(cardStatus(acct, { ...stmt, next_payment_due_date: "2026-11-28" }, "2026-12-01").dueFlag, "overdue");
const settled = { ...stmt, last_payment_amount: 300, last_payment_date: "2026-11-30" };
assert.ok(!cardStatus(acct, settled, "2026-12-01").dueFlag, "paid in full after the statement");
assert.ok(!cardStatus({ ...acct, current_balance: 200 }, stmt, "2026-12-01").utilFlag, "20% is fine");

// Ledger rows to purchases: refunds and non-expense rows drop out, only credit accounts carry a card.
const ledger = [
  { posted_date: "2026-11-01", net: -50, category_id: "TRANSPORTATION_GAS", category_primary: "TRANSPORTATION",
    category_kind: "expense", account_kind: "credit", card_id: "prime", merchant_norm: "shell" },
  { posted_date: "2026-11-02", net: 20, category_id: "TRANSPORTATION_GAS", category_primary: "TRANSPORTATION",
    category_kind: "expense", account_kind: "credit", card_id: "prime", merchant_norm: "shell" },
  { posted_date: "2026-11-03", net: -9, category_id: "INCOME_WAGES", category_primary: "INCOME",
    category_kind: "income", account_kind: "depository", card_id: null, merchant_norm: "employer" },
  { posted_date: "2026-11-04", net: -12, category_id: "FOOD_AND_DRINK_COFFEE", category_primary: "FOOD_AND_DRINK",
    category_kind: "expense", account_kind: "depository", card_id: null, merchant_norm: "blue bottle" },
];
const pu = toPurchases(ledger);
assert.equal(pu.length, 2);
assert.deepEqual([pu[0]?.card_id, pu[1]?.card_id], ["prime", null]);

// Emergency fund: 3 full months before December 2026, need-bucket expenses only, net of reimbursements.
const need = (posted_date: string, net: number) =>
  ({ posted_date, net, category_kind: "expense", category_bucket: "need" });
const ess = essentialMonthly([
  need("2026-08-31", -999), need("2026-09-01", -1_000), need("2026-10-15", -1_000), need("2026-11-30", -1_100),
  need("2026-11-10", 100), need("2026-12-01", -500),
  { posted_date: "2026-10-01", net: -300, category_kind: "expense", category_bucket: "want" },
], "2026-12-01");
assert.deepEqual([ess.start, ess.end], ["2026-09-01", "2026-12-01"]);
assert.equal(ess.avg, 3_000 / 3, "window excludes August, the current month and wants");
assert.equal(emergencyMonths(5_000, ess.avg), 5);
assert.equal(emergencyMonths(5_000, 0), null);

// Net worth: breakdown, buckets and change over a series.
const accts = [
  { id: "a", name: "Checking", institution_name: "WF", kind: "depository" as const, current_balance: 3_000 },
  { id: "b", name: "Roth IRA", institution_name: "Fidelity", kind: "investment" as const, current_balance: 7_000 },
  { id: "c", name: "Card", institution_name: "Chase", kind: "credit" as const, current_balance: 500 },
];
const bk = buckets(accts);
assert.deepEqual([bk.cash, bk.invested, bk.owed, bk.net], [3_000, 7_000, 500, 9_500]);
const rowsBd = breakdown(accts);
assert.deepEqual(rowsBd.map((r) => r.id), ["b", "a", "c"]);
assert.equal(rowsBd[0]?.share, 0.7);
assert.equal(rowsBd[2]?.share, 1);
const series = [
  { as_of: "2025-12-01", assets: 0, liabilities: 0, net: 4_000 },
  { as_of: "2026-11-01", assets: 0, liabilities: 0, net: 8_000 },
];
assert.equal(changeSince(series, 9_500, "2026-12-01", 30), 1_500);
assert.equal(changeSince(series, 9_500, "2026-12-01", 365), 5_500);
assert.equal(changeSince(series.slice(1), 9_500, "2026-12-01", 365), null, "history too short");

// Investments: Roth split, latest snapshot, positions, allocation, concentration.
assert.ok(isRoth({ subtype: "roth", name: "Brokerage" }) && isRoth({ subtype: null, name: "Rollover IRA" }));
assert.ok(!isRoth({ subtype: "brokerage", name: "Individual" }));
const secs = new Map<string, SecIn>([
  ["vti", { id: "vti", ticker: "VTI", name: "Vanguard Total Market", type: "etf", asset_class: "us_stock",
    close_price: 300, is_cash_equivalent: false }],
  ["nvda", { id: "nvda", ticker: "NVDA", name: "Nvidia", type: "equity", asset_class: null,
    close_price: 100, is_cash_equivalent: false }],
  ["cash", { id: "cash", ticker: "CUR:USD", name: "Cash", type: "cash", asset_class: "cash",
    close_price: 1, is_cash_equivalent: true }],
]);
const hold = (
  account_id: string, security_id: string, as_of: string, quantity: number, cost: number | null, value: number | null,
): HoldIn => ({
  account_id, security_id, as_of, quantity, cost_basis: cost, institution_price: null, institution_value: value,
});
const latest = latestHoldings([
  hold("t", "vti", "2026-11-29", 10, 2_500, 3_000), hold("t", "vti", "2026-11-30", 10, 2_500, 3_000),
  hold("t", "nvda", "2026-11-30", 20, null, null), hold("t", "cash", "2026-11-30", 1_000, 1_000, 1_000),
  hold("t", "nvda", "2026-11-28", 99, null, null),
]);
assert.equal(latest.length, 3, "only the 11-30 snapshot");
const pos = buildPositions(latest, secs);
assert.deepEqual(pos.map((p) => p.ticker), ["VTI", "NVDA", "CUR:USD"], "sorted by value; NVDA priced from close_price");
const tot = totals(pos);
assert.equal(tot.value, 6_000);
assert.equal(tot.cost, 3_500, "cost basis only where it exists");
assert.equal(tot.gain, 500);
assert.equal(+(tot.gainPct ?? 0).toFixed(4), 0.1429);
assert.equal(pos[0]?.gain, 500);
assert.equal(pos[1]?.gain, null);
assert.deepEqual(
  allocation(pos).map((s) => [s.label, s.value]), [["us_stock", 3_000], ["equity", 2_000], ["cash", 1_000]],
  "falls back to security type when asset_class is empty");
assert.deepEqual(concentrated(pos).map((p) => p.ticker), ["VTI", "NVDA"], "cash is never flagged");
assert.deepEqual(concentrated(pos, 0.4).map((p) => p.ticker), ["VTI"]);

// Rebuilt history: checking, a card, a snapshot reset and an account that starts later.
const fl = (d: string, amount: number) => ({ posted_date: d, amount });
const chk: RebuildAcct = {
  kind: "depository", current_balance: 1000, snaps: [], flows: [fl("2026-12-01", -200), fl("2026-11-30", 500),
    fl("2026-11-28", -100)],
};
const cc: RebuildAcct = {
  kind: "credit", current_balance: 300, snaps: [], flows: [fl("2026-12-01", -50), fl("2026-11-30", 100),
    fl("2026-11-29", -150)],
};
const at = (h: ReturnType<typeof rebuildHistory>, d: string) => h.find((p) => p.as_of === d);
const h1 = rebuildHistory([chk], "2026-12-02", "2026-12-03");
assert.deepEqual(h1.map((p) => p.as_of)[0], "2026-11-28", "starts at the earliest transaction");
assert.deepEqual(h1.map((p) => p.assets), [700, 700, 1200, 1000, 1000], "checking walks back: bal - net");
assert.ok(h1.every((p) => !p.real && p.liabilities === 0 && p.net === p.assets));
const h2 = rebuildHistory([chk, cc], "2026-12-02", "2026-12-03");
assert.deepEqual(h2.map((p) => p.liabilities), [0, 350, 250, 300, 300],
  "card owed walks back: owed + net (purchase raises it); nothing before its first transaction");
assert.equal(at(h2, "2026-11-30")?.net, 1200 - 250, "net = cash - owed");
assert.equal(at(h2, "2026-11-29")?.net, 700 - 350);
assert.equal(at(h2, "2026-11-28")?.net, 700, "card contributes nothing before its first transaction");
assert.equal(
  rebuildHistory([chk, cc], "2026-12-02", "2026-12-01").at(-1)?.as_of, "2026-11-30", "stops before `before`",
);
// A real snapshot resets the running balance, so earlier days start from it.
const drift: RebuildAcct = {
  kind: "depository", current_balance: 500, snaps: [{ as_of: "2026-11-30", current: 450 }],
  flows: [fl("2026-12-01", -50), fl("2026-11-30", -20), fl("2026-11-29", 10)],
};
const h3 = rebuildHistory([drift], "2026-12-02", "2026-12-03");
assert.deepEqual(h3.map((p) => p.assets), [470, 450, 500, 500], "snapshot 450 replaces the walked 550");
// Account that starts later joins when its first transaction posts.
const late: RebuildAcct = { kind: "depository", current_balance: 80, snaps: [], flows: [fl("2026-12-01", -20)] };
const h4 = rebuildHistory([chk, late], "2026-12-02", "2026-12-03");
assert.equal(at(h4, "2026-11-30")?.assets, 1200, "late account absent before its first transaction");
assert.equal(at(h4, "2026-12-01")?.assets, 1080);
// Investment and other accounts are not rebuilt; empty input gives no points.
const inv: RebuildAcct = { kind: "investment", current_balance: 9_000, snaps: [], flows: [fl("2026-11-01", 5)] };
assert.deepEqual(rebuildHistory([inv], "2026-12-02", "2026-12-03"), []);
assert.deepEqual(rebuildHistory([], "2026-12-02", "2026-12-03"), []);
// Long histories sample weekly and still end on the last day.
const long: RebuildAcct = {
  kind: "depository", current_balance: 100, snaps: [], flows: [fl(shiftDays("2026-12-02", -500), 1)],
};
const h5 = rebuildHistory([long], "2026-12-02", "2026-12-03");
assert.ok(h5.length < 100 && h5.at(-1)?.as_of === "2026-12-02", "weekly sampling keeps the last day");
assert.equal(daysBetween(h5[0]!.as_of, h5[1]!.as_of), 7, "7-day step");

process.stdout.write("test-wealth: all passed\n");
