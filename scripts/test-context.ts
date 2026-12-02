/**
 * Context-signal tests on synthetic rows: memo cleanup, fuzzy merchant names, events, group paybacks, payments
 * sent to other people, washes in either order, learning thresholds, calibration from the owner's decisions,
 * and the review model the page shows. Every signal has a case that must match and one that must not.
 * Usage: npx tsx scripts/test-context.ts
 */
import assert from "node:assert/strict";
import { buildContext, buildEvents, personStats, refile, trusted } from "../src/lib/reimbursements/context";
import {
  BULK, BULK_CONFIDENCE, calibrateCategories, calibrateLinks, fileGuess, guessP2P, learnP2P, linkKind,
  matchReimbursements, type ExistingLink,
} from "../src/lib/reimbursements/match";
import { cleanMemo, memoHit, namesMerchant, p2pOf, tokens, type MatchTxn } from "../src/lib/reimbursements/p2p";
import { buildReview } from "../src/lib/reimbursements/review";
import { summarize } from "../src/lib/reimbursements/summary";

let seq = 0;

/** Builds a Venmo payment between the owner and `person` (amount < 0 means the owner paid). */
function venmo(person: string, memo: string, amount: number, date: string, over: Partial<MatchTxn> = {}): MatchTxn {
  return {
    id: `v${++seq}`, institution: "Venmo", account_kind: "depository", posted_date: date, authorized_date: null, amount,
    raw_description: `${person} "${memo}"`, merchant_raw: person, merchant_norm: person.toUpperCase(),
    category_id: amount > 0 ? "TRANSFER_IN_OTHER_TRANSFER_IN" : null, category_source: "none", needs_review: amount < 0,
    plaid_pfc_primary: amount > 0 ? "TRANSFER_IN" : "TRANSFER_OUT", is_transfer: false, raw: null, ...over,
  };
}

/** Builds a card purchase. */
function card(merchant: string, amount: number, date: string, category: string): MatchTxn {
  return {
    id: `c${++seq}`, institution: "Chase", account_kind: "credit", posted_date: date, authorized_date: date,
    amount: -amount, raw_description: merchant, merchant_raw: merchant, merchant_norm: merchant.toUpperCase(),
    category_id: category, category_source: "plaid", plaid_pfc_primary: null, is_transfer: false, raw: null,
  };
}

// ---- Memo reading -------------------------------------------------------------------------------------
assert.equal(cleanMemo(":pumpkin_spice_latte:").trim(), "pumpkin spice latte");
assert.equal(memoHit(":pumpkin_spice_latte:")?.category, "FOOD_AND_DRINK", "emoji codes split on underscores");
assert.equal(memoHit("both of ur dinners")?.category, "FOOD_AND_DRINK", "a plural reads as its singular");
assert.equal(memoHit("dinnerrrr")?.word, "dinner", "stretched letters squeeze");
assert.equal(memoHit("airbnb w alin 🏠")?.category, "TRAVEL", "a word beats an emoji");
assert.equal(memoHit("🏠")?.category, "RENT_AND_UTILITIES");
assert.equal(memoHit("sucker"), null);
for (const m of ["skinny jeans", "skip it", "skittles"]) assert.equal(memoHit(m), null, `"${m}" is not skiing`);
assert.equal(memoHit("skiing")?.category, "TRAVEL");
assert.equal(memoHit("ski trip")?.category, "TRAVEL");
assert.equal(memoHit("costco trip")?.category, "FOOD_AND_DRINK", "a bare trip is no travel keyword");
assert.equal(memoHit("flu shot")?.category, "MEDICAL", "a shot at the pharmacy is not a drink");
assert.ok(!tokens("thx bro lol").size, "filler words carry nothing");

