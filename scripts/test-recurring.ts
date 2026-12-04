/**
 * Recurring detection and "anything look off?" tests on synthetic ledger rows: a monthly subscription
 * with a price increase, a yearly charge, a stopped series, groceries that must not count as recurring,
 * a duplicate charge, a fee, large one-offs and a category running hot. Then plans hidden among usage
 * overages, trials and pauses, a semiannual bill, a switched plan, person-to-person payments, a usual coffee
 * order and repeated shopping baskets.
 * Usage: npx tsx scripts/test-recurring.ts
 */
import assert from "node:assert/strict";
import { findLookOffs } from "../src/lib/analytics/checks";
import { addDays, detectRecurring } from "../src/lib/analytics/recurring";
import type { LedgerRow } from "../src/lib/analytics/ledger";

const TODAY = "2026-11-30";
const CAT = {
  ent: ["ENTERTAINMENT_TV_AND_MOVIES", "ENTERTAINMENT", "Entertainment"],
  fun: ["ENTERTAINMENT_OTHER_ENTERTAINMENT", "ENTERTAINMENT", "Entertainment"],
  svc: ["GENERAL_SERVICES_OTHER_GENERAL_SERVICES", "GENERAL_SERVICES", "General services"],
  food: ["FOOD_AND_DRINK_GROCERIES", "FOOD_AND_DRINK", "Food and drink"],
  cafe: ["FOOD_AND_DRINK_RESTAURANT", "FOOD_AND_DRINK", "Food and drink"],
  fee: ["BANK_FEES_INTEREST_CHARGE", "BANK_FEES", "Bank fees"],
  shop: ["GENERAL_MERCHANDISE_ELECTRONICS", "GENERAL_MERCHANDISE", "Shopping"],
  home: ["HOME_IMPROVEMENT_HARDWARE", "HOME_IMPROVEMENT", "Home improvement"],
  care: ["PERSONAL_CARE_HAIR_AND_BEAUTY", "PERSONAL_CARE", "Personal care"],
  ins: ["GENERAL_SERVICES_INSURANCE", "GENERAL_SERVICES", "General services"],
  coffee: ["FOOD_AND_DRINK_COFFEE", "FOOD_AND_DRINK", "Food and drink"],
  mkt: ["GENERAL_MERCHANDISE_ONLINE_MARKETPLACES", "GENERAL_MERCHANDISE", "Shopping"],
  rent: ["RENT_AND_UTILITIES_RENT", "RENT_AND_UTILITIES", "Rent and utilities"],
  bike: ["TRANSPORTATION_BIKES_AND_SCOOTERS", "TRANSPORTATION", "Transportation"],
  car: ["TRAVEL_RENTAL_CARS", "TRAVEL", "Travel"],
} as const;

let n = 0;

/** Builds one expense ledger row of `amt` dollars (positive = spent) on `date`. */
function row(date: string, merchant: string, amt: number, cat: keyof typeof CAT): LedgerRow {
  const [id, prim, name] = CAT[cat];
  n += 1;
  return {
    id: `t${n}`, posted_date: date, amount: -amt, net: -amt, merchant_norm: merchant, merchant_raw: merchant,
    raw_description: merchant, category_id: id, category_name: name, category_primary: prim,
    category_primary_name: name, category_kind: "expense", category_bucket: "want", category_color: null,
    account_id: "a1", account_name: "Card", account_kind: "credit", institution_name: "Bank", card_id: null,
  };
}

const rows: LedgerRow[] = [];
for (const d of ["2026-06-05", "2026-07-05", "2026-08-05", "2026-09-05"]) rows.push(row(d, "Streamy", 9.99, "ent"));
for (const d of ["2026-10-05", "2026-11-05"]) rows.push(row(d, "Streamy", 12.99, "ent"));
for (const d of ["2025-11-20", "2026-11-20"]) rows.push(row(d, "Cloud Backup", 59.99, "svc"));
for (const d of ["2026-01-10", "2026-02-10", "2026-03-10", "2026-04-10"]) rows.push(row(d, "Old Gym", 30, "svc"));
const GROCERIES = [45.12, 62.4, 51.77, 78.3];
for (let i = 0, d = "2026-08-03"; d <= TODAY; i++, d = addDays(d, 7)) {
  rows.push(row(d, "Safeway", GROCERIES[i % 4], "food"));
}
rows.push(row("2026-11-12", "Corner Cafe", 18.5, "cafe"), row("2026-11-13", "Corner Cafe", 18.5, "cafe"));
rows.push(row("2026-11-10", "Card Interest", 23.4, "fee"));
rows.push(row("2026-11-20", "Big Electronics", 450, "shop"));
for (const [d, a] of [["2026-05-01", 20], ["2026-07-01", 25], ["2026-09-01", 30], ["2026-11-22", 200]] as const) {
  rows.push(row(d, "Hardware Hut", a, "home"));
}
for (const [i, d] of ["2026-08-04", "2026-09-04", "2026-10-04"].entries()) rows.push(row(d, `Salon ${i}`, 100, "care"));
rows.push(row("2026-11-04", "Salon X", 130, "care"), row("2026-11-06", "Salon Y", 120, "care"));
rows.push({ ...row("2026-11-15", "Paycheck", 0, "svc"), amount: 3000, net: 3000, category_kind: "income" });

