/**
 * Core of the Fix (update mode) flow once Plaid Link succeeds: the bank has just accepted the owner's sign-in or
 * consent, so the Item's error and any webhook warning are cleared and that 1 Item is synced. The module is plain
 * (not `server-only`) and takes the Plaid client and the sync as arguments, so `scripts/test-reconnect.ts` drives
 * it with fakes; `/api/plaid/repair` passes the real ones.
 */
import type { ItemGetRequest, ItemGetResponse } from "plaid";
import type { AdminClient } from "@/lib/supabase/admin";
import type { SyncResult } from "@/lib/pipeline/sync";
import { openToken } from "@/lib/crypto";
import type { Tables } from "@/types/database";

type Item = Tables<"plaid_items">;

/** The 1 Plaid call the repair makes; `PlaidApi` satisfies it. */
export interface RepairClient {
  itemGet(req: ItemGetRequest): Promise<{ data: ItemGetResponse }>;
}

/**
 * Sets the Item back to active with error_code and error_message cleared (warnings such as PENDING_EXPIRATION live
 * in those columns, D18), rereads its consent date from /item/get, then syncs it from the updated row so the sync
 * starts with no sticky warning left. Throws when Plaid or the update fails, before any sync.
 */
export async function repairItem(
  db: AdminClient, stored: Item, plaid: RepairClient, sync: (db: AdminClient, item: Item) => Promise<SyncResult>,
): Promise<SyncResult> {
  const { data } = await plaid.itemGet({ access_token: openToken(stored.access_token) });
  const { data: item, error } = await db.from("plaid_items")
      .update({ status: "active", error_code: null, error_message: null,
        consent_expires_at: data.item.consent_expiration_time ?? null })
      .eq("id", stored.id).select("*").single();
  if (error || !item) throw error ?? new Error("item update failed");
  return sync(db, item);
}
