/**
 * Checks the transactions stage of a sync against a scripted Plaid client and a fake DB that records every write.
 * When Plaid reports TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION mid-loop, the loop restarts from the cursor it
 * started from, rows seen only by the abandoned pass are never written, the added, modified and removed sets and
 * counts come from the completed pass alone, and the cursor is saved once, after the rows. A 3rd mutation error is
 * passed on with its Plaid code and nothing written; any other Plaid error is passed on with no restart.
 */
import assert from "node:assert/strict";
import type { AccountBase, Transaction, TransactionsSyncRequest, TransactionsSyncResponse } from "plaid";
import { syncTransactions, type SyncClient } from "../src/lib/pipeline/sync-transactions";
import type { AdminClient } from "../src/lib/supabase/admin";
import type { Tables } from "../src/types/database";

type Page = Partial<Pick<TransactionsSyncResponse, "added" | "modified" | "removed" | "accounts">> &
  { next: string; more: boolean };
type Op = { table: string; op: string; rows?: unknown; ids?: string[]; patch?: Record<string, unknown> };

const MUTATION = "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION";

/** Builds a Plaid transaction with the fields the ledger row reads. */
function txn(id: string, account = "pa-1", date = "2026-11-20"): Transaction {
  return {
    transaction_id: id, account_id: account, amount: 12.5, date, name: `Shop ${id}`, merchant_name: null,
    pending: false, iso_currency_code: "USD",
  } as unknown as Transaction;
}

/** Builds an error shaped like the one axios throws for a Plaid error response. */
function plaidError(code: string): Error {
  return Object.assign(new Error(`Request failed: ${code}`),
    { response: { status: 400, data: { error_code: code, error_message: `${code} message` } } });
}

/**
 * Returns a client that serves `script` in order, 1 entry per call (a page, or an error code to throw), and the
 * cursor each call asked for.
 */
function scripted(script: (Page | string)[]) {
  const cursors: (string | undefined)[] = [];
  const client: SyncClient = {
    async transactionsSync(req: TransactionsSyncRequest) {
      cursors.push(req.cursor);
      const s = script.shift();
      if (s === undefined) throw new Error("unexpected extra transactionsSync call");
      if (typeof s === "string") throw plaidError(s);
      return { data: { added: [], modified: [], removed: [], accounts: [], ...s, next_cursor: s.next,
        has_more: s.more, request_id: "r", transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
      } as TransactionsSyncResponse };
    },
  };
  return { client, cursors };
}

/** Returns a fake DB that records upserts, deletes and updates in call order and answers each with no error. */
function fakeDb() {
  const ops: Op[] = [];
  const done = Promise.resolve({ error: null });
  const db = {
    from: (table: string) => ({
      upsert: (rows: unknown) => (ops.push({ table, op: "upsert", rows }), done),
      delete: () => ({
        in: (_c: string, ids: string[]) => ({ eq: () => (ops.push({ table, op: "delete", ids }), done) }),
      }),
      update: (patch: Record<string, unknown>) => ({ eq: () => (ops.push({ table, op: "update", patch }), done) }),
    }),
  };
  return { db: db as unknown as AdminClient, ops };
}

const item = { id: "item-uuid", access_token: "access-sandbox-x", institution_name: "Chase",
  transactions_cursor: "c0" } as Tables<"plaid_items">;