const series = detectRecurring(rows, TODAY);
const by = (m: string) => series.find((s) => s.merchant === m);

const stream = by("Streamy")!;
assert.equal(stream.cadence, "monthly");
assert.equal(stream.count, 6);
assert.equal(stream.lastAmount, 12.99);
assert.equal(stream.prior, 9.99);
assert.ok(stream.creep, "price increase detected");
assert.equal(stream.next, "2026-12-05");
assert.ok(!stream.stopped);
assert.equal(stream.monthly, 12.99, "a monthly charge costs its own amount per month");

const yearly = by("Cloud Backup")!;
assert.equal(yearly.cadence, "yearly");
assert.equal(yearly.next, "2027-11-20");
assert.ok(!yearly.stopped && !yearly.creep && yearly.sub);

const gym = by("Old Gym")!;
assert.ok(gym.stopped, "last charge 235 days ago is past 1.5 cadences");

assert.equal(by("Safeway"), undefined, "groceries with varying amounts are not recurring");
assert.equal(by("Corner Cafe"), undefined, "2 charges is not a series");
assert.equal(by("Hardware Hut"), undefined, "irregular gaps are not a series");
const sameGroceries = detectRecurring(
  rows.filter((r) => r.merchant_norm !== "Safeway").concat(
    ["2026-09-01", "2026-10-01", "2026-11-01"].map((d) => row(d, "Fresh Box", 40, "food")),
  ), TODAY,
);
assert.ok(sameGroceries.some((s) => s.merchant === "Fresh Box"), "equal-to-the-cent grocery charges count");

const finds = findLookOffs(rows, TODAY);
const kind = (k: string) => finds.filter((f) => f.kind === k);

assert.equal(kind("duplicate").length, 1);
assert.equal(kind("duplicate")[0].href, "/transactions?merchant=Corner%20Cafe");
assert.equal(kind("fee").length, 1);
assert.equal(kind("fee")[0].amount, 23.4);
assert.equal(kind("price").length, 1);
assert.ok(Math.abs(kind("price")[0].amount - 3) < 1e-9);
assert.deepEqual(
  kind("large").map((f) => f.title).sort(), ["Large charge: Big Electronics", "Large charge: Hardware Hut"],
);
const care = kind("pace").find((f) => f.title === "Personal care is running high")!;
assert.equal(care.href, "/transactions?category=PERSONAL_CARE&month=2026-11");
assert.equal(care.amount, 150);
assert.ok(!kind("pace").some((f) => f.title.startsWith("Entertainment")), "a category on pace is not flagged");
assert.ok(finds.every((f) => f.href.startsWith("/transactions?")));
assert.deepEqual(finds.map((f) => f.amount), [...finds.map((f) => f.amount)].sort((a, b) => b - a));
assert.equal(findLookOffs(rows.filter((r) => r.posted_date < "2026-09-01"), "2026-09-30").length, 0);

// Plans hidden by other charges, cadences beyond monthly, and payments to people.
const more: LedgerRow[] = [];
const months = (from: string, k: number) => Array.from({ length: k }, (_, i) => {
  const d = new Date(Date.parse(from + "T00:00:00Z"));
  d.setUTCMonth(d.getUTCMonth() + i);
  return d.toISOString().slice(0, 10);
});
for (const d of months("2026-01-19", 10)) more.push(row(d, "Code Tool", 20, "svc"));
const USAGE = [["2026-02-07", 6.95], ["2026-03-11", 13.63], ["2026-05-02", 24.7], ["2026-08-25", 4.07]] as const;
for (const [d, a] of USAGE) {
  more.push(row(d, "Code Tool", a, "svc"));
}
more.push(row("2026-06-17", "Calm App", 1, "care"), row("2026-06-22", "Calm App", 14.99, "care"));
for (const d of months("2026-07-02", 5)) more.push(row(d, "Calm App", 29.99, "care"));
for (const d of [...months("2025-12-10", 3), ...months("2026-08-26", 3)]) more.push(row(d, "Chat AI", 20, "svc"));
for (const d of ["2025-11-11", "2026-05-11", "2026-11-11"]) more.push(row(d, "Auto Insurer", 81.88, "ins"));
for (let d = "2026-07-02"; d <= "2026-08-18"; d = addDays(d, 7)) more.push(row(d, "Scooters", 13.9, "bike"));
for (const d of ["2026-09-27", "2026-10-27", "2026-11-27"]) more.push(row(d, "Scooters", 6.41, "bike"));
for (const d of ["2026-07-01", "2026-08-03", "2026-09-04", "2026-10-02"]) more.push(row(d, "Bean Bar", 5.25, "coffee"));
for (const [d, a] of [["2026-07-15", 7.1], ["2026-08-20", 3.8], ["2026-09-18", 11.4]] as const) {
  more.push(row(d, "Bean Bar", a, "coffee"));
}
const BASKETS = [["2025-06-08", 33.96], ["2025-09-14", 12.5], ["2026-06-07", 33.96], ["2026-08-02", 80.1]] as const;
for (const [d, a] of BASKETS) {
  more.push(row(d, "Big Market", a, "mkt"));
}
const VISITS = [["2025-01-10", 15], ["2025-04-02", 22.5], ["2025-08-19", 18], ["2026-01-08", 15], ["2026-05-30", 31]];
for (const [d, a] of VISITS) more.push(row(d as string, "Cinema", a as number, "fun"));
const venmo = (r: LedgerRow): LedgerRow => ({ ...r, institution_name: "Venmo", account_kind: "depository" });
for (const d of months("2026-07-01", 5)) more.push(venmo(row(d, "Landlord Person", 1500, "rent")));
for (const [d, a] of [["2026-08-02", 25], ["2026-09-01", 30], ["2026-10-02", 25], ["2026-11-01", 22]] as const) {
  more.push(venmo(row(d, "Friend Person", a, "cafe")));
}
const TRIPS = [["2025-11-07", 16.3], ["2025-11-13", 54.39], ["2026-01-25", 68.74], ["2026-10-18", 35.52],
  ["2026-11-08", 16.3]] as const;
