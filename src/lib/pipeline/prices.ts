/**
 * Daily close loader for the Investments performance numbers. Fetches Yahoo Finance's keyless chart JSON for a list
 * of US tickers and upserts the closes into `security_prices`, adding a `securities` row for a ticker (such as the
 * benchmark) that no holding created. Only dates after the latest stored one are fetched, and only completed days
 * (before today) are stored. Sends the ticker symbol only (no cookies or identifiers), never throws and reports
 * problems as warnings. Writes need the service role, which the caller passes in, so the file itself holds no
 * secrets and stays importable by the parser tests.
 *
 * Close vs adjusted close: stores Yahoo's `close`, which is split-adjusted but not dividend-adjusted (checked on
 * NVDA's 10:1 split of 2024-06-10: 2024-06-07 closes at 120.89, not about 1209, and `adjclose` sits below `close`
 * by the later dividends). `returns.ts` already counts dividends through the transactions (paid ones as
 * withdrawals, reinvested ones as buys), so dividend-adjusted prices would count them twice. Splits rescale every
 * earlier close, so a response that reports a split inside the fetched dates triggers a refetch of the full
 * history, which overwrites the stored closes. The benchmark uses the same closes, so it is a price return.
 *
 * A ticker the source has no data for at all (a private share) is remembered in `missing` with the day it was
 * checked, and asked again only after 7 days. The caller stores `missing` in its `analytics_cache` guard row.
 */
import type { AdminClient } from "@/lib/supabase/admin";
import { addDays, daysBetween } from "@/lib/analytics/returns";
import { isoDate } from "@/lib/format";

const HISTORY_DAYS = 2200;
const TIMEOUT_MS = 10_000;
const CHUNK = 500;
const US_TICKER = /^[A-Z][A-Z0-9]{0,5}([.-][A-Z])?$/;
const RETRY_DAYS = 7;
/** Tickers fetched at once: enough to overlap round trips, few enough not to look like a burst to Yahoo. */
const PARALLEL = 4;

export interface PriceRefresh {
  /** Rows written. */
  fetched: number;
  /** Tickers whose request failed (network, HTTP, blocked); a retry may work. */
  failed: string[];
  warnings: string[];
  /** Tickers the source had no data for, with the day that was checked. */
  missing: Record<string, string>;
}

/** The parts of Yahoo's chart response the loader reads. Every field is optional until checked. */
interface Chart {
  chart?: {
    result?: Array<{
      meta?: { gmtoffset?: number };
      timestamp?: Array<number | null>;
      indicators?: { quote?: Array<{ close?: Array<number | null> }> };
      events?: { splits?: Record<string, { date?: number }> };
    }> | null;
    error?: { code?: string } | null;
  };
}

/**
 * Parses Yahoo's chart JSON into [date, close] pairs (dates in the exchange's time zone, null closes dropped) and
 * the dates of any splits. Returns empty lists when Yahoo reports no data for the symbol, and null when the body
 * is not chart JSON, as with a bot-check or error page.
 */
export function parseYahoo(body: string): { rows: Array<[string, number]>; splits: string[] } | null {
  let j: Chart;
  try {
    j = JSON.parse(body) as Chart;
  } catch {
    return null;
  }
  const c = j?.chart;
  if (!c || typeof c !== "object") return null;
  const r = c.result?.[0];
  if (!r) return c.error?.code === "Not Found" ? { rows: [], splits: [] } : null;
  const off = typeof r.meta?.gmtoffset === "number" ? r.meta.gmtoffset : 0;
  const day = (s: number) => new Date((s + off) * 1000).toISOString().slice(0, 10);
  const ts = Array.isArray(r.timestamp) ? r.timestamp : [];
  const close = r.indicators?.quote?.[0]?.close ?? [];
  const rows: Array<[string, number]> = [];
  for (const [i, s] of ts.entries()) {
    const p = close[i];
    if (typeof s === "number" && typeof p === "number" && Number.isFinite(p) && p > 0) rows.push([day(s), p]);
  }
  const splits = Object.values(r.events?.splits ?? {})
    .flatMap((x) => (typeof x?.date === "number" ? [day(x.date)] : []));
  return { rows, splits };
}

