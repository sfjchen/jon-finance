/**
 * Reimbursement tests on synthetic statements shaped like the real exports: a Chase card, a Venmo
 * month and a Wells Fargo checking account with Zelle. The files go through the real importers,
 * then the matcher and the summary, so the test covers the path a real import takes.
 * Usage: npm run test:reimbursements
 */
import assert from "node:assert/strict";
import { importerById } from "../src/lib/importers";
import { normalizeMerchant } from "../src/lib/pipeline/normalize";
import {
  CHAT, engineLink, guessP2P, HAND, learnP2P, matchReimbursements, memoCategory, p2pOf, personKey, splitOf, walletLine,
  type MatchTxn,
} from "../src/lib/reimbursements/match";
import { summarize, type LinkRow } from "../src/lib/reimbursements/summary";

const CHASE = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
09/05/2026,09/06/2026,AIRBNB * HMABC123,Travel,Sale,-600.00,
09/10/2026,09/11/2026,NOPA RESTAURANT,Food & Drink,Sale,-200.00,
09/14/2026,09/15/2026,COSTCO WHSE #0143,Groceries,Sale,-84.12,
09/20/2026,09/21/2026,UBER *TRIP,Travel,Sale,-36.40,
09/22/2026,09/22/2026,SAFEWAY #1234,Groceries,Sale,-40.00,
09/24/2026,09/24/2026,TACOLICIOUS,Food & Drink,Sale,-30.00,
09/25/2026,09/26/2026,SWEETGREEN PALO ALTO,Food & Drink,Sale,-30.00,
09/28/2026,09/28/2026,Payment Thank You-Mobile,,Payment,900.00,
10/09/2026,10/10/2026,TICKETMASTER,Entertainment,Sale,-60.00,`;

const VENMO = `Account Statement - (@jon-chen) - September 1st to October 31st 2026 ,,,,,,,,,,,,,,,,,,,,,
Account Activity,,,,,,,,,,,,,,,,,,,,,
,ID,Datetime,Type,Status,Note,From,To,Amount (total),Amount (tip),Amount (tax),Amount (fee),Tax Rate,Tax Exempt,Funding Source,Destination,Beginning Balance,Ending Balance,Statement Period Venmo Fees,Terminal Location,Year to Date Venmo Fees,Disclaimer
,,,,,,,,,,,,,,,,$0.00,,,,,
,4201000000000000001,2026-09-06T10:00:00,Payment,Complete,airbnb pt 1,Alex Kim,Jon Chen,+ $100.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000002,2026-09-11T21:05:00,Payment,Complete,Nopa dinner,Alex Kim,Jon Chen,+ $50.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000003,2026-09-12T09:12:00,Payment,Complete,dinner 🍜,Maya Patel,Jon Chen,+ $50.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000004,2026-09-15T18:30:00,Payment,Complete,costco run 🛒,Sam Lee,Jon Chen,+ $42.06,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000005,2026-09-20T23:40:00,Payment,Complete,airbnb rest,Alex Kim,Jon Chen,+ $100.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000006,2026-09-21T08:00:00,Payment,Complete,uber,Maya Patel,Jon Chen,+ $12.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000007,2026-09-23T12:00:00,Payment,Complete,happy birthday 🎂,Grace Wu,Jon Chen,+ $20.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000008,2026-09-26T13:00:00,Payment,Complete,lunch 🍔,Sam Lee,Jon Chen,+ $15.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000009,2026-09-27T10:00:00,Standard Transfer,Issued,,,,- $389.06,,,,,,Venmo balance,Wells Fargo Checking,,,,Venmo,,
,4201000000000000010,2026-10-08T19:00:00,Payment,Complete,tickets 🎟,Maya Patel,Jon Chen,+ $30.00,,,,,,,Venmo balance,,,,Venmo,,
,4201000000000000011,2026-10-12T19:00:00,Payment,Complete,Pizza 🍕,Jon Chen,Alex Kim,- $18.00,,,,,,Venmo balance,,,,,Venmo,,
,,,,,,,,,,,,,,,,,$0.00,,,,In case of errors…`;

const WELLS = `"09/13/2026","50.00","*","","ZELLE FROM DAVID PARK ON 09/13 REF # WF0AAAA111"
"09/27/2026","389.06","*","","VENMO CASHOUT 260927 1234567890 JON CHEN"
"10/01/2026","-2400.00","*","","ZELLE TO PALO ALTO PROPERTY MGMT ON 10/01 REF # WF0BBBB222"
"10/02/2026","800.00","*","","ZELLE FROM LEE SAM ON 10/02 REF # WF0CCCC333"
"10/03/2026","800.00","*","","ZELLE FROM DAVID PARK ON 10/03 REF # WF0DDDD444"`;

/** What the categorizer would assign, keyed by a word in the description. */
const CATEGORY: Array<[RegExp, string]> = [
  [/airbnb/i, "TRAVEL_LODGING"], [/nopa|tacolicious|sweetgreen/i, "FOOD_AND_DRINK_RESTAURANT"],
  [/costco|safeway/i, "FOOD_AND_DRINK_GROCERIES"], [/uber/i, "TRANSPORTATION_TAXIS_AND_RIDE_SHARES"],
  [/ticketmaster/i, "ENTERTAINMENT_SPORTING_EVENTS_AMUSEMENT_PARKS_AND_MUSEUMS"],
  [/property mgmt/i, "RENT_AND_UTILITIES_RENT"], [/venmo cashout/i, "TRANSFER_IN_ACCOUNT_TRANSFER"],
];

const txns: MatchTxn[] = [];
for (const [id, text] of [["chase", CHASE], ["venmo", VENMO], ["wells-fargo", WELLS]] as const) {
  const imp = importerById(id)!;
  for (const t of imp.parse(text).transactions) {
    txns.push({
      id: `${id}:${txns.length}`, institution: imp.institution, account_kind: imp.kind,
      posted_date: t.posted_date, authorized_date: t.authorized_date ?? null, amount: t.amount,
      raw_description: t.raw_description, merchant_raw: t.merchant_raw ?? null,
      merchant_norm: normalizeMerchant(t.raw_description, t.merchant_raw ?? null),
      category_id: t.category_hint ?? CATEGORY.find(([re]) => re.test(t.raw_description))?.[1] ?? null,
      plaid_pfc_primary: null,
      // The Venmo cash-out and its bank deposit are what detectTransfers pairs in the pipeline.
      is_transfer: !!t.is_transfer || /venmo cashout/i.test(t.raw_description), raw: t.raw ?? null,
    });
  }
}

/** Finds the one fixture row whose description contains `needle` (case-sensitive; Venmo rows quote the memo). */
function row(needle: string): MatchTxn {
  const hits = txns.filter((t) => t.raw_description.includes(needle));
  assert.equal(hits.length, 1, `fixture row "${needle}" should be unique, found ${hits.length}`);
  return hits[0]!;
}

// ---- Building blocks --------------------------------------------------------------------------
assert.deepEqual(splitOf(200, 50), { n: 4, kind: "clean" });
assert.deepEqual(splitOf(84.12, 42.06), { n: 2, kind: "clean" });
assert.deepEqual(splitOf(36.4, 12), { n: 3, kind: "rounded" });
assert.deepEqual(splitOf(60, 60), { n: 1, kind: "full" });
assert.equal(splitOf(60, 25), null);
assert.equal(memoCategory("dinner 🍜"), "FOOD_AND_DRINK");

// Plaid's Venmo feed: the person and memo share 1 line, and Plaid may guess a merchant from the memo.
assert.deepEqual(walletLine('Maya Patel "uber home 🚕"'), { person: "Maya Patel", memo: "uber home 🚕" });
assert.equal(walletLine("Standard transfer"), null);
const plaidVenmo = p2pOf({
  institution: "Venmo - Personal", account_kind: "depository", raw_description: 'Maya Patel "uber home 🚕"',
  merchant_raw: "Maya Patel", plaid_pfc_primary: "TRANSPORTATION", is_transfer: false,
  raw: { note: null, type: null, counterparties: [{ name: "Uber", type: "merchant" }] },
});
assert.equal(plaidVenmo?.person, "Maya Patel");
assert.equal(plaidVenmo?.memo, "uber home 🚕");
assert.equal(p2pOf({
  institution: "Venmo - Personal", account_kind: "depository", raw_description: "Doordash", merchant_raw: "DoorDash",
  plaid_pfc_primary: "FOOD_AND_DRINK", is_transfer: false,
  raw: { note: null, type: null, counterparties: [{ name: "DoorDash", type: "merchant" }] },
}), null, "a purchase paid from the Venmo balance is not a payment between people");
assert.equal(memoCategory("uber eats"), "FOOD_AND_DRINK");
assert.equal(memoCategory("uber"), "TRANSPORTATION");
assert.equal(memoCategory("fishing charter 🎣"), "ENTERTAINMENT");
assert.equal(memoCategory("🃏"), "ENTERTAINMENT");
assert.equal(memoCategory("♣️"), "ENTERTAINMENT");
assert.equal(memoCategory("thx"), null);
assert.equal(personKey("LEE SAM"), personKey("Sam Lee"), "bank and Venmo spellings are one person");
assert.equal(p2pOf(row("LEE SAM"))!.rail, "zelle");
assert.equal(p2pOf(row("Nopa dinner"))!.person, "Alex Kim");
assert.equal(p2pOf(row("VENMO CASHOUT")), null, "a cash-out is the wallet's own leg, not a person");
assert.equal(p2pOf(row("NOPA RESTAURANT")), null);
const chaseZelle = { ...row("LEE SAM"), raw_description: "Zelle payment from JOHN DOE 12345678901", merchant_raw: null };
assert.equal(p2pOf(chaseZelle)!.person, "JOHN DOE");

// ---- First run ---------------------------------------------------------------------------------
const first = matchReimbursements(txns, []);
const linkFor = (memo: string) => first.find((l) => l.repayment_id === row(memo).id);
const check = (memo: string, expense: string, status: "suggested" | "confirmed", amount: number) => {
  const l = linkFor(memo);
  assert.ok(l, `"${memo}" should get a link`);
  assert.equal(l.expense_id, row(expense).id, `"${memo}" should point at ${expense}`);
  assert.equal(l.status, status, `"${memo}" status (score ${l.score}, ${l.reasons.join(", ")})`);
  assert.equal(l.amount, amount);
};
// Memo names the merchant and the amount is a share: linked without review.
check("Nopa dinner", "NOPA RESTAURANT", "confirmed", 50);
check("costco run", "COSTCO WHSE", "confirmed", 42.06);
check("airbnb pt 1", "AIRBNB", "confirmed", 100); // partial repayments, 2 from 1 person
check("airbnb rest", "AIRBNB", "confirmed", 100);
check("“uber”", "UBER", "confirmed", 12); // a rounded third
// The memo does not name the purchase, but 2+ people paid the same clean share: linked without review.
check("dinner 🍜", "NOPA RESTAURANT", "confirmed", 50);
// Right purchase, but the memo does not name it, or there is no memo (Zelle): waits for review.
check("ZELLE FROM DAVID PARK ON 09/13", "NOPA RESTAURANT", "suggested", 50);
// Rent paid by Zelle, 2 roommates repay the same third by Zelle with no memo: matching shares without a memo
// are a strong suggestion, never proof on their own.
check("LEE SAM", "PROPERTY MGMT", "suggested", 800);
check("ZELLE FROM DAVID PARK ON 10/03", "PROPERTY MGMT", "suggested", 800);
check("tickets", "TICKETMASTER", "suggested", 30); // paid 1 day before the purchase was authorized
check("lunch 🍔", "SWEETGREEN", "suggested", 15); // 2 equal lunches: the closer one, never auto-confirmed
// Not reimbursements.
assert.equal(linkFor("happy birthday"), undefined, "a gift is not matched to the $40 grocery run");
assert.ok(!first.some((l) => [row("Standard Transfer").id, row("VENMO CASHOUT").id, row("Pizza").id].includes(l.repayment_id)));
assert.equal(first.length, 11);

// ---- Review, then a second run ------------------------------------------------------------------
let links: LinkRow[] = first.map((l, i) => ({ ...l, id: `l${i}`, source: "auto" }));
const review = (memo: string, status: LinkRow["status"]) => {
  links = links.map((l) => (l.repayment_id === row(memo).id ? { ...l, status, source: "user" } : l));
};
review("dinner 🍜", "confirmed");
review("LEE SAM", "confirmed");
review("ZELLE FROM DAVID PARK ON 10/03", "confirmed");
review("lunch 🍔", "rejected");
const second = matchReimbursements(txns, links);
assert.ok(second.every((l) => l.status === "suggested"), "confirmed links are never proposed twice");
assert.ok(!second.some((l) => l.repayment_id === row("lunch 🍔").id), "a rejected repayment is left for manual linking");
assert.deepEqual(
  second.map((l) => l.repayment_id).sort(),
  [row("ZELLE FROM DAVID PARK ON 09/13").id, row("tickets").id].sort(),
);

// A rerun over a short window (a daily sync) leaves older repayments and their suggestions alone.
const recent = matchReimbursements(txns, links, undefined, "2026-10-05");
assert.deepEqual(recent.map((l) => l.repayment_id), [row("tickets").id]);

// ---- Summary: owed per purchase and per person, net cost -----------------------------------------
const base = summarize(txns, links, []);
const of = (s: typeof base, needle: string) => s.expenses.find((e) => e.expense.id === row(needle).id)!;
assert.equal(of(base, "NOPA").received, 100);
assert.deepEqual(of(base, "NOPA").splitHint, { n: 4, expected: 150 }, "2 people paid a quarter each, so a third is likely missing");
assert.equal(of(base, "NOPA").outstanding, 0, "nothing is owed until the owner says so");
assert.equal(of(base, "AIRBNB").received, 200);
assert.equal(base.review.length, 2);
assert.deepEqual(base.unmatched.map((u) => u.person).sort(), ["Grace Wu", "Sam Lee"]);
assert.ok(base.unmatched.find((u) => u.person === "Sam Lee")!.candidates.some((c) => c.expense.id === row("TACOLICIOUS").id));

const shared = [
  { transaction_id: row("NOPA").id, expected_back: 150, shares: [], written_off: false },
  { transaction_id: row("AIRBNB").id, expected_back: null, shares: [{ person: "Alex Kim", amount: 200 }, { person: "Sam Lee", amount: 200 }], written_off: false },
  { transaction_id: row("PROPERTY MGMT").id, expected_back: 1600, shares: [], written_off: false },
  { transaction_id: row("SAFEWAY").id, expected_back: 20, shares: [], written_off: true },
];
const s = summarize(txns, links, shared, new Map([[personKey("LEE SAM"), "Sam Lee"]]));
assert.equal(of(s, "NOPA").outstanding, 50);
assert.equal(of(s, "NOPA").status, "open");
assert.deepEqual(of(s, "AIRBNB").people.map((p) => [p.person, p.received, p.outstanding]), [["Alex Kim", 200, 0], ["Sam Lee", 0, 200]]);
assert.equal(of(s, "PROPERTY MGMT").outstanding, 0, "both roommates' thirds were linked");
assert.equal(of(s, "SAFEWAY").status, "written_off");
assert.equal(of(s, "COSTCO").status, "settled");
assert.equal(s.totals.outstanding, 50 + 200);
assert.equal(s.totals.received, 100 + 200 + 42.06 + 12 + 1600);
const sam = s.people.find((p) => p.person === "Sam Lee")!;
assert.equal(sam.received, 842.06, "Venmo 'Sam Lee' and Zelle 'LEE SAM' roll up through the alias");
assert.equal(sam.outstanding, 200);
assert.equal(s.people.find((p) => p.person === "Unassigned")!.outstanding, 50);
assert.equal(-of(s, "NOPA").expense.amount - of(s, "NOPA").received, 100, "net cost of the $200 dinner so far");

// A deposit applied in part stays linkable for the rest, and per-person lines never exceed the purchase.
const partLink: LinkRow = {
  id: "part", expense_id: row("TACOLICIOUS").id, repayment_id: row("lunch 🍔").id, amount: 10, status: "confirmed",
  source: "user", score: null, reasons: [],
};
const part = summarize(txns, [...links.filter((l) => l.repayment_id !== row("lunch 🍔").id), partLink], [
  { transaction_id: row("TACOLICIOUS").id, expected_back: null, shares: [{ person: "Maya Patel", amount: 15 }], written_off: false },
]);
assert.equal(part.unmatched.find((u) => u.repayment.id === row("lunch 🍔").id)!.remaining, 5);
assert.equal(of(part, "TACOLICIOUS").outstanding, 5, "Sam paid 10 of the 15 expected");
assert.equal(of(part, "TACOLICIOUS").people.reduce((a, p) => a + p.outstanding, 0), 5, "lines add up to the headline");

console.table(s.expenses.map((e) => ({
  purchase: e.expense.merchant_norm, paid: -e.expense.amount, paid_back: e.received, still_owed: e.outstanding,
  net_cost: Math.round((-e.expense.amount - e.received) * 100) / 100, status: e.status,
})));
console.log(`reimbursements: ${first.length} links proposed (${first.filter((l) => l.status === "confirmed").length} auto-confirmed), all checks passed`);

// Context and learning: wider memo lexicon, Zelle memos, cash-outs, decisions that steer later guesses.
assert.equal(memoCategory("Skimon loves skiing group split"), "TRAVEL");
assert.equal(memoCategory("daniel and sean bday gifts split"), "GENERAL_MERCHANDISE");
assert.equal(memoCategory("laaaaa meinnnn"), "FOOD_AND_DRINK");
assert.equal(memoCategory("car sickness meds"), "MEDICAL");
const wallet = (over: Partial<MatchTxn>): MatchTxn => ({
  id: "x", institution: "Venmo - Personal", account_kind: "depository", posted_date: "2026-09-01",
  authorized_date: null, amount: -10, raw_description: 'Sam Lee "zzz"', merchant_raw: "Sam Lee", merchant_norm: "SAM LEE",
  category_id: null, plaid_pfc_primary: "TRANSFER_OUT", is_transfer: false, raw: null, ...over,
});
assert.equal(p2pOf(wallet({ raw_description: "Standard transfer", merchant_raw: null })), null, "a cash-out is not a person");
assert.equal(
  p2pOf(wallet({ institution: "Wells Fargo", raw_description: "ZELLE TO LEE SAM ON 05/01 REF # WFCT0ABC1 may rent" }))?.memo,
  "may rent",
);
const past = [1, 2].map((i) => wallet({
  id: `d${i}`, raw_description: 'Sam Lee "stola"', category_id: "FOOD_AND_DRINK_RESTAURANT", category_source: "user",
}));
const learned = learnP2P(past);
assert.equal(guessP2P(p2pOf(wallet({ raw_description: 'Maya Patel "stola again"', merchant_raw: "Maya Patel" }))!, learned)?.category,
  "FOOD_AND_DRINK", "a memo word the owner sorted before carries to another person");
assert.equal(guessP2P(p2pOf(wallet({ raw_description: 'Sam Lee "??"' }))!, learned)?.confidence, 0.5,
  "the payee's usual category is only a suggestion");
assert.equal(guessP2P(p2pOf(wallet({ raw_description: 'Maya Patel "??"', merchant_raw: "Maya Patel" }))!, learned), null);
const waiting = learnP2P(past.map((t) => ({ ...t, needs_review: true })));
assert.equal(waiting.token.size + waiting.person.size, 0, "a row still waiting for review teaches nothing");

// The same person sending the same amount back within a week is confirmed without a memo match.
const wash = matchReimbursements([
  wallet({ id: "out", amount: -180, posted_date: "2026-06-02", raw_description: 'Sam Lee "my man"' }),
  wallet({ id: "in", amount: 180, posted_date: "2026-06-06", raw_description: 'Sam Lee "you paid already"' }),
], []);
assert.deepEqual(wash.map((l) => [l.expense_id, l.repayment_id, l.status]), [["out", "in", "confirmed"]]);

// A payee and merchant the owner rejected before loses the suggestion; one they confirmed gains score.
const card = (id: string, date: string): MatchTxn => wallet({
  id, institution: "Chase", account_kind: "credit", amount: -60, posted_date: date, raw_description: "TRADER JOES",
  merchant_raw: "Trader Joe's", merchant_norm: "TRADER JOES", category_id: "FOOD_AND_DRINK_GROCERIES",
});
const pay = (id: string, date: string): MatchTxn => wallet({ id, amount: 30, posted_date: date, raw_description: 'Sam Lee "hi"' });
const two = [card("e1", "2026-08-01"), pay("r1", "2026-08-02"), card("e2", "2026-09-01"), pay("r2", "2026-09-02")];
const before = matchReimbursements(two, [], undefined, "2026-08-20").find((l) => l.repayment_id === "r2")!;
const after = (status: "confirmed" | "rejected") => matchReimbursements(
  two, [{ expense_id: "e1", repayment_id: "r1", amount: 30, status, source: "user", reasons: [] }], undefined, "2026-08-20",
).find((l) => l.repayment_id === "r2");
assert.ok(after("confirmed")!.score > before.score, "a confirmed pair raises the next one");
assert.ok((after("rejected")?.score ?? 0) < before.score, "a rejected pair lowers the next one");

// A rerun replaces only the matcher's own links: never a hand link from chat (still "auto"), a rejection or the owner's.
const lk = { expense_id: "e", repayment_id: "r", amount: 5 };
assert.equal(engineLink({ ...lk, status: "confirmed", source: "auto", reasons: ["memo names merchant"] }), true);
assert.equal(engineLink({ ...lk, status: "confirmed", source: "auto", reasons: [HAND] }), false);
assert.equal(engineLink({ ...lk, status: "confirmed", source: "auto", reasons: ["memo names merchant", CHAT] }), false,
  "a link a model confirmed in chat is not rebuilt by the next run");
assert.equal(engineLink({ ...lk, status: "rejected", source: "auto", reasons: [] }), false);
assert.equal(engineLink({ ...lk, status: "confirmed", source: "user", reasons: [] }), false);
