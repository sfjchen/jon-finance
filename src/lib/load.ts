/**
 * Plain row loaders shared by the pages, the pipeline and the local MCP server (`mcp/`). Each takes any
 * Supabase client (the owner's session or the service role) and nothing here is `server-only`, so tsx
 * scripts can import it too. Rows come 1,000 per request, PostgREST's per-request cap.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import type { MatchTxn } from "@/lib/reimbursements/match";
import type { LinkRow } from "@/lib/reimbursements/summary";
import type { Cancel } from "@/lib/analytics/recurring";

type Db = SupabaseClient<Database>;
type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** Pages requested at once after a full first page: a 2-year ledger (2-3 pages) then takes 2 round trips, not 3. */
const PAGE_BATCH = 4;

/**
 * Reads every row of a query 1,000 at a time, which is PostgREST's per-request cap. A query that fills its first
 * page asks for the next `PAGE_BATCH` pages in parallel, in order, until one comes back short; the query must
 * have a stable order (a unique tiebreak column) so parallel ranges neither skip nor repeat rows.
 */
export async function pageAll<T>(page: (from: number, to: number) => Page<T>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0, n = 1; ; from += n * 1000, n = PAGE_BATCH) {
    const got = await Promise.all(Array.from({ length: n }, (_, i) => page(from + i * 1000, from + i * 1000 + 999)));
    for (const { data, error } of got) {
      if (error) throw new Error(error.message);
      rows.push(...(data ?? []));
      if (!data || data.length < 1000) return rows;
    }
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
    .order("id")
    .range(from, to));
  return rows.map((l) => ({
    ...l, amount: Number(l.amount), score: l.score === null ? null : Number(l.score),
    status: l.status as LinkRow["status"], source: l.source as LinkRow["source"],
  }));
}

/** Loads the owner's subscription cancels by merchant key, for the Recurring page and the MCP recurring tool. */
export async function loadCancels(db: Db): Promise<Map<string, Cancel>> {
  const { data, error } = await db.from("recurring_cancels").select("merchant_norm, cancelled_on, approx");
  if (error) throw new Error(error.message);
  return new Map((data ?? []).map((c) => [c.merchant_norm, { on: c.cancelled_on, approx: c.approx }]));
}