/**
 * Fetches and stores daily closes for the tickers. Skips symbols that are not plain US tickers, tickers already
 * stored through yesterday, and tickers in `missing` checked under 7 days ago. Returns `missing` updated: a
 * full-history miss is added with today, a ticker that returns closes is removed.
 */
export async function refreshPrices(
  db: AdminClient, tickers: string[], missing: Record<string, string> = {},
): Promise<PriceRefresh> {
  const res: PriceRefresh = { fetched: 0, failed: [], warnings: [], missing: { ...missing } };
  const today = isoDate();
  try {
    const want = [...new Set(tickers.map((t) => t.trim().toUpperCase()))].filter((t) => {
      const ok = US_TICKER.test(t);
      if (!ok && t) res.warnings.push(`${t}: not a US ticker, skipped`);
      return ok;
    });
    if (want.length === 0) return res;
    const { data: secs, error } = await db.from("securities").select("id, ticker").in("ticker", want).order("id");
    if (error) throw new Error(error.message);
    const ids = new Map<string, string>();
    for (const s of secs ?? []) if (s.ticker && !ids.has(s.ticker)) ids.set(s.ticker, s.id);
    const first = addDays(today, -HISTORY_DAYS);
    // Fills one ticker: adds its securities row if needed, then fetches the dates after its latest stored close.
    const fill = async (t: string) => {
      const seen = res.missing[t];
      if (seen && daysBetween(seen, today) < RETRY_DAYS) return;
      if (!ids.has(t)) {
        const { data, error: e } = await db.from("securities").insert({ ticker: t, name: t, type: "etf" })
          .select("id").single();
        if (e || !data) {
          res.warnings.push(`${t}: could not add a securities row (${e?.message ?? "no row"})`);
          return;
        }
        ids.set(t, data.id);
      }
      const id = ids.get(t)!;
      const { data: last } = await db.from("security_prices").select("date").eq("security_id", id)
        .order("date", { ascending: false }).limit(1);
      let from = last?.[0] ? addDays(last[0].date, 1) : first;
      if (from >= today) return;
      try {
        // Runs once, or twice when a split inside the new dates means the stored closes need rescaling.
        for (;;) {
          const p1 = Math.floor(Date.parse(`${addDays(from, -1)}T00:00:00Z`) / 1000);
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t.replace(".", "-"))}`
            + `?period1=${p1}&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=split`;
          const r = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store",
          });
          const parsed = r.ok || r.status === 404 ? parseYahoo(await r.text()) : null;
          if (!parsed) {
            res.failed.push(t);
            res.warnings.push(`${t}: ${r.ok ? "no chart data returned (the source may have blocked the request)"
              : `HTTP ${r.status}`}`);
            break;
          }
          if (parsed.rows.length === 0) {
            // A window of only weekend days or holidays is empty too; only a full-history miss is worth a warning.
            if (from === first) {
              res.warnings.push(`${t}: no data`);
              res.missing[t] = today;
            }
            break;
          }
          if (from > first && parsed.splits.some((d) => d >= from)) {
            from = first;
            continue;
          }
          const fresh = parsed.rows.filter(([d]) => d >= from && d < today)
            .map(([date, close]) => ({ security_id: id, date, close }));
          for (let i = 0; i < fresh.length; i += CHUNK) {
            const { error: e } = await db.from("security_prices")
              .upsert(fresh.slice(i, i + CHUNK), { onConflict: "security_id,date" });
            if (e) throw new Error(e.message);
            res.fetched += Math.min(CHUNK, fresh.length - i);
          }
          delete res.missing[t];
          break;
        }
      } catch (e) {
        res.failed.push(t);
        res.warnings.push(`${t}: ${e instanceof Error ? e.message : "request failed"}`);
      }
    };
    const queue = [...want];
    await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) await fill(t);
    }));
  } catch (e) {
    res.warnings.push(e instanceof Error ? e.message : "price refresh failed");
  }
  return res;
}

/** The `analytics_cache` row that records the last refresh day, the tickers it covered and `missing`. */
export interface PriceGuard {
  day?: string;
  tickers?: string[];
  missing?: Record<string, string>;
}

/** Reads the refresh guard, or null when there is none yet or the read fails. */
export async function priceGuard(db: AdminClient): Promise<PriceGuard | null> {
  const { data } = await db.from("analytics_cache").select("payload").eq("key", "prices_refreshed").maybeSingle();
  return (data?.payload as PriceGuard | null | undefined) ?? null;
}

/** Lists the tickers the guard has not covered today, which a refresh would fetch. */
export function staleTickers(guard: PriceGuard | null, tickers: string[]): string[] {
  const seen = guard?.day === isoDate() ? guard.tickers ?? [] : [];
  return tickers.filter((t) => !seen.includes(t));
}

/**
 * Refreshes closes at most once a day, and again whenever a ticker outside the day's covered set is asked for,
 * keeping the covered set as the union of every caller's tickers that day. Takes the guard when the caller already
 * read it. Returns `missing` (tickers the source has no data for). Never throws: on failure the stored closes stay
 * and `missing` is what the guard last held.
 */
export async function ensurePrices(
  db: AdminClient, tickers: string[], guard?: PriceGuard | null,
): Promise<Record<string, string>> {
  let missing: Record<string, string> = {};
  try {
    const prev = guard === undefined ? await priceGuard(db) : guard;
    missing = prev?.missing ?? {};
    const fresh = staleTickers(prev, tickers);
    if (fresh.length === 0) return missing;
    const today = isoDate();
    const seen = prev?.day === today ? prev.tickers ?? [] : [];
    const res = await refreshPrices(db, prev?.day === today ? fresh : tickers, missing);
    missing = res.missing;
    // A ticker whose fetch failed (rate limit, timeout) stays uncovered, so the next load retries it today.
    const done = [...new Set([...seen, ...tickers])].filter((t) => !res.failed.includes(t.trim().toUpperCase()));
    const payload: PriceGuard = { day: today, tickers: done, missing };
    await db.from("analytics_cache").upsert({ key: "prices_refreshed", payload: payload as never });
  } catch {
    // Prices stay as stored; callers show why a number is unavailable.
  }
  return missing;
}

/** Today's price, previous close and 52-week range from Yahoo's chart metadata. */
export interface Quote {
  price: number;
  prevClose: number | null;
  hi52: number | null;
  lo52: number | null;
  name: string | null;
  time: number | null;
}

/** Parses the quote fields from a chart JSON body, or null when the body has no usable price. */
export function parseQuote(body: string): Quote | null {
  try {
    const m = (JSON.parse(body) as { chart?: { result?: Array<{ meta?: Record<string, unknown> }> } })
      .chart?.result?.[0]?.meta;
    const num = (k: string) => (typeof m?.[k] === "number" && Number.isFinite(m[k]) ? m[k] as number : null);
    const price = num("regularMarketPrice");
    if (!price) return null;
    return {
      price, prevClose: num("chartPreviousClose") ?? num("previousClose"), hi52: num("fiftyTwoWeekHigh"),
      lo52: num("fiftyTwoWeekLow"), time: num("regularMarketTime"),
      name: typeof m?.longName === "string" ? m.longName : typeof m?.shortName === "string" ? m.shortName : null,
    };
  } catch {
    return null;
  }
}

/** Fetches the live quote for a US ticker, cached for 5 minutes, or null when the source has none. */
export async function liveQuote(ticker: string): Promise<Quote | null> {
  if (!US_TICKER.test(ticker)) return null;
  try {
    const sym = encodeURIComponent(ticker.replace(".", "-"));
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=1d`,
      { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(TIMEOUT_MS), next: { revalidate: 300 } },
    );
    return r.ok ? parseQuote(await r.text()) : null;
  } catch {
    return null;
  }
}