/** Runs every case. */
async function main() {
  // 1 restart: the abandoned pass saw t1 and a removal of t9; the completed pass names t2..t5 and a new account.
  {
    const { client, cursors } = scripted([
      { added: [txn("t1")], removed: [{ transaction_id: "t9", account_id: "pa-1" }], next: "c1", more: true },
      MUTATION,
      { added: [txn("t2", "pa-1", "2026-11-03")], modified: [txn("t3")], next: "c1b", more: true },
      { added: [txn("t5", "pa-2"), txn("t4")], removed: [{ transaction_id: "t4", account_id: "pa-1" }],
        accounts: [{ account_id: "pa-2" } as AccountBase], next: "c2", more: false },
    ]);
    const { db, ops } = fakeDb();
    const added: string[][] = [];
    const map = new Map([["pa-1", "acct-1"]]);
    const res = await syncTransactions(db, item, map, client, async (a) => {
      added.push(a.map((x) => x.account_id));
      return new Map([["pa-2", "acct-2"]]);
    });
    assert.deepEqual(cursors, ["c0", "c1", "c0", "c1b"], "the restart begins again at the starting cursor");
    assert.deepEqual(added, [["pa-2"]], "a new account is upserted once");
    const upserts = ops.filter((o) => o.op === "upsert").flatMap((o) => o.rows as { source_id: string;
      account_id: string; amount: number }[]);
    assert.deepEqual(upserts.map((r) => r.source_id).sort(), ["t2", "t3", "t5"], "no row from the abandoned pass");
    assert.equal(upserts.find((r) => r.source_id === "t5")?.account_id, "acct-2");
    assert.equal(upserts[0]?.amount, -12.5, "Plaid's outflow sign is inverted");
    assert.deepEqual(ops.filter((o) => o.op === "delete").flatMap((o) => o.ids), ["t4"],
      "the abandoned pass's removal of t9 is not applied");
    const saves = ops.filter((o) => o.table === "plaid_items");
    assert.deepEqual(saves.map((o) => o.patch), [{ transactions_cursor: "c2" }], "the final cursor is saved once");
    assert.equal(ops.at(-1)?.table, "plaid_items", "the cursor is saved after the rows");
    assert.deepEqual(res, { added: 3, modified: 1, removed: 1, earliest: "2026-11-03" },
      "counts come from the completed pass");
  }

  // A first sync (no stored cursor) restarts from no cursor.
  {
    const { client, cursors } = scripted([{ next: "c1", more: true }, MUTATION, { added: [txn("t1")], next: "c2",
      more: false }]);
    const { db, ops } = fakeDb();
    await syncTransactions(db, { ...item, transactions_cursor: null }, new Map([["pa-1", "a"]]), client,
      async () => new Map());
    assert.deepEqual(cursors, [undefined, "c1", undefined]);
    assert.deepEqual(ops.filter((o) => o.table === "plaid_items").map((o) => o.patch), [{ transactions_cursor: "c2" }]);
  }

  // 2 restarts are allowed; the 3rd mutation error is passed on and nothing is written.
  {
    const page: Page = { added: [txn("t1")], next: "c1", more: true };
    const { client, cursors } = scripted([page, MUTATION, page, MUTATION, page, MUTATION, page]);
    const { db, ops } = fakeDb();
    await assert.rejects(syncTransactions(db, item, new Map([["pa-1", "a"]]), client, async () => new Map()),
      (e: { response?: { data?: { error_code?: string } } }) => e.response?.data?.error_code === MUTATION,
      "gives up with Plaid's mutation code, which syncItem records as the run's error");
    assert.equal(cursors.length, 6, "3 attempts of 2 calls each");
    assert.deepEqual(cursors, ["c0", "c1", "c0", "c1", "c0", "c1"]);
    assert.deepEqual(ops, [], "no rows and no cursor are written");
  }

  // Any other Plaid error is passed on at once, with no restart.
  {
    const { client, cursors } = scripted([{ next: "c1", more: true }, "ITEM_LOGIN_REQUIRED"]);
    const { db, ops } = fakeDb();
    await assert.rejects(syncTransactions(db, item, new Map(), client, async () => new Map()),
      (e: { response?: { data?: { error_code?: string } } }) => e.response?.data?.error_code === "ITEM_LOGIN_REQUIRED");
    assert.equal(cursors.length, 2);
    assert.deepEqual(ops, []);
  }
  console.log("sync-restart: all checks passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
