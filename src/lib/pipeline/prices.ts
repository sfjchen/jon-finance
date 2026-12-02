/**
 * Daily close loader for the Investments performance numbers. Fetches Stooq's keyless CSV for a list of US
 * tickers and upserts the closes into `security_prices`, adding a `securities` row for a ticker (such as the
 * benchmark) that no holding created. Only dates after the latest stored one are fetched. Sends the ticker
 * symbol only, never throws and reports problems as warnings. Writes need the service role.
 */
import "server-only";

import type { AdminClient } from "@/lib/supabase/admin";
import { addDays } from "@/lib/analytics/returns";
import { isoDate } from "@/lib/format";

const HISTORY_DAYS = 2200;
const TIMEOUT_MS = 10_000;
const CHUNK = 500;
const US_TICKER = /^[A-Z][A-Z0-9]{0,5}([.-][A-Z])?$/;

export interface PriceRefresh {
  /** Rows written. */
  fetched: number;
  /** Tickers whose request failed (network, HTTP, blocked); a retry may work. */
  failed: string[];
  warnings: string[];
}

/**
 * Parses Stooq's CSV (Date,Open,High,Low,Close,Volume) into [date, close] pairs. Returns null when the body is
 * not that CSV, as with "No data" or a bot-check page.
 */
export function parseStooq(body: string): Array<[string, number]> | null {
  const lines = body.trim().split(/\r?\n/);
  if (!/^date,open,high,low,close/i.test(lines[0] ?? "")) return null;
  const out: Array<[string, number]> = [];
  for (const l of lines.slice(1)) {
    const c = l.split(",");
    const close = Number(c[4]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(c[0] ?? "") && Number.isFinite(close) && close > 0) out.push([c[0]!, close]);
  }
  return out;
}

/**
 * Fetches and stores daily closes for the tickers. Skips symbols that are not plain US tickers, tickers already
 * stored through yesterday, and tickers Stooq has no data for.
 */
export async function refreshPrices(db: AdminClient, tickers: string[]): Promise<PriceRefresh> {
  const res: PriceRefresh = { fetched: 0, failed: [], warnings: [] };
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
    const today = isoDate();
    for (const t of want) {
      if (!ids.has(t)) {
        const { data, error: e } = await db.from("securities").insert({ ticker: t, name: t, type: "etf" })
          .select("id").single();
        if (e || !data) {
          res.warnings.push(`${t}: could not add a securities row (${e?.message ?? "no row"})`);
          continue;
        }
        ids.set(t, data.id);
      }
      const id = ids.get(t)!;
      const { data: last } = await db.from("security_prices").select("date").eq("security_id", id)
        .order("date", { ascending: false }).limit(1);
      const from = last?.[0] ? addDays(last[0].date, 1) : addDays(today, -HISTORY_DAYS);
      if (from >= today) continue;
      try {
        const url = `https://stooq.com/q/d/l/?s=${t.toLowerCase().replace(".", "-")}.us&i=d`
          + `&d1=${from.replaceAll("-", "")}&d2=${today.replaceAll("-", "")}`;
        const r = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; price-refresh)" }, signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!r.ok) {
          res.failed.push(t);
          res.warnings.push(`${t}: HTTP ${r.status}`);
          continue;
        }
        const body = await r.text();
        const rows = parseStooq(body);
        if (rows === null) {
          const none = /^no data/i.test(body.trim());
          res.warnings.push(`${t}: ${none ? "no data" : "no CSV returned (the source may have blocked the request)"}`);
          if (!none) res.failed.push(t);
          continue;
        }
        const fresh = rows.filter(([d]) => d >= from).map(([date, close]) => ({ security_id: id, date, close }));
        for (let i = 0; i < fresh.length; i += CHUNK) {
          const { error: e } = await db.from("security_prices")
            .upsert(fresh.slice(i, i + CHUNK), { onConflict: "security_id,date" });
          if (e) throw new Error(e.message);
          res.fetched += Math.min(CHUNK, fresh.length - i);
        }
      } catch (e) {
        res.failed.push(t);
        res.warnings.push(`${t}: ${e instanceof Error ? e.message : "request failed"}`);
      }
    }
  } catch (e) {
    res.warnings.push(e instanceof Error ? e.message : "price refresh failed");
  }
  return res;
}