for (const [d, a] of TRIPS) more.push(row(d, "Car Share", a, "car"));
more.push(venmo(row("2025-09-22", "Club Friend", 25, "ent")), venmo(row("2026-09-21", "Club Friend", 25, "ent")));

const found = detectRecurring(more, TODAY);
const get = (m: string) => found.find((s) => s.merchant === m);

const code = get("Code Tool");
assert.ok(code, "a $20 plan among usage overages is found");
assert.equal(code.cadence, "monthly");
assert.equal(code.count, 10);
assert.equal(code.lastAmount, 20);
assert.ok(!code.stopped && code.sub);

const calm = get("Calm App");
assert.ok(calm, "a plan after its trial charges is found");
assert.equal(calm.lastAmount, 29.99);
assert.equal(calm.count, 5);
assert.ok(!calm.creep, "the trial is not the prior price");

const chat = get("Chat AI");
assert.ok(chat, "a 6-month pause does not break a monthly plan");
assert.equal(chat.cadence, "monthly");
assert.equal(chat.count, 6);
assert.ok(!chat.stopped);

const ins = get("Auto Insurer");
assert.ok(ins, "a twice-yearly bill is found");
assert.equal(ins.cadence, "semiannual");
assert.equal(ins.next, "2027-05-11");
assert.ok(Math.abs(ins.monthly - (81.88 * 30.4375) / 182) < 1e-9);

const scoot = get("Scooters");
assert.ok(scoot, "a switched plan is found");
assert.equal(scoot.cadence, "monthly", "the plan charged most recently wins over the old weekly pass");
assert.equal(scoot.lastAmount, 6.41);
assert.ok(!scoot.stopped);

assert.equal(get("Bean Bar"), undefined, "a usual coffee order among other visits is not a subscription");
assert.equal(get("Big Market"), undefined, "2 equal shopping baskets a year apart are not a yearly plan");
assert.equal(get("Cinema"), undefined, "2 equal tickets a year apart among other visits are not a yearly plan");

const car = get("Car Share");
assert.ok(car, "a yearly car-share membership among trips is found");
assert.equal(car.cadence, "yearly");
assert.equal(car.lastAmount, 16.3);

const cancels = new Map([["Calm App", "2026-11-28"], ["Chat AI", "2026-01-01"], ["Auto Insurer", "2026-11-09"]]
  .map(([m, on]) => [m!, { on: on!, approx: m === "Chat AI" }]));
const withCancels = detectRecurring(more, TODAY, cancels);
const after = (m: string) => withCancels.find((x) => x.merchant === m)!;
assert.ok(after("Calm App").stopped && !after("Calm App").chargedAfterCancel, "a cancelled plan stops at once");
assert.equal(after("Calm App").cancelledOn, "2026-11-28");
assert.ok(after("Chat AI").cancelApprox && !after("Calm App").cancelApprox, "a month-only cancel is marked");
assert.ok(after("Chat AI").chargedAfterCancel && !after("Chat AI").stopped, "a charge after the cancel is flagged");
assert.ok(after("Auto Insurer").stopped && !after("Auto Insurer").chargedAfterCancel,
  "a charge posted 2 days before the cancel date is not after it");
assert.equal(after("Code Tool").cancelledOn, null);

const rent = get("Landlord Person");
assert.ok(rent, "rent to a person at the same amount every month is a series");
assert.equal(rent.cadence, "monthly");
assert.equal(get("Friend Person"), undefined, "monthly-ish payments to a friend at varying amounts are not");
assert.equal(get("Club Friend"), undefined, "2 equal payments to a person a year apart are not a yearly plan");

console.log("recurring and checks tests passed");
