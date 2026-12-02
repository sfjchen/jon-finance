import "server-only";

import type { AdminClient } from "@/lib/supabase/admin";
import { pairTransfers } from "@/lib/analytics/transfers";

/**
 * Pairs internal transfers among posted rows since `sinceDate` (rules in `pairTransfers`). Both legs get
 * is_transfer = true and a shared transfer_group_id. The update skips a row the owner sorted while this ran.
 */
export async function detectTransfers(db: AdminClient, sinceDate: string): Promise<{ paired: number }> {
  const { data: txns, error } = await db
    .from("transactions")
    .select(`id, account_id, posted_date, amount, raw_description, merchant_norm, plaid_pfc_primary,
        category_source, transfer_group_id`)
    .gte("posted_date", sinceDate)
    .is("superseded_by", null)
    .eq("pending", false)
    .order("posted_date", { ascending: true });
  if (error) throw error;
  if (!txns) return { paired: 0 };

  const pairs = pairTransfers(txns);
  for (const [x, y] of pairs) {
    const groupId = crypto.randomUUID();
    await db
      .from("transactions")
      .update({ is_transfer: true, transfer_group_id: groupId, category_source: "transfer", needs_review: false })
      .in("id", [x, y])
      .neq("category_source", "user");
  }
  return { paired: pairs.length };
}
