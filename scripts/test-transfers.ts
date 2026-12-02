/**
 * Internal-transfer pairing tests on synthetic rows: a real transfer pairs, coincidences do not, and a row the
 * owner already sorted is never paired again, even with an unrelated deposit of the same amount.
 * Usage: npx tsx scripts/test-transfers.ts
 */
import assert from "node:assert/strict";
import { pairTransfers, type TransferTxn } from "../src/lib/analytics/transfers";

let seq = 0;

/** Builds a posted row on `account` with the fields pairing reads. */
function row(
  account: string, date: string, amount: number, desc: string, more: Partial<TransferTxn> = {},
): TransferTxn {
  return {
    id: `t${++seq}`, account_id: account, posted_date: date, amount, raw_description: desc,
    merchant_norm: desc.toUpperCase(), plaid_pfc_primary: null, category_source: "none", transfer_group_id: null,
    ...more,
  };
}

// A checking-to-savings move pairs.
const out = row("chk", "2026-11-02", -500, "ONLINE TRANSFER TO SAVINGS");
const into = row("sav", "2026-11-03", 500, "ONLINE TRANSFER FROM CHECKING");
assert.deepEqual(pairTransfers([out, into]), [[out.id, into.id]]);

// Coincidences stay apart: same account, same sign, outside the window, or no transfer wording.
assert.deepEqual(pairTransfers([row("chk", "2026-11-02", -20, "ACH DEBIT"), row("chk", "2026-11-02", 20, "ACH")]), []);
assert.deepEqual(pairTransfers([row("chk", "2026-11-02", -20, "ACH"), row("sav", "2026-11-02", -20, "ACH")]), []);
assert.deepEqual(pairTransfers([row("chk", "2026-11-01", -20, "ACH"), row("sav", "2026-11-09", 20, "ACH")]), []);
assert.deepEqual(pairTransfers([row("chk", "2026-11-02", -20, "LUNCH"), row("card", "2026-11-02", 20, "LUNCH")]), []);

// The failing input: the owner filed a $1,200 Zelle payment to the landlord as rent. 2 days later an unrelated
// $1,200 mobile deposit lands in savings. Before the fix they paired, the rent payment became a transfer and
// dropped out of spending.
const rent = row("chk", "2026-11-01", -1200, "ZELLE PAYMENT TO LANDLORD", {
  plaid_pfc_primary: "TRANSFER_OUT", category_source: "user",
});
const deposit = row("sav", "2026-11-03", 1200, "MOBILE DEPOSIT");
assert.deepEqual(pairTransfers([rent, deposit]), [], "a row the owner sorted is never paired");

// A transfer the owner cleared (toggleTransfer saves is_transfer false with category_source 'user') stays cleared.
const cleared = row("chk", "2026-11-10", -75, "VENMO CASHOUT", { category_source: "user" });
assert.deepEqual(pairTransfers([cleared, row("venmo", "2026-11-10", 75, "TRANSFER TO BANK")]), []);

// The deposit still pairs with a real other leg, and a grouped row is left alone.
const realOut = row("brk", "2026-11-04", -1200, "ACH WITHDRAWAL");
assert.deepEqual(pairTransfers([rent, deposit, realOut]), [[deposit.id, realOut.id]]);
const grouped = row("chk", "2026-11-03", -1200, "TRANSFER", { transfer_group_id: "g1" });
assert.deepEqual(pairTransfers([grouped, deposit]), []);

// The closest date wins when 2 legs fit.
const far = row("sav", "2026-11-06", 500, "TRANSFER"), near = row("sav", "2026-11-02", 500, "TRANSFER");
assert.deepEqual(pairTransfers([out, far, near]), [[out.id, near.id]]);

console.log("transfers: all checks passed");