// ---- Fuzzy merchant names -----------------------------------------------------------------------------
assert.equal(namesMerchant(tokens("zhangliang!!"), "ZHANGLIANG MALATANG"), "zhangliang");
assert.equal(namesMerchant(tokens("traderjoes run"), "TRADER JOES"), "traderjoes", "words run together");
assert.equal(namesMerchant(tokens("chipotel"), "CHIPOTLE MEXICAN GRILL"), "chipotel", "a typo of 8+ letters");
assert.equal(namesMerchant(tokens("chippers"), "CHIPOTLE"), null, "a different word stays different");
assert.equal(namesMerchant(tokens("bar"), "BARCELONA CAFE"), null, "short words need an exact match");
assert.equal(namesMerchant(tokens("pizza 2"), "PIZZA MY HEART"), "pizza");

// ---- Events -------------------------------------------------------------------------------------------
const ski1 = venmo("Ann Lee", "tahoe lift", -80, "2026-01-10");
const ski2 = venmo("Bo Park", "tahoe gas", -20, "2026-01-11");
const later = venmo("Cy Wu", "tahoe again", -30, "2026-01-25");
const quiet = venmo("Bo Park", "", -15, "2026-01-12");
const ev = buildEvents([ski1, ski2, later, quiet]);
assert.equal(ev.get(ski1.id)?.id, ev.get(ski2.id)?.id, "a shared memo word within 3 days joins an event");
assert.equal(ev.get(quiet.id)?.id, ev.get(ski2.id)?.id, "the same person within 3 days joins it too");
assert.equal(ev.get(later.id), undefined, "the same word 2 weeks later is another outing");
const chain = [0, 2, 4, 6].map((d) => venmo("Di Fox", "", -10, `2026-02-0${1 + d}`));
const chained = buildEvents(chain);
assert.notEqual(chained.get(chain[0]!.id)?.id, chained.get(chain[3]!.id)?.id, "an event never spans more than 3 days");

// A $120 dinner paid back by 2 people with food memos (unequal shares) anchors an event.
const nopa = card("NOPA", 120, "2026-03-01", "FOOD_AND_DRINK_RESTAURANT");
const g1 = venmo("Ann Lee", "dinner!", 45, "2026-03-02");
const g2 = venmo("Bo Park", "food 🍜", 35, "2026-03-03");
const groupEv = buildEvents([nopa, g1, g2]);
assert.equal(groupEv.get(g1.id)?.anchor, nopa.id);
assert.ok(groupEv.get(g1.id)!.why.some((w) => /2 people paid within 4d of NOPA/.test(w)));
for (const [name, rows] of [
  ["no memo", [nopa, venmo("Ann Lee", "", 40, "2026-03-02"), venmo("Bo Park", "", 35, "2026-03-03")]],
  ["memo of another category",
    [nopa, venmo("Ann Lee", "uber", 40, "2026-03-02"), venmo("Bo Park", "lyft", 35, "2026-03-03")]],
  ["more than the purchase",
    [nopa, venmo("Ann Lee", "dinner", 70, "2026-03-02"), venmo("Bo Park", "dinner", 60, "2026-03-03")]],
  ["1 person", [nopa, venmo("Ann Lee", "dinner", 40, "2026-03-02"), venmo("Ann Lee", "dinner pt 2", 35, "2026-03-03")]],
] as const) {
  assert.equal(buildEvents([...rows]).get(rows[1].id)?.anchor ?? null, null, `no group anchor: ${name}`);
}

// ---- Category guesses from context --------------------------------------------------------------------
const ctx = buildContext([ski1, ski2, later, quiet]);
const guess = guessP2P(p2pOf(quiet)!, learnP2P([]), quiet, ctx);
assert.equal(guess?.category, "TRAVEL", "an outflow with no memo takes its outing's category");
assert.equal(guess?.kind, "event");
assert.equal(fileGuess(guess!, new Map()), false, "an event guess is a suggestion until the owner trusts it");
assert.equal(fileGuess(guess!, new Map([["event", { yes: 10, no: 0 }]])), false,
  "an outing guess never files, since a person's other payments inflate its record");
