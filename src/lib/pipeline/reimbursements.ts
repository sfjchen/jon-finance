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
import { MATCH_DEFAULTS, matchReimbursements } from "@/lib/reimbursements/match";

type Db = SupabaseClient<Database>;

// The loaders live in a plain module so the MCP server can use them; the Reimbursements page still imports them here.
export { loadLinks, loadMatchTxns };

/**
 * Matches P2P repayments posted since `sinceDate` (less the 5 days a repayment may lead its purchase),
 * loading one full match window before that for the purchases, so every repayment in range sees all of
 * its candidates. The engine's own links for the repayments in range (suggested and auto-confirmed) are
 * replaced (see the write below), so a better engine also corrects its earlier auto-links; the owner's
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
    // Every inflow in the window, payment to a person or not: a row that stopped counting as one (a parser fix)
    // loses the engine's links to it here.
    const inflows = new Set(txns.filter((t) => t.amount > 0 && t.posted_date >= cut).map((t) => t.id));
    const mine = (l: (typeof links)[number]) => l.source === "auto" && l.status !== "rejected" &&
        inflows.has(l.repayment_id);
    const proposed = matchReimbursements(txns, links.filter((l) => !mine(l)), MATCH_DEFAULTS, cut);

    // The engine's old links are replaced without a gap: new pairs are inserted (never touching a link the owner
    // decided), pairs the engine already made are refreshed in place while still the engine's (a click on the
    // page meanwhile wins), and only then are the links the matcher no longer makes deleted. A failure part way
    // leaves extra suggestions, never fewer.
    const pair = (l: { expense_id: string; repayment_id: string }) => `${l.expense_id}|${l.repayment_id}`;
    const old = new Map(links.filter(mine).map((l) => [pair(l), l.id]));
    const rows = proposed.map((p) => ({ ...p, source: "auto" }));
    const fresh = rows.filter((r) => !old.has(pair(r)));
    if (fresh.length) {
      const { error } = await db.from("reimbursement_links")
        .upsert(fresh, { onConflict: "expense_id,repayment_id", ignoreDuplicates: true });
      if (error) throw new Error(error.message);
    }
    for (const r of rows) {
      const id = old.get(pair(r));
      if (!id) continue;
      const { error } = await db.from("reimbursement_links").update(r).eq("id", id).eq("source", "auto");
      if (error) throw new Error(error.message);
    }
    const keep = new Set(rows.map(pair));
    const stale = [...old].filter(([k]) => !keep.has(k)).map(([, id]) => id);
    for (let i = 0; i < stale.length; i += 100) {
      const { error } = await db.from("reimbursement_links").delete().in("id", stale.slice(i, i + 100))
        .eq("source", "auto");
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
