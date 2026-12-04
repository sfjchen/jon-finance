/**
 * Shared loader for the Investments page, the per-ticker stock page and the daily sync: active investment accounts,
 * each account's latest holdings snapshot, every security, every investment transaction, the owner's stock notes,
 * the tickers worth pricing, and stored closes for given tickers. The daily sync refreshes closes, so a page waits
 * on Yahoo only for a ticker with no stored closes and otherwise refreshes after the response. Pages read through
 * the owner's session (RLS); only the price refresh uses the service role.
 */
import "server-only";

import { after } from "next/server";
import { pageAll } from "@/lib/load";
import { ensurePrices, priceGuard, staleTickers } from "@/lib/pipeline/prices";
import { createAdminClient, type AdminClient } from "@/lib/supabase/admin";
import type { createClient } from "@/lib/supabase/server";
import { addDays, type PriceMap } from "@/lib/analytics/returns";
import type { HoldIn, SecIn } from "@/lib/analytics/investments";
import type { Note } from "@/lib/analytics/stock";

type Db = Awaited<ReturnType<typeof createClient>> | AdminClient;

export const BENCHMARK = "SPY";
/** Days of closes the Investments page loads, enough for every window. */
export const HISTORY = 760;

/** Converts a nullable numeric column to a number or null. */
const num = (v: number | string | null) => (v === null ? null : Number(v));

/**
 * Loads active investment accounts, their latest holdings, every security, their investment transactions and the
 * notes in 1 parallel round; holdings and transactions of inactive accounts are dropped here.
 */
export async function loadPortfolio(db: Db) {
  const [{ data }, holdRows, secRows, txRows, notes] = await Promise.all([
    db.from("accounts").select("id, name, subtype, current_balance")
      .eq("kind", "investment").eq("is_active", true).order("name"),
    pageAll((from, to) => db.from("v_latest_holdings")
      .select("account_id, security_id, as_of, quantity, cost_basis, institution_price, institution_value")
      .order("account_id").order("security_id").range(from, to)),
    pageAll((from, to) => db.from("securities")
      .select("id, ticker, name, type, asset_class, close_price, is_cash_equivalent").order("id").range(from, to)),
    pageAll((from, to) => db.from("investment_transactions")
      .select("id, account_id, date, type, subtype, name, security_id, quantity, price, amount")
      .order("date").order("id").range(from, to)),
    // The notes table may not exist yet on a database without the migration; the pages then show no notes.
    db.from("stock_notes").select("id, ticker, stance, title, body, source, as_of")
      .order("as_of", { ascending: false }).then((r) => (r.data ?? []) as Note[]),
  ]);
  const accts = data ?? [];
  const ids = new Set(accts.map((a) => a.id));
  const held = holdRows.filter((r) => ids.has(r.account_id)).map((r): HoldIn => ({
    ...r, quantity: Number(r.quantity), cost_basis: num(r.cost_basis),
    institution_price: num(r.institution_price), institution_value: num(r.institution_value),
  }));
  const secs = new Map(secRows.map((s): [string, SecIn] => [s.id, { ...s, close_price: num(s.close_price) }]));
  const txns = txRows.filter((x) => ids.has(x.account_id)).map((x) => ({
    ...x, quantity: num(x.quantity), price: num(x.price), amount: Number(x.amount),
  }));
  return { accts, held, secs, txns, notes };
}

type Portfolio = Awaited<ReturnType<typeof loadPortfolio>>;

/**
 * Picks the tickers to price: every security held now or traded within HISTORY days (so sold positions count),
 * except cash, cash equivalents, derivatives (options) and crypto, plus the benchmark and the watchlist (noted
 * tickers with no holding). Returns the cash-like tickers as `flat` (priced at 1) and the watchlist as `watched`.
 */
export function priceTickers({ held, secs, txns, notes }: Portfolio, today: string) {
  const flat = new Set([...secs.values()].filter((x) => x.is_cash_equivalent || x.asset_class === "cash")
    .map((x) => x.ticker || x.name || ""));
  const heldTickers = new Set(held.filter((h) => h.quantity !== 0).map((h) => secs.get(h.security_id)?.ticker)
    .filter(Boolean));
  const watched = [...new Set(notes.flatMap((n) => (n.ticker && !heldTickers.has(n.ticker) ? [n.ticker] : [])))];
  const since = addDays(today, -HISTORY);
  const tickers = [...new Set([BENCHMARK, ...watched, ...[...held.map((h) => h.security_id),
    ...txns.filter((x) => x.date >= since).map((x) => x.security_id)]
    .map((id) => secs.get(id ?? ""))
    .filter((x) => x && !["cash", "derivative", "cryptocurrency"].includes(x.type ?? ""))
    .map((x) => x?.ticker ?? "")])].filter((t) => t && !flat.has(t));
  return { tickers, flat, watched };
}

/**
 * Loads stored closes for `tickers` from `since`, keyed by ticker, and returns the tickers the source has no data
 * for as `missing`. When the day's refresh has not covered every ticker, it waits on Yahoo only if one of them has
 * no stored closes at all, and otherwise refreshes after the response so the next load is current.
 */
export async function loadPrices(db: Db, tickers: string[], since: string) {
  let admin: AdminClient | null = null;
  try {
    admin = createAdminClient();
  } catch {
    // No service role in this environment: stored closes only.
  }
  const read = async () => tickers.length === 0 ? [] :
    (await db.rpc("price_series", { tickers, since })).data ?? [];
  const [guard, first] = await Promise.all([admin ? priceGuard(admin).catch(() => null) : null, read()]);
  let missing = guard?.missing ?? {};
  let rows = first;
  const stale = admin ? staleTickers(guard, tickers) : [];
  if (admin && stale.length) {
    const have = new Set(rows.map((r) => r.ticker));
    const refresh = ensurePrices.bind(null, admin, tickers, guard);
    if (stale.some((t) => !have.has(t) && !missing[t])) {
      missing = await refresh();
      rows = await read();
    } else after(refresh);
  }
  const prices: PriceMap = new Map();
  for (const r of rows) {
    const m = prices.get(r.ticker) ?? new Map<string, number>();
    r.dates.forEach((d, k) => m.set(d, Number(r.closes[k])));
    prices.set(r.ticker, m);
  }
  return { prices, missing };
}
