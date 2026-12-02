/**
 * Shared loader for the Investments page and the per-ticker stock page: active investment accounts, each
 * account's latest holdings snapshot, every security, every investment transaction, the owner's stock notes, and
 * stored closes for the given tickers after a once-a-day price refresh. Reads through the owner's session (RLS);
 * only the price refresh uses the service role.
 */
import "server-only";

import { pageAll } from "@/lib/load";
import { ensurePrices } from "@/lib/pipeline/prices";
import { createAdminClient } from "@/lib/supabase/admin";
import type { createClient } from "@/lib/supabase/server";
import type { PriceMap } from "@/lib/analytics/returns";
import type { HoldIn, SecIn } from "@/lib/analytics/investments";

type Db = Awaited<ReturnType<typeof createClient>>;

export const BENCHMARK = "SPY";

export type Stance = "long" | "short" | "watch" | "hold";

export interface Note {
  id: string;
  /** Null for a portfolio-wide note. */
  ticker: string | null;
  stance: Stance | null;
  title: string;
  body: string;
  source: string | null;
  as_of: string;
}

/** Converts a nullable numeric column to a number or null. */
const num = (v: number | string | null) => (v === null ? null : Number(v));

/** Loads accounts, latest holdings, securities, all investment transactions and notes in parallel. */
export async function loadPortfolio(db: Db) {
  const { data } = await db.from("accounts")
    .select("id, name, subtype, current_balance").eq("kind", "investment").eq("is_active", true).order("name");
  const accts = data ?? [];
  const ids = accts.map((a) => a.id);
  const [held, secRows, txRows, notes] = await Promise.all([
    Promise.all(accts.map(async (a) => {
      const { data: last } = await db.from("holdings").select("as_of")
        .eq("account_id", a.id).order("as_of", { ascending: false }).limit(1);
      if (!last?.[0]) return [];
      const rows = await pageAll((from, to) => db.from("holdings")
        .select("account_id, security_id, as_of, quantity, cost_basis, institution_price, institution_value")
        .eq("account_id", a.id).eq("as_of", last[0]!.as_of).range(from, to));
      return rows.map((r): HoldIn => ({
        ...r, quantity: Number(r.quantity), cost_basis: num(r.cost_basis),
        institution_price: num(r.institution_price), institution_value: num(r.institution_value),
      }));
    })),
    pageAll((from, to) => db.from("securities")
      .select("id, ticker, name, type, asset_class, close_price, is_cash_equivalent").range(from, to)),
    ids.length === 0 ? Promise.resolve([]) : pageAll((from, to) => db.from("investment_transactions")
      .select("id, account_id, date, type, subtype, name, security_id, quantity, price, amount")
      .in("account_id", ids).order("date").order("id").range(from, to)),
    // The notes table may not exist yet on a database without the migration; the pages then show no notes.
    db.from("stock_notes").select("id, ticker, stance, title, body, source, as_of")
      .order("as_of", { ascending: false }).then((r) => (r.data ?? []) as Note[]),
  ]);
  const secs = new Map(secRows.map((s): [string, SecIn] => [s.id, { ...s, close_price: num(s.close_price) }]));
  const txns = txRows.map((x) => ({
    ...x, quantity: num(x.quantity), price: num(x.price), amount: Number(x.amount),
  }));
  return { accts, held: held.flat(), secs, txns, notes };
}

/**
 * Refreshes closes for `tickers` (at most once a day) and loads them from `since`, keyed by ticker. Returns the
 * tickers the source has no data for as `missing`.
 */
export async function loadPrices(db: Db, tickers: string[], since: string) {
  let missing: Record<string, string> = {};
  try {
    missing = await ensurePrices(createAdminClient(), tickers);
  } catch {
    // No service role in this environment: stored closes only.
  }
  const prices: PriceMap = new Map();
  if (tickers.length === 0) return { prices, missing };
  const { data: secs } = await db.from("securities").select("id, ticker").in("ticker", tickers);
  const tickerOf = new Map((secs ?? []).map((s): [string, string] => [s.id, s.ticker!]));
  if (tickerOf.size === 0) return { prices, missing };
  const rows = await pageAll((from, to) => db.from("security_prices").select("security_id, date, close")
    .in("security_id", [...tickerOf.keys()]).gte("date", since)
    .order("security_id").order("date").range(from, to));
  for (const r of rows) {
    const t = tickerOf.get(r.security_id)!;
    prices.set(t, (prices.get(t) ?? new Map()).set(r.date, Number(r.close)));
  }
  return { prices, missing };
}