assert.equal(guessP2P(p2pOf(later)!, learnP2P([]), later, ctx)?.kind, "memo keyword", "the memo outranks an event");
const memoKw = guessP2P(p2pOf(ski1)!, learnP2P([]))!;
assert.equal(fileGuess(memoKw, new Map([["memo keyword", { yes: 7, no: 3 }]])), false, "70% kept stops auto-filing");
assert.equal(fileGuess(memoKw, new Map([["memo keyword", { yes: 3, no: 0 }]])), true, "under 10 decisions: fixed 0.6");

// One owner decision on a memo word suggests; 2 decisions file.
const sorted = (memo: string, d: string) =>
  venmo("Eve Ng", memo, -12, d,
    { category_id: "FOOD_AND_DRINK_RESTAURANT", category_source: "user", needs_review: false });
const next = venmo("Fay Oh", "stola time", -9, "2026-04-20");
const once = guessP2P(p2pOf(next)!, learnP2P([sorted("stola", "2026-04-01")]))!;
assert.equal(once.confidence, 0.55);
assert.equal(fileGuess(once, new Map()), false, "1 decision never files other payments");
const twice = guessP2P(p2pOf(next)!, learnP2P([sorted("stola", "2026-04-01"), sorted("stola again", "2026-04-08")]))!;
assert.equal(twice.confidence, 0.65);
assert.equal(fileGuess(twice, new Map()), true);
assert.equal(twice.evidence.length, 2, "the decisions it learned from are the evidence");

// Calibration of categories: each owner-categorized payment is re-guessed without its own lesson.
const decided = [
  venmo("Gil Ro", "pizza", -10, "2026-05-01", { category_id: "FOOD_AND_DRINK", category_source: "user",
    needs_review: false }),
  venmo("Gil Ro", "sushi", -10, "2026-05-09", { category_id: "ENTERTAINMENT", category_source: "user",
    needs_review: false }),
];
assert.deepEqual(calibrateCategories(decided).get("memo keyword"), { yes: 1, no: 1 });

// ---- Links: payments sent to others, washes, group bonus ----------------------------------------------
const toX = venmo("Hal Ito", "concert", -60, "2026-06-01");
const fromY = venmo("Ida Ku", "", 30, "2026-06-03");
assert.ok(!matchReimbursements([toX, fromY], []).length, "a payment I sent to X is not what Y pays me back for");
const fromY2 = venmo("Ida Ku", "concert tix", 30, "2026-06-03");
assert.ok(matchReimbursements([toX, fromY2], []).length, "unless both memos name the same thing");

const gotFirst = venmo("Jo Le", "oops", 45, "2026-07-01"), sentBack = venmo("Jo Le", "returning", -45, "2026-07-04");
const wash = matchReimbursements([gotFirst, sentBack], []);
assert.deepEqual(wash.map((l) => [l.expense_id, l.status]), [[sentBack.id, "confirmed"]], "a wash in either order");
assert.ok(!matchReimbursements([gotFirst, { ...sentBack, posted_date: "2026-07-12" }], []).length,
  "11 days apart is not a wash");

const group = matchReimbursements([nopa, g1, g2], [], undefined, "", buildContext([nopa, g1, g2]));
assert.ok(group.every((l) => l.expense_id === nopa.id && l.reasons.includes("several people paid right after")));
assert.ok(group.every((l) => l.status === "suggested"), "a group alone never auto-confirms");

// ---- Links: calibration from the owner's decisions ---------------------------------------------------
const share = (i: number, status: "confirmed" | "rejected"): ExistingLink => ({
  expense_id: `e${i}`, repayment_id: `r${i}`, amount: 10, status, source: "user",
  reasons: ["clean 1/3 share", "memo fits category", "2d after"],
});
assert.equal(linkKind(share(0, "confirmed").reasons!), "memo fits category");
const tenYes = Array.from({ length: 10 }, (_, i) => share(i, "confirmed"));
assert.deepEqual(calibrateLinks(tenYes).get("memo fits category"), { yes: 10, no: 0 });
assert.equal(trusted(calibrateLinks(tenYes).get("memo fits category"), false), true);
assert.equal(trusted(calibrateLinks(tenYes.slice(1)).get("memo fits category"), false), false, "9 is not enough");
const lunch = card("SWEETGREEN", 36, "2026-08-01", "FOOD_AND_DRINK_RESTAURANT");
const third = venmo("Kim Lo", "lunch", 12, "2026-08-02");
assert.equal(matchReimbursements([lunch, third], [])[0]?.status, "suggested",
  "fixed rule: a category fit is not proof");
