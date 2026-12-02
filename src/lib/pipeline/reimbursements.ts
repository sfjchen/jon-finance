/**
 * Pipeline stage that proposes reimbursement links. Runs after transfer detection and categorization on
 * every sync and import, and from the "Scan" button on the Reimbursements page. Works with the
 * service-role client (pipeline) and the owner's session client (page), since RLS lets the owner write
 * the reimbursement tables.
 */
import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { MATCH_DEFAULTS, matchReimbursements, p2pOf, type MatchTxn } from "@/lib/reimbursements/match";
import type { LinkRow } from "@/lib/reimbursements/summary";

type Db = SupabaseClient<Database>;
type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** Reads every row of a query 1,000 at a time, which is PostgREST's per-request cap. */
export async function pageAll<T>(page: (from: number, to: number) => Page<T>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

/**
 * Loads live ledger rows (posted, not excluded, not superseded) since a date in the matcher's shape.
 * Only the 3 raw fields the matcher reads are selected: the Venmo note and type, and Plaid's counterparties.
 */
export async function loadMatchTxns(db: Db, since: string): Promise<MatchTxn[]> {
  const rows = await pageAll((from, to) => db
    .from("transactions")
    .select(`id, posted_date, authorized_date, amount, raw_description, merchant_raw, merchant_norm, category_id,
        category_source, plaid_pfc_primary, is_transfer, note:raw->>note, type:raw->>type, counterparties:raw->counterparties,
        accounts!inner(institution_name, kind)`)
    .gte("posted_date", since)
    .eq("pending", false)
    .eq("is_excluded", false)
    .is("superseded_by", null)
    .order("posted_date", { ascending: true })
    .order("id", { ascending: true })
    .range(from, to));
  return rows.map(({ accounts, note, type, counterparties, ...t }) => ({
    ...t, amount: Number(t.amount), institution: accounts.institution_name, account_kind: accounts.kind,
    raw: { note, type, counterparties },
  }));
}

/** Loads every reimbursement link with numeric fields as numbers. */
export async function loadLinks(db: Db): Promise<LinkRow[]> {
  const rows = await pageAll((from, to) => db
    .from("reimbursement_links")
    .select("id, expense_id, repayment_id, amount, status, source, score, reasons")
    .order("created_at", { ascending: true })
    .range(from, to));
  return rows.map((l) => ({
    ...l, amount: Number(l.amount), score: l.score === null ? null : Number(l.score),
    status: l.status as LinkRow["status"], source: l.source as LinkRow["source"],
  }));
}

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
