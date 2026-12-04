/**
 * Transactions page: loads the latest 1,000 matching rows. Search params `month` (YYYY-MM), `category`
 * (a primary id matches its detailed children, "none" matches uncategorized), `merchant` (exact merchant_norm)
 * `kind` (income or expense, the rows Cash flow's Income and Spending tiles sum) and `q` (merchant or description
 * contains it, also prefills the search box) filter in the query itself and
 * show as removable chips. `review=1` limits the list to the review queue. A filtered list shows its total net of
 * friends' repayments from `v_ledger`, the number Cash flow and Home sum, so a drill-down ties out to the page
 * that linked to it.
 */
import Link from "next/link";
import { X } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { money, monthLabel } from "@/lib/format";
import { pageAll } from "@/lib/load";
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
  const kind = one("kind") === "income" || one("kind") === "expense" ? one("kind") as "income" | "expense" : undefined;
  const { supabase } = await requireOwner();
  const { data: categories } = await supabase
    .from("categories").select("id, parent_id, name, color, kind").order("sort");
  const cats = categories ?? [];
  const catIds = category && category !== "none"
    ? cats.filter((c) => c.id === category || c.parent_id === category).map((c) => c.id)
    : [];

  // Commas, parentheses, quotes and wildcards would break PostgREST's or() filter, so each becomes "_" (any 1
  // character) and the match still finds the text around it.
  const needle = initialQ.trim().replace(/[,()*%"\\]/g, "_");
  /** Applies the URL filters shared by the row list and the ledger total to a query on either table. */
  const scoped = <Q extends { gte: (c: string, v: string) => Q; lt: (c: string, v: string) => Q;
    is: (c: string, v: null) => Q; in: (c: string, v: string[]) => Q; eq: (c: string, v: string) => Q;
    or: (f: string) => Q }>(x: Q): Q => {
    let r = x;
    if (month) r = r.gte("posted_date", `${month}-01`).lt("posted_date", `${shiftMonth(month, 1)}-01`);
    if (category === "none") r = r.is("category_id", null);
    else if (category) r = r.in("category_id", catIds.length ? catIds : [category]);
    if (merchant) r = r.eq("merchant_norm", merchant);
    if (needle) r = r.or(`merchant_norm.ilike.*${needle}*,raw_description.ilike.*${needle}*`);
    return r;
  };
  const filtered = Boolean(month || category || merchant || needle || kind);
  const kindIds = cats.filter((c) => c.kind === kind).map((c) => c.id);

  let q = supabase
    .from("transactions")
    .select(`id, posted_date, amount, raw_description, merchant_raw, merchant_norm, category_id, category_source,
      category_confidence, needs_review, is_transfer, pending, logo_url, account_id,
      accounts!inner(name, institution_name, mask, kind)`)
    .is("superseded_by", null)
    .order("posted_date", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1000);
  if (reviewOnly) q = q.eq("needs_review", true);
  q = scoped(q);
  // Same predicates as cash-flow.ts incomeOf/spendOf: the category's kind, and money in for income.
  if (kind) q = q.in("category_id", kindIds);
  if (kind === "income") q = q.gt("amount", 0);

  const [{ data: txns, error }, { data: accounts }, ledger] = await Promise.all([
    q,
    supabase.from("accounts").select("id, name, institution_name, mask").order("institution_name"),
    filtered && !reviewOnly
      ? pageAll((from, to) => {
        let l = scoped(supabase.from("v_ledger").select("id, amount, net_amount"));
        if (kind) l = l.eq("category_kind", kind);
        if (kind === "income") l = l.gt("net_amount", 0);
        return l.order("id").range(from, to);
      })
      : Promise.resolve(null),
  ]);
  const net = ledger?.reduce((t, r) => t + Number(r.net_amount ?? 0), 0) ?? null;
  const gross = ledger?.reduce((t, r) => t + Number(r.amount ?? 0), 0) ?? null;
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
    account_label: `${t.accounts.institution_name} · ${t.accounts.name}` +
        (t.accounts.mask ? ` ••${t.accounts.mask}` : ""),
  }));

  const base = { month, category, kind, merchant, q: initialQ || undefined, review: reviewOnly ? "1" : undefined };
  const chips = [
    month && { k: "month", label: monthLabel(`${month}-01`) },
    category && {
      k: "category",
      label: category === "none" ? "Uncategorized" : (cats.find((c) => c.id === category)?.name ?? category),
    },
    kind && { k: "kind", label: kind === "income" ? "Income" : "Spending" },
    merchant && { k: "merchant", label: merchant },
  ].filter((c): c is { k: string; label: string } => Boolean(c));

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-xl font-semibold tracking-tight">Transactions</h1>
        <p className="text-xs text-muted-foreground tabular-nums">
          {net !== null ? (
            <span className="mr-2 text-sm text-foreground" title="Sum of v_ledger.net_amount, as on Cash flow">
              Total {money(net)}
              {gross !== null && Math.abs(gross - net) >= 0.01 ? (
                <span className="text-xs text-muted-foreground"> ({money(gross)} before repayments)</span>
              ) : null}
            </span>
          ) : null}
          {rows.length}{rows.length === 1000 ? "+" : ""} rows{reviewOnly ? " · review queue" : ""}
        </p>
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
        init={{ account: one("account"), cat: one("cat"), transfers: one("transfers") === "1", sort: one("sort") }}
      />
    </div>
  );
}