assert.equal(matchReimbursements([lunch, third], tenYes)[0]?.status, "confirmed", "10 kept fits make it proof");
const named = venmo("Kim Lo", "sweetgreen", 12, "2026-08-02");
const mixed = [...Array.from({ length: 7 }, (_, i) => ({ ...share(i, "confirmed"), reasons: ["memo names merchant"] })),
  ...Array.from({ length: 3 }, (_, i) => ({ ...share(i + 7, "rejected"), reasons: ["memo names merchant"] }))];
assert.equal(matchReimbursements([lunch, named], [])[0]?.status, "confirmed");
assert.equal(matchReimbursements([lunch, named], mixed)[0]?.status, "suggested", "70% kept stops auto-confirming");

// ---- Plaid wallet rows without a quoted line ---------------------------------------------------------------
const plaidRow = (desc: string, pfc: string, raw: object) => p2pOf({
  institution: "Venmo - Personal", account_kind: "depository", raw_description: desc, merchant_raw: null,
  plaid_pfc_primary: pfc, is_transfer: false, raw: { note: null, type: null, ...raw },
});
assert.equal(plaidRow("Venmo Cash Back", "INCOME", { counterparties: [] }), null,
  "an unquoted row with no name is no payment (the categorizer holds it for review, away from the LLM)");
const old = plaidRow("Jane Doe", "FOOD_AND_DRINK", { original_description: 'Jane Doe "tacos"', counterparties: [] });
assert.deepEqual([old?.person, old?.memo], ["Jane Doe", "tacos"], "the quoted line is read from the original too");
assert.equal(plaidRow("Standard Transfer", "TRANSFER_OUT", { counterparties: [{ type: "payment_app" }] }), null,
  "a cash-out is no person");
assert.equal(plaidRow("Sold 0.00892687 ETH", "INCOME", { counterparties: [] }), null, "a crypto trade is no person");
assert.equal(plaidRow("Lyft", "TRANSPORTATION", { counterparties: [{ name: "Lyft", type: "merchant" }] }), null);

// ---- Links: weak evidence never confirms ------------------------------------------------------------------
const tapas = card("TAPAS BAR", 60, "2026-10-01", "FOOD_AND_DRINK_RESTAURANT");
const quietPeers = [tapas, venmo("Ma Ro", "", 20, "2026-10-02"), venmo("Ne So", "", 20, "2026-10-03")];
const qp = matchReimbursements(quietPeers, [], undefined, "", buildContext(quietPeers));
assert.ok(qp.length === 2 && qp.every((l) => l.reasons.includes("same share from others") && l.status === "suggested"),
  "2 equal shares with no memo are a suggestion");
const fedPeers = [tapas, venmo("Ma Ro", "dinner", 20, "2026-10-02"), venmo("Ne So", "dinner", 20, "2026-10-03")];
assert.ok(matchReimbursements(fedPeers, [], undefined, "", buildContext(fedPeers))
  .every((l) => l.status === "confirmed"), "equal shares with a memo that fits the purchase confirm");
const tix = venmo("Ot Pi", "concert tix", -180, "2026-10-05"), rentBack = venmo("Ot Pi", "rent", 180, "2026-10-10");
assert.ok(!matchReimbursements([tix, rentBack], []).some((l) => l.status === "confirmed"),
  "the same amount back for rent is no wash of concert tickets");
