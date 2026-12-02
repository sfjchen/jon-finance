/**
 * Pipeline stage that proposes reimbursement links. Runs after transfer detection and categorization on
 * every sync and import, and from the "Scan" button on the Reimbursements page. Works with the
 * service-role client (pipeline) and the owner's session client (page), since RLS lets the owner write
 * the reimbursement tables.
 */
import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { loadLinks, loadMatchTxns } from "@/lib/load";
import { MATCH_DEFAULTS, matchReimbursements, p2pOf } from "@/lib/reimbursements/match";

type Db = SupabaseClient<Database>;

// The loaders live in a plain module so the MCP server can use them; the Reimbursements page still imports them here.
export { loadLinks, loadMatchTxns };

/**
 * Matches P2P repayments posted since `sinceDate` (less the 5 days a repayment may lead its purchase),
 * loading one full match window before that for the purchases, so every repayment in range sees all of
 * its candidates. Pending auto suggestions for the repayments in range are replaced;
 * confirmed and rejected links are left alone. A failure is logged and returned, never thrown, so a
 * matching problem cannot fail a bank sync or an import.
 */
export async function detectReimbursements(
  db: Db, sinceDate: string,
): Promise<{ suggested: number; confirmed: number; error?: string }> {
  try {
    const daysBefore = (n: number) => new Date(Date.parse(sinceDate + "T00:00:00Z") - n * 86_400_000)
      .toISOString().slice(0, 10);
    // Repayments are rematched from `beforeDays` earlier, since their purchase may have posted after them.
    const cut = daysBefore(MATCH_DEFAULTS.beforeDays);
    const from = daysBefore(MATCH_DEFAULTS.beforeDays + MATCH_DEFAULTS.afterDays);
    const [txns, links] = await Promise.all([loadMatchTxns(db, from), loadLinks(db)]);
    const proposed = matchReimbursements(txns, links, MATCH_DEFAULTS, cut);

    const inflows = txns.filter((t) => t.amount > 0 && t.posted_date >= cut && p2pOf(t)).map((t) => t.id);
    for (let i = 0; i < inflows.length; i += 100) {
      const { error } = await db.from("reimbursement_links").delete()
        .eq("status", "suggested").eq("source", "auto").in("repayment_id", inflows.slice(i, i + 100));
      if (error) throw new Error(error.message);
    }
    if (proposed.length) {
      const { error } = await db.from("reimbursement_links")
        .upsert(
          proposed.map((p) => ({ ...p, source: "auto" })),
          { onConflict: "expense_id,repayment_id", ignoreDuplicates: true },
        );
      if (error) throw new Error(error.message);
    }
    const confirmed = proposed.filter((p) => p.status === "confirmed").length;
    return { suggested: proposed.length - confirmed, confirmed };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    console.error("[reimbursements] matching failed", error);
    return { suggested: 0, confirmed: 0, error };
  }
}
