/**
 * Transactions stage of a Plaid sync: pages through /transactions/sync from the Item's stored cursor and applies
 * the completed update to the ledger. The module is plain (not `server-only`) and takes the Plaid client and the
 * account upsert as arguments, so `scripts/test-sync-restart.ts` drives it with a scripted client and a fake DB.
 */
import type {
  AccountBase, Transaction as PlaidTransaction, TransactionsSyncRequest, TransactionsSyncResponse,
} from "plaid";
import type { AdminClient } from "@/lib/supabase/admin";
import { normalizeMerchant } from "@/lib/pipeline/normalize";
import { walletLine } from "@/lib/reimbursements/match";
import { carryPending } from "@/lib/pipeline/carry";
import type { Tables, TablesInsert, Json } from "@/types/database";

type Item = Tables<"plaid_items">;

/** The 1 Plaid call this stage makes; `PlaidApi` satisfies it. */
export interface SyncClient {
  transactionsSync(req: TransactionsSyncRequest): Promise<{ data: TransactionsSyncResponse }>;
}

/** Upserts accounts that appear mid-stream and returns their plaid_account_id → uuid. */
export type AddAccounts = (accounts: AccountBase[]) => Promise<Map<string, string>>;

/** Restarts allowed after TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION before the error is passed on. */
const MAX_ATTEMPTS = 3;

/**
 * Builds a ledger row from a Plaid transaction. On a wallet Item (Venmo, PayPal, Cash App) a payment
 * between people keeps its original line, `Jane Doe "memo"`, and takes the person as its merchant:
 * Plaid's cleaned name is often just "Venmo", and its merchant is a guess from the memo.
 */
function toTxnRow(t: PlaidTransaction, accountId: string, wallet: boolean): TablesInsert<"transactions"> {
  const line = wallet ? walletLine(t.original_description ?? "") : null;
  const merchantNorm = line ? normalizeMerchant(line.person) : normalizeMerchant(t.name, t.merchant_name);
  return {
    account_id: accountId,
    source: "plaid",
    source_id: t.transaction_id,
    posted_date: t.date,
    authorized_date: t.authorized_date ?? null,
    amount: -Number(t.amount), // Plaid: positive = outflow. Ours: negative = outflow.
    currency: t.iso_currency_code ?? "USD",
    raw_description: line ? t.original_description!.trim() : t.name,
    merchant_raw: line ? line.person : t.merchant_name ?? null,
    merchant_norm: merchantNorm,
    plaid_pfc_primary: t.personal_finance_category?.primary ?? null,
    plaid_pfc_detailed: t.personal_finance_category?.detailed ?? null,
    plaid_pfc_confidence: t.personal_finance_category?.confidence_level ?? null,
    payment_channel: t.payment_channel ?? null,
    pending: t.pending,
    pending_source_id: t.pending_transaction_id ?? null,
    logo_url: t.logo_url ?? null,
    website: t.website ?? null,
    location: t.location ? (t.location as unknown as Json) : null,
    raw: t as unknown as Json,
  };
}

/**
 * Pulls every change since the stored cursor and applies it once the update is complete. Following Plaid's rule,
 * the loop keeps the cursor it started from: when Plaid reports TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, the
 * whole loop restarts from that cursor (at most 3 times). Pages are only collected in memory while paging, since a
 * row written from an abandoned pass (a pending charge that posts meanwhile) may never be named as removed by the
 * restarted pass. When `has_more` is false the rows are upserted on `(account_id, source_id)`, the owner's decisions
 * on a pending row move to the posted row that replaced it, the removals are deleted and only then the cursor saved.
 * A run cut off by the 300-second limit before that saves nothing and the next run pulls the same changes again;
 * 2 years of history is a few thousand rows, small enough to hold.
 */
export async function syncTransactions(
  db: AdminClient, item: Item, accountMap: Map<string, string>, plaid: SyncClient, addAccounts: AddAccounts,
) {
  const wallet = /venmo|paypal|cash ?app/i.test(item.institution_name ?? "");
  const startCursor = item.transactions_cursor ?? undefined;

  for (let attempt = 1; ; attempt++) {
    let cursor = startCursor;
    const changed = new Map<string, PlaidTransaction>(), gone = new Set<string>();
    let added = 0, modified = 0, hasMore = true;
    try {
      while (hasMore) {
        const { data } = await plaid.transactionsSync({
          access_token: item.access_token,
          cursor,
          count: 500,
          options: { include_personal_finance_category: true, include_original_description: true },
        });

        // Accounts may appear mid-stream (new accounts on the item).
        for (const a of data.accounts) if (!accountMap.has(a.account_id)) {
          const m = await addAccounts([a]);
          for (const [k, v] of m) accountMap.set(k, v);
        }
        for (const t of [...data.added, ...data.modified]) {
          changed.set(t.transaction_id, t);
          gone.delete(t.transaction_id);
        }
        for (const r of data.removed) {
          changed.delete(r.transaction_id);
          gone.add(r.transaction_id);
        }
        added += data.added.length;
        modified += data.modified.length;
        cursor = data.next_cursor;
        hasMore = data.has_more;
      }
    } catch (e: unknown) {
      const code = (e as { response?: { data?: { error_code?: string } } }).response?.data?.error_code;
      if (code !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" || attempt >= MAX_ATTEMPTS) throw e;
      continue;
    }

    const rows = [...changed.values()].filter((t) => accountMap.has(t.account_id));
    const upserts = rows.map((t) => toTxnRow(t, accountMap.get(t.account_id)!, wallet));
    for (let i = 0; i < upserts.length; i += 200) {
      const { error } = await db.from("transactions").upsert(upserts.slice(i, i + 200),
        { onConflict: "account_id,source_id" });
      if (error) throw error;
    }
    // A pending charge that posted comes back as a removal plus a posted row naming it: the owner's decisions on
    // the pending row move to the posted row before the pending row is deleted.
    const posted = new Map(rows.filter((t) => t.pending_transaction_id && gone.has(t.pending_transaction_id))
      .map((t) => [t.pending_transaction_id!, t.transaction_id]));
    for (const e of await carryPending(db, posted)) console.error("[sync] decision on a pending row did not move", e);
    // Chunks of 100 ids keep the delete's URL short.
    const ids = [...gone];
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await db.from("transactions").delete().in("source_id", ids.slice(i, i + 100))
          .eq("source", "plaid");
      if (error) throw error;
    }
    const { error } = await db.from("plaid_items").update({ transactions_cursor: cursor ?? null }).eq("id", item.id);
    if (error) throw error;
    const earliest = rows.reduce<string | null>((m, t) => (!m || t.date < m ? t.date : m), null);
    return { added, modified, removed: ids.length, earliest };
  }
}
