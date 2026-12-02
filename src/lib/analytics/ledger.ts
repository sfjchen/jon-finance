/**
 * Shared ledger loader for the analytics pages. Reads `v_ledger`, which already drops pending,
 * transfer, excluded and superseded rows, and returns `net` (the amount net of confirmed
 * reimbursement links) as the number every page sums. Not `server-only`: it takes a client, holds no secret,
 * and the local MCP server (`mcp/`) loads the same rows through it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { pageAll } from "@/lib/load";

export interface LedgerRow {
  id: string;
  posted_date: string;
  /** Raw signed amount: negative = money out. */
  amount: number;
  /** Signed amount net of confirmed reimbursements. Sum this, not `amount`. */
  net: number;
  merchant_norm: string;
  merchant_raw: string | null;
  raw_description: string;
  category_id: string | null;
  category_name: string | null;
  /** Primary category id (the row's own id when it is already a primary), null when uncategorized. */
  category_primary: string | null;
  category_primary_name: string | null;
  category_kind: Database["public"]["Enums"]["category_kind"] | null;
  category_bucket: Database["public"]["Enums"]["budget_bucket"] | null;
  category_color: string | null;
  account_id: string;
  account_name: string;
  account_kind: Database["public"]["Enums"]["account_kind"];
  institution_name: string;
  card_id: string | null;
}

/** Loads every ledger row posted on or after `since` (YYYY-MM-DD), oldest first, 1,000 per request. */
export async function loadLedger(db: SupabaseClient<Database>, since: string): Promise<LedgerRow[]> {
  const rows = await pageAll((from, to) => db
    .from("v_ledger")
    .select(`id, posted_date, amount, net_amount, merchant_norm, merchant_raw, raw_description, category_id,
        category_name, category_primary, category_primary_name, category_kind, category_bucket, category_color,
        account_id, account_name, account_kind, institution_name, card_id`)
    .gte("posted_date", since)
    .order("posted_date", { ascending: true })
    .order("id", { ascending: true })
    .range(from, to));
  return rows.map(({ net_amount, ...r }) => ({
    ...r, id: r.id!, posted_date: r.posted_date!, amount: Number(r.amount), net: Number(net_amount ?? r.amount),
    merchant_norm: r.merchant_norm ?? "", raw_description: r.raw_description ?? "",
    category_primary: r.category_primary ?? r.category_id, account_id: r.account_id!,
    account_name: r.account_name ?? "", account_kind: r.account_kind!, institution_name: r.institution_name ?? "",
  }));
}
