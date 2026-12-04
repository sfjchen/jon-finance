/**
 * Transfer writes: the sync's pairing stage (`detectTransfers`) and the owner's unmark (`clearTransfer`), which the
 * transactions page and the MCP `mark_transfer` tool share. It takes the client as an argument and imports no
 * secrets, so `scripts/test-transfers.ts` runs it on a fake client.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import type { AdminClient } from "@/lib/supabase/admin";
import { pairTransfers } from "@/lib/analytics/transfers";
import { pageAll } from "@/lib/load";
import { p2pOf } from "@/lib/reimbursements/p2p";

/**
 * The state of a row whose transfer mark the owner removed. `category_source = 'user'` is what pairing skips, so the
 * next sync never pairs it again; the category stays and the row waits in the review queue for the owner to file it.
 */
export const CLEARED = {
  is_transfer: false, transfer_group_id: null, category_source: "user", needs_review: true,
} as const;

/**
 * Pairs internal transfers among posted rows since `sinceDate` (rules in `pairTransfers`). Both legs get
 * is_transfer = true and a shared transfer_group_id in 1 update that skips a row the owner sorted or another run
 * grouped while this ran. When that leaves only 1 leg marked, it is put back as it was, so a pair is never half
 * written. Returns the number of pairs written.
 */
export async function detectTransfers(db: AdminClient, sinceDate: string): Promise<{ paired: number }> {
  // A first link or a backfill brings years of rows, past the 1,000 a request returns, so every page is read.
  const [rows, { data: accts, error }] = await Promise.all([
    pageAll((from, to) => db.from("transactions")
      .select(`id, account_id, posted_date, amount, raw_description, merchant_raw, merchant_norm, plaid_pfc_primary,
          category_source, transfer_group_id, is_transfer, needs_review, raw`)
      .gte("posted_date", sinceDate)
      .is("superseded_by", null)
      .eq("pending", false)
      .order("posted_date", { ascending: true }).order("id", { ascending: true }).range(from, to)),
    db.from("accounts").select("id, kind, institution_name"),
  ]);
  if (error) throw error;
  const acct = new Map((accts ?? []).map((a) => [a.id, a]));
  const txns = rows.map((t) => ({ ...t, p2p: !!p2pOf({ ...t,
    institution: acct.get(t.account_id)?.institution_name ?? "", account_kind: acct.get(t.account_id)?.kind ?? "other",
  }) }));

  const byId = new Map(txns.map((t) => [t.id, t]));
  let paired = 0;
  for (const [x, y] of pairTransfers(txns)) {
    const groupId = crypto.randomUUID();
    const { data: legs, error: uErr } = await db
      .from("transactions")
      .update({ is_transfer: true, transfer_group_id: groupId, category_source: "transfer", needs_review: false })
      .in("id", [x, y])
      .neq("category_source", "user")
      .is("transfer_group_id", null)
      .select("id");
    if (uErr) throw uErr;
    if (legs.length === 2) { paired++; continue; }
    // The other leg changed mid-run. The guards leave the lone leg alone if the owner edited it since.
    for (const { id } of legs) {
      const t = byId.get(id)!;
      const { error: rErr } = await db
        .from("transactions")
        .update({ is_transfer: t.is_transfer, transfer_group_id: null, category_source: t.category_source,
          needs_review: t.needs_review })
        .eq("id", id)
        .eq("transfer_group_id", groupId)
        .eq("category_source", "transfer");
      if (rErr) throw rErr;
    }
  }
  return { paired };
}

/**
 * Clears the transfer mark from row `id` and from the other leg of its pair (every row sharing its
 * transfer_group_id), setting both to `CLEARED`. Returns the ids it cleared (none when the row does not exist).
 */
export async function clearTransfer(db: SupabaseClient<Database>, id: string): Promise<string[]> {
  const { data: t, error } = await db.from("transactions").select("transfer_group_id").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!t) return [];
  const q = db.from("transactions").update({ ...CLEARED });
  const { data, error: uErr } = await (t.transfer_group_id ? q.eq("transfer_group_id", t.transfer_group_id) :
    q.eq("id", id)).select("id");
  if (uErr) throw uErr;
  return data.map((r) => r.id);
}