const pizzaOut = venmo("Qi Ra", "pizza", -20, "2026-10-12"), tixBack = venmo("Qi Ra", "tix", 20, "2026-10-09");
const show = card("TICKETMASTER", 40, "2026-10-08", "ENTERTAINMENT_MUSIC_AND_AUDIO");
const notWash = matchReimbursements([show, tixBack, pizzaOut], []);
assert.equal(notWash.find((l) => l.repayment_id === tixBack.id)?.expense_id, show.id,
  "money back for tickets goes to the tickets, not a pizza payment of the same size");
// A peer counts only when the purchase is that repayment's best match.
const din = card("NOPA", 100, "2026-11-01", "FOOD_AND_DRINK_RESTAURANT");
const gas = card("SHELL", 50, "2026-12-18", "TRANSPORTATION_GAS");
const al = venmo("Su Ta", "", 25, "2026-11-03"), bo = venmo("Uv Wo", "", 25, "2026-12-19");
const far = matchReimbursements([din, gas, al, bo], []);
assert.ok(!far.find((l) => l.repayment_id === al.id)?.reasons.includes("same share from others"),
  "an unrelated $25 weeks later is no peer");
// A payment sent to someone else shares a meal word with a repayment all the time; that is no tie.
const dinTo = venmo("Xi Yu", "dinner", -60, "2026-11-10"), dinFrom = venmo("Za Ab", "dinner", 30, "2026-11-12");
assert.ok(!matchReimbursements([dinTo, dinFrom], []).length, "a shared meal word does not tie 2 people");

const peerYes = Array.from({ length: 10 }, (_, i) => ({ ...share(i, "confirmed"),
  reasons: ["clean 1/3 share", "same share from others", "2d after"] }));
assert.ok(matchReimbursements(quietPeers, peerYes, undefined, "", buildContext(quietPeers))
  .every((l) => l.status === "suggested"), "a track record never confirms a link with no evidence of its own");

// ---- Bulk accepts count once ------------------------------------------------------------------------------
const bulkRows = Array.from({ length: 3 }, (_, i) => venmo("Bu Lk", "sushi", -10, `2026-11-2${i}`,
  { category_id: "FOOD_AND_DRINK", category_source: "user", category_confidence: BULK_CONFIDENCE,
    needs_review: false }));
assert.equal(calibrateCategories(bulkRows).size, 0, "bulk-sorted rows are no calibration evidence");
assert.equal(calibrateLinks(tenYes.map((l) => ({ ...l, reasons: [...l.reasons!, BULK] }))).size, 0,
  "bulk-confirmed links are no calibration evidence");
assert.equal(fileGuess({ category: "FOOD_AND_DRINK", confidence: 0.5, kind: "person", reason: "", evidence: [] },
  new Map([["person", { yes: 20, no: 0 }]])), false, "a usual-person guess never files");
// 1 owner decision plus 1 model pass is weight 3: still a suggestion.
const mixedLearn = learnP2P([sorted("stola", "2026-04-01"),
  venmo("Eve Ng", "stola", -12, "2026-04-03", { category_id: "FOOD_AND_DRINK", category_source: "llm" })]);
assert.equal(guessP2P(p2pOf(next)!, mixedLearn)?.confidence, 0.55);
const llmOnly = learnP2P([1, 2, 3, 4].map((i) => venmo("Eve Ng", "stola", -12, `2026-04-0${i}`,
  { category_id: "FOOD_AND_DRINK", category_source: "llm" })));
assert.equal(guessP2P(p2pOf(next)!, llmOnly)?.confidence, 0.55, "model passes alone never file");
const bulkLearn = learnP2P([1, 2].map((i) => sorted("stola", `2026-04-0${i}`)).map((t) => ({
  ...t, category_confidence: BULK_CONFIDENCE })));
