/**
 * Plain row loaders shared by the pages, the pipeline and the local MCP server (`mcp/`). Each takes any
 * Supabase client (the owner's session or the service role) and nothing here is `server-only`, so tsx
 * scripts can import it too. Rows come 1,000 per request, PostgREST's per-request cap.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import type { MatchTxn } from "@/lib/reimbursements/match";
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
 * Only the raw fields the matcher reads are selected: the Venmo note and type, and Plaid's original description
 * and counterparties.
 */
export async function loadMatchTxns(db: Db, since: string): Promise<MatchTxn[]> {
  const rows = await pageAll((from, to) => db
    .from("transactions")
    .select(`id, posted_date, authorized_date, amount, raw_description, merchant_raw, merchant_norm, category_id,
        category_source, needs_review, category_confidence, plaid_pfc_primary, is_transfer, note:raw->>note,
        type:raw->>type, original_description:raw->>original_description, counterparties:raw->counterparties,
        accounts!inner(institution_name, kind)`)
    .gte("posted_date", since)
    .eq("pending", false)
    .eq("is_excluded", false)
    .is("superseded_by", null)
    .order("posted_date", { ascending: true })
    .order("id", { ascending: true })
    .range(from, to));
  return rows.map(({ accounts, note, type, original_description, counterparties, ...t }) => ({
    ...t, amount: Number(t.amount), institution: accounts.institution_name, account_kind: accounts.kind,
    category_confidence: t.category_confidence === null ? null : Number(t.category_confidence),
    raw: { note, type, original_description, counterparties },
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
