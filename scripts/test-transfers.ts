/**
 * Internal-transfer tests on synthetic rows: a real transfer pairs, coincidences do not, and a row the owner already
 * sorted is never paired again, even with an unrelated deposit of the same amount. On a fake client, the sync never
 * writes half a pair when the owner edits a leg mid-run, and the owner's unmark clears both legs for good.
 * Usage: npx tsx scripts/test-transfers.ts
 */
import assert from "node:assert/strict";
import { pairTransfers, type TransferTxn } from "../src/lib/analytics/transfers";
import { clearTransfer, detectTransfers } from "../src/lib/pipeline/transfers";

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

// 2 payments between people never pair; a wallet cash-out pairs with its bank deposit.
const toFriend = row("venmo", "2026-11-12", -20, "VENMO PAYMENT", { p2p: true });
const fromOther = row("chk", "2026-11-12", 20, "ZELLE FROM JOHN ROE", { p2p: true });
assert.deepEqual(pairTransfers([toFriend, fromOther]), [], "a payment to 1 friend and from another are not a move");
const cashOut = row("venmo", "2026-11-13", -60, "TRANSFER TO BANK");
const landed = row("chk", "2026-11-14", 60, "VENMO CASHOUT");
assert.deepEqual(pairTransfers([cashOut, landed]), [[cashOut.id, landed.id]]);

type Db = Parameters<typeof detectTransfers>[0];
type Row = Record<string, unknown>;

/**
 * Fakes the Supabase client over `rows`: filters narrow the rows, `update` patches them when awaited, and the
 * answer is the matching rows as PostgREST returns them. `race` runs once, right before the first write.
 */
function fakeDb(rows: Row[], race?: () => void): Db {
  return {
    from: () => {
      const preds: Array<(r: Row) => boolean> = [];
      let patch: Row | null = null, single = false;
      const q: Record<string, unknown> = {
        select: () => q, order: () => q, range: () => q,
        update: (p: Row) => { patch = p; return q; },
        maybeSingle: () => { single = true; return q; },
        eq: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return q; },
        neq: (k: string, v: unknown) => { preds.push((r) => r[k] !== v); return q; },
        is: (k: string, v: unknown) => { preds.push((r) => r[k] === v); return q; },
        in: (k: string, vs: unknown[]) => { preds.push((r) => vs.includes(r[k])); return q; },
        gte: (k: string, v: string) => { preds.push((r) => String(r[k]) >= v); return q; },
        then: (done: (v: unknown) => void) => {
          if (patch && race) { race(); race = undefined; }
          const hit = rows.filter((r) => preds.every((p) => p(r)));
          for (const r of hit) Object.assign(r, patch ?? {});
          done({ error: null, data: single ? hit[0] ?? null : hit.map((r) => ({ ...r })) });
        },
      };
      return q;
    },
  } as unknown as Db;
}

/** Builds a stored row: `row`'s fields plus the columns the sync filters on and writes. */
function stored(t: TransferTxn): Row {
  return { ...t, superseded_by: null, pending: false, is_transfer: false, needs_review: true };
}

/** Runs the checks on the fake client in order. */
async function main(): Promise<void> {
  // The sync pairs both legs under 1 group.
  const pair = [out, into].map(stored);
  assert.deepEqual(await detectTransfers(fakeDb(pair), "2026-11-01"), { paired: 1 });
  assert.ok(pair.every((r) => r.is_transfer && r.category_source === "transfer"));
  assert.equal(pair[0]!.transfer_group_id, pair[1]!.transfer_group_id);

  // The owner files leg 2 while the sync runs: leg 1 is put back as it was, not left a transfer on its own.
  const raced = [out, into].map(stored);
  const res = await detectTransfers(fakeDb(raced, () => { raced[1]!.category_source = "user"; }), "2026-11-01");
  assert.deepEqual(res, { paired: 0 });
  assert.deepEqual(raced.map((r) => [r.is_transfer, r.transfer_group_id, r.category_source, r.needs_review]),
    [[false, null, "none", true], [false, null, "user", true]], "no half-written pair");

  // The stage flags Zelle lines as payments between people, so 2 of them stay apart.
  const zelles = [row("chk", "2026-11-20", -35, "ZELLE TO JANE DOE ON 11/20 REF # A1"),
    row("sav", "2026-11-20", 35, "ZELLE FROM JOHN ROE ON 11/20 REF # B2")].map(stored);
  assert.deepEqual(await detectTransfers(fakeDb(zelles), "2026-11-01"), { paired: 0 });

  // The owner unmarks 1 leg: both clear, become the owner's, and the next sync leaves them apart.
  assert.deepEqual(new Set(await clearTransfer(fakeDb(pair), String(pair[0]!.id))), new Set([out.id, into.id]));
  assert.ok(pair.every((r) => !r.is_transfer && r.transfer_group_id === null && r.category_source === "user" &&
    r.needs_review));
  assert.deepEqual(await detectTransfers(fakeDb(pair), "2026-11-01"), { paired: 0 });

  // A row marked by hand (no group) clears alone, and a missing row clears nothing.
  const lone = [stored(far), stored(near)];
  Object.assign(lone[0]!, { is_transfer: true, category_source: "transfer" });
  assert.deepEqual(await clearTransfer(fakeDb(lone), far.id), [far.id]);
  assert.equal(lone[1]!.category_source, "none");
  assert.deepEqual(await clearTransfer(fakeDb(lone), "missing"), []);

  console.log("transfers: all checks passed");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