assert.equal(guessP2P(p2pOf(next)!, bulkLearn)?.confidence, 0.55, "1 bulk click is not 2 decisions");
// A wash reads a sent payment's memo, not its unreviewed category guess.
const sentQuiet = venmo("Sa Mi", "", -40, "2026-12-01", { category_id: "FOOD_AND_DRINK" });
const backUber = venmo("Sa Mi", "uber", 40, "2026-12-02");
assert.ok(matchReimbursements([sentQuiet, backUber], []).some((l) => l.expense_id === sentQuiet.id),
  "money back with a memo still washes a payment that had none");
const pizzaTo = venmo("Xi Yu", "pizza night", -60, "2026-11-10"), pizzaFrom = venmo("Za Ab", "pizza", 30, "2026-11-12");
assert.ok(!matchReimbursements([pizzaTo, pizzaFrom], []).length, "a shared food word does not tie 2 people");

// ---- People and the review model ----------------------------------------------------------------------
const stats = personStats([venmo("Lu Ma", "", 10, "2026-09-01"), venmo("Lu Ma", "", 10, "2026-09-02"),
  venmo("Lu Ma", "", -5, "2026-09-03")]);
assert.equal([...stats.values()][0]!.lean, "pays you");

const rows = [lunch, third, sentBack, gotFirst, quiet, ski1, ski2,
  venmo("Mo Na", "speaker", -20, "2026-09-05", { category_id: "GENERAL_MERCHANDISE", category_source: "user",
    needs_review: false })];
const links = matchReimbursements(rows, []).map((l, i) => ({ ...l, id: `L${i}`, source: "auto" as const }));
const s = summarize(rows, links, []);
const model = buildReview(rows, links, s, (raw) => raw ?? "Unknown");
const pay = (id: string) => model.payments.find((p) => p.id === id);
assert.equal(pay(sentBack.id), undefined, "a payment a wash link offsets has nothing to sort");
assert.equal(model.payments.some((p) => p.memo === "speaker"), false, "the owner's own decisions are done");
assert.match(pay(quiet.id)!.chips[0]!, /^same outing:/);
assert.ok(pay(quiet.id)!.evidence.length >= 1, "the outing's other rows are the evidence");
assert.equal(pay(ski1.id)!.suggestion?.filed, true);
const suggestedLink = model.links.find((l) => l.repaymentId === third.id)!;
assert.ok(suggestedLink.chips.includes("exact 1/3 of $36.00"), suggestedLink.chips.join(" | "));
assert.ok(suggestedLink.chips.some((c) => /^memo "lunch" fits Food and drink$/i.test(c)),
  suggestedLink.chips.join(" | "));
assert.ok(model.links.some((l) => l.state === "auto" && l.repaymentId === gotFirst.id),
  "auto links are listed to check");

// ---- 1 learning load per sync run ---------------------------------------------------------------------
// The run loads its history before Item 1 (the card) files a $120 dinner. Item 2 (Venmo) must still see the
// dinner as food, or the 2 food paybacks lose their anchor.
const filed = card("NOPA", 120, "2026-06-01", "FOOD_AND_DRINK_RESTAURANT");
const stale = { ...filed, category_id: null, category_source: "none" };
const p1 = venmo("Ann Lee", "dinner!", 45, "2026-06-02"), p2 = venmo("Bo Park", "food", 35, "2026-06-03");
const dropped = card("REFUND CO", 5, "2026-06-01", "GENERAL_MERCHANDISE");
const loaded = [stale, p1, dropped];
assert.equal(buildEvents([...loaded, p2]).get(p1.id)?.anchor ?? null, null, "an unfiled purchase anchors nothing");
const refiled = refile(loaded, [filed, p2], new Set([dropped.id]));
assert.deepEqual(refiled.map((t) => t.id), [filed.id, p1.id, p2.id], "replaced in place, new appended, gone dropped");
assert.equal(refiled[0], filed);
assert.equal(buildEvents(refiled).get(p1.id)?.anchor, filed.id, "the next Item sees the purchase as filed");
assert.equal(loaded[0], stale, "the loaded history is not changed in place");

console.log("context: all checks passed");
