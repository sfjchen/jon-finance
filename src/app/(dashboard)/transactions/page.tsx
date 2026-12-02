/**
 * Transactions page: loads the latest 1,000 matching rows. Search params `month` (YYYY-MM), `category`
 * (a primary id matches its detailed children, "none" matches uncategorized), `merchant` (exact merchant_norm)
 * and `q` (prefills the search box) filter in the query itself and show as removable chips. `review=1`
 * limits the list to the review queue.
 */
import Link from "next/link";
import { X } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { monthLabel } from "@/lib/format";
import { shiftMonth } from "@/lib/analytics/cash-flow";
import { TransactionsTable, type TxnRow } from "./transactions-table";

export const dynamic = "force-dynamic";
export const metadata = { title: "Transactions" };

export default async function TransactionsPage({ searchParams }: PageProps<"/transactions">) {
  const params = await searchParams;
  const reviewOnly = params.review === "1";
  const one = (k: string) => {
    const v = params[k];
    return (Array.isArray(v) ? v[0] : v) || undefined;
  };
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(one("month") ?? "") ? one("month") : undefined;
  const category = one("category"), merchant = one("merchant"), initialQ = one("q") ?? "";
  const { supabase } = await requireOwner();
  const { data: categories } = await supabase
    .from("categories").select("id, parent_id, name, color, kind").order("sort");
  const cats = categories ?? [];
  const catIds = category && category !== "none"
    ? cats.filter((c) => c.id === category || c.parent_id === category).map((c) => c.id)
    : [];

  let q = supabase
    .from("transactions")
    .select("id, posted_date, amount, raw_description, merchant_raw, merchant_norm, category_id, category_source, category_confidence, needs_review, is_transfer, pending, logo_url, account_id, accounts!inner(name, institution_name, mask, kind)")
    .is("superseded_by", null)
    .order("posted_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1000);
  if (reviewOnly) q = q.eq("needs_review", true);
  if (month) q = q.gte("posted_date", `${month}-01`).lt("posted_date", `${shiftMonth(month, 1)}-01`);
  if (category === "none") q = q.is("category_id", null);
  else if (category) q = q.in("category_id", catIds.length ? catIds : [category]);
  if (merchant) q = q.eq("merchant_norm", merchant);

  const [{ data: txns, error }, { data: accounts }] = await Promise.all([
    q,
    supabase.from("accounts").select("id, name, institution_name, mask").order("institution_name"),
  ]);
  if (error) throw new Error(error.message);

  const rows: TxnRow[] = (txns ?? []).map((t) => ({
    id: t.id,
    posted_date: String(t.posted_date),
    amount: Number(t.amount),
    raw_description: t.raw_description,
    merchant_raw: t.merchant_raw,
    merchant_norm: t.merchant_norm,
    category_id: t.category_id,
    category_source: t.category_source,
    category_confidence: t.category_confidence === null ? null : Number(t.category_confidence),
    needs_review: t.needs_review,
    is_transfer: t.is_transfer,
    pending: t.pending,
    logo_url: t.logo_url,
    account_id: t.account_id,
    account_label: `${t.accounts.institution_name} · ${t.accounts.name}${t.accounts.mask ? ` ••${t.accounts.mask}` : ""}`,
  }));

  const base = { month, category, merchant, q: initialQ || undefined, review: reviewOnly ? "1" : undefined };
  const chips = [
    month && { k: "month", label: monthLabel(`${month}-01`) },
    category && {
      k: "category",
      label: category === "none" ? "Uncategorized" : (cats.find((c) => c.id === category)?.name ?? category),
    },
    merchant && { k: "merchant", label: merchant },
  ].filter((c): c is { k: string; label: string } => Boolean(c));

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-xl font-semibold tracking-tight">Transactions</h1>
        <p className="text-xs text-muted-foreground tabular-nums">{rows.length}{rows.length === 1000 ? "+" : ""} rows{reviewOnly ? " · review queue" : ""}</p>
      </div>
      {chips.length ? (
        <div className="flex flex-wrap items-center gap-2">
          {chips.map((c) => {
            const rest = new URLSearchParams(Object.entries({ ...base, [c.k]: undefined }).filter(
              (e): e is [string, string] => Boolean(e[1]),
            ));
            return (
              <Link
                key={c.k} href={`/transactions${rest.size ? `?${rest}` : ""}`} aria-label={`Remove ${c.label} filter`}
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs
                  hover:bg-muted/60"
              >
                {c.label}<X className="size-3 text-muted-foreground" />
              </Link>
            );
          })}
        </div>
      ) : null}
      <TransactionsTable
        key={initialQ} rows={rows} categories={cats} accounts={accounts ?? []} reviewOnly={reviewOnly}
        initialQ={initialQ}
      />
    </div>
  );
}
