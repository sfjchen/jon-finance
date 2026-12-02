/**
 * Merchant key and categorization guard tests: places that share a word (every Stanford office, a cash deposit
 * at a Stanford ATM) keep distinct merchant keys, and a merchant's cached purchase category never files money
 * that Plaid calls income or a transfer in, while a real refund still nets against the purchase category.
 * Usage: npx tsx scripts/test-normalize.ts
 */
import assert from "node:assert/strict";
import { normalizeMerchant } from "../src/lib/pipeline/normalize";
import { cacheMissesInflow } from "../src/lib/categories";

const keys = [
  normalizeMerchant("STANFORD AIMS"),
  normalizeMerchant("Stanford Late Lagunit"),
  normalizeMerchant("STANFORD UNIVERS SU DIRECT 1234567 000 I*SF12*34"),
  normalizeMerchant("ATM CASH DEPOSIT ON 06/05 123 Lagunita Dr 2nd Fl Stanford CA 94305 ATM ID 1"),
];
assert.equal(new Set(keys).size, keys.length, "each Stanford place keeps its own merchant key");
assert.ok(keys.every((k) => k !== "STANFORD"));
assert.equal(normalizeMerchant("AMZN Mktp US*2K4"), "AMAZON");
assert.equal(normalizeMerchant("SQ *BLUE BOTTLE 1234"), "BLUE BOTTLE");

assert.equal(cacheMissesInflow(1500, "ENTERTAINMENT_OTHER_ENTERTAINMENT", "INCOME"), true);
assert.equal(cacheMissesInflow(800, "ENTERTAINMENT_OTHER_ENTERTAINMENT", "TRANSFER_IN"), true);
assert.equal(cacheMissesInflow(45, "ENTERTAINMENT_OTHER_ENTERTAINMENT", "ENTERTAINMENT"), false, "refund");
assert.equal(cacheMissesInflow(-20, "ENTERTAINMENT_OTHER_ENTERTAINMENT", "INCOME"), false, "purchase");
assert.equal(cacheMissesInflow(900, "INCOME_WAGES", "INCOME"), false, "income cache fits");
assert.equal(cacheMissesInflow(900, null, "INCOME"), false);
console.log("normalize ok");
