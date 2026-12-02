/**
 * Portfolio performance math for the Investments page: positions over time, a daily value series, time-weighted
 * return (TWR), money-weighted return (XIRR) and a benchmark replay. Pure functions, no I/O.
 *
 * Every function returns `{ ok: true, ... }` or `{ ok: false, reason }`, so the page shows "unavailable" plus
 * the reason instead of a wrong number (the approach of the open-source app Wealthfolio).
 *
 * Transaction mapping (Plaid `investment_transactions.type` / `subtype`, stored by `syncInvestments`). Plaid's
 * `quantity` is positive for buys and negative for sells, and its `amount` is positive when cash is debited; the
 * sync negates `amount`, so a stored buy is negative and a stored dividend positive.
 * - buy: adds |quantity| shares, a contribution of |amount|. Reinvestment subtypes are also buys.
 * - sell: removes |quantity| shares, a withdrawal of |amount|.
 * - cash with a security and a dividend, interest or capital gain subtype: income paid out of the position, a
 *   withdrawal of `amount`. A reinvested dividend is that withdrawal plus the buy contribution, so it nets out
 *   and the dividend counts as return.
 * - transfer with subtype split: `quantity` is the shares the split added (negative for a reverse split). No flow,
 *   and every earlier quantity of that security is rescaled by the split ratio to match split-adjusted closes.
 * - other transfers (Plaid: "modifies a position, but not through buy/sell"): signed share change, positive in,
 *   following the buy/sell sign. An in-kind transfer is a contribution or withdrawal valued at its price, else the
 *   close of that day. Plaid does not document the sign for transfers, so this follows buy/sell.
 * - cash ("modifies a cash position") and fee ("a fee on the account") rows never change shares, even when an
 *   institution fills in `quantity`. Cancel and every other row: no change to shares or flows.
 *
 * Assumption: cash balances inside brokerage accounts are not tracked per day, so the invested positions are
 * the portfolio. Money entering the positions (buys) is a contribution on its date, money leaving (sells, paid
 * dividends) is a withdrawal. Cash deposited and left idle is therefore not part of the return. A reinvested
 * dividend whose cash row is missing counts as a contribution and slightly understates the return.
 *
 * The TWR applies each flow at the start of its day, valued at the previous close, so a sub-period return is
 * exactly the price move on the shares held. Closes are split-adjusted and not dividend-adjusted (see `prices.ts`).
 *
 * Unpriced securities, per window. A security held in the window with no close in it (a private share) is left out:
 * its positions and its flows, so the portfolio and the benchmark cover the priced securities only, and `excluded`
 * lists it with its share of current value and the cause: "no price history" when the source has nothing for it
 * (`noData`), "no close in the window" when stored closes miss the window, else "not fetched". A security whose
 * first close falls after the window start (a recent IPO) counts from that close: it joins as a contribution of its
 * shares x that close, and its earlier positions and flows are dropped, so no price is invented. A gap after the
 * first close still makes the window unavailable.
 */

export type Res<T> = ({ ok: true } & T) | { ok: false; reason: string };

/** Ticker -> date -> close. */
export type PriceMap = Map<string, Map<string, number>>;

/** Date -> ticker -> shares held at that day's close. */
export type QtyByDate = Map<string, Map<string, number>>;

export interface HoldQ {
  ticker: string;
  quantity: number;
  /** Current market value, for the share of value an excluded security represents. 0 when missing. */
  value?: number;
}

/** A security left out of a window for having no close in it, with its share of current value and the cause. */
export interface Excluded {
  ticker: string;
  share: number;
  cause: "no price history" | "no close in the window" | "not fetched";
}

export interface InvTx {
  date: string;
  type: string;
  subtype: string | null;
  /** Ticker (or name when the security has none). Null for rows without a security. */
  ticker: string | null;
  quantity: number | null;
  price: number | null;
  /** Signed from the account's point of view: negative for buys. */
  amount: number;
}

/** Money entering (positive) or leaving (negative) the invested positions. */
export interface CashFlow {
  date: string;
  amount: number;
}

export interface Day {
  date: string;
  value: number;
  /** Net flow applied at the start of the day, valued at the previous close. */
  flow: number;
}

export type TwrRes = Res<{ cumulative: number; annualized: number | null }>;
export type XirrRes = Res<{ rate: number }>;
export type WindowKey = "ytd" | "1y" | "all";

export interface Perf {
  start: string;
  end: string;
  twr: TwrRes;
  xirr: XirrRes;
  bTwr: TwrRes;
  bXirr: XirrRes;
  dTwr: Res<{ value: number }>;
  dXirr: Res<{ value: number }>;
  excluded: Excluded[];
  notes: string[];
}

const EPS = 1e-6;
const DAY_MS = 86_400_000;
const MIN_DAYS = 30;
const STALE_DAYS = 7;
const INCOME = /dividend|interest|capital gain|return of principal|unqualified gain/;

/** Returns the ISO date `n` days after `iso` (UTC arithmetic). */
export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Returns the number of days from `a` to `b`. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** Lists every ISO date from `a` to `b` inclusive. */
export function dateRange(a: string, b: string): string[] {
  const out: string[] = [];
  for (let d = a; d <= b; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Returns the close on `d`, else the latest close within the previous 7 days (weekends, holidays), else null. */
export function priceOn(m: Map<string, number> | undefined, d: string): number | null {
  if (!m) return null;
  for (let i = 0; i <= STALE_DAYS; i++) {
    const p = m.get(addDays(d, -i));
    if (p !== undefined) return p;
  }
  return null;
}

/** Tells whether a row is a stock split (Plaid type transfer, subtype split). */
const isSplit = (t: InvTx) => t.type === "transfer" && t.subtype === "split";

/**
 * Returns the shares a row actually moved, signed like its `quantity` (null when it has none). A broker can report
 * the order size as `quantity` when only part of it filled (seen: 24 shares at $83 with $166 of cash, a fill of 2).
 * The cash is what moved, so a buy or sell whose quantity is over 10% away from amount / price counts amount / price
 * shares. A ratio of 100 is an option contract and keeps its quantity.
 */
export function filledQty(t: Pick<InvTx, "type" | "quantity" | "price"> & { amount: number | null }): number | null {
  if (t.quantity === null) return null;
  const q0 = Math.abs(t.quantity), paid = t.price ? Math.abs(t.amount ?? 0) / t.price : 0;
  const off = q0 > EPS && paid > EPS && (t.type === "buy" || t.type === "sell") &&
      Math.abs(paid / q0 - 1) > 0.1 && Math.abs(paid / q0 - 100) > 2;
  return off ? Math.sign(t.quantity) * paid : t.quantity;
}

/**
 * Walks the transactions backward from the current holdings and returns the shares of each security at the close
 * of every date from `start` to `end`, in the units of the current holdings. A split row changes no count; it
 * scales the quantities of the rows before it by the split ratio (rows on its day count as after it). Rows after
 * `end` are ignored. A buy or sell whose quantity disagrees with its cash counts the shares the cash bought.
 */
export function positionsOverTime(hold: HoldQ[], txns: InvTx[], start: string, end: string): QtyByDate {
  const cur = new Map<string, number>();
  for (const h of hold) cur.set(h.ticker, (cur.get(h.ticker) ?? 0) + h.quantity);
  const byDate = new Map<string, InvTx[]>();
  const fac = new Map<string, number>();
  for (const t of txns) if (t.ticker && t.date <= end) byDate.set(t.date, [...(byDate.get(t.date) ?? []), t]);
  const out: QtyByDate = new Map();
  for (let d = end; d >= start; d = addDays(d, -1)) {
    out.set(d, new Map(cur));
    const rows = byDate.get(d) ?? [];
    for (const t of [...rows.filter((x) => !isSplit(x)), ...rows.filter(isSplit)]) {
      const k = t.ticker!;
      const f = fac.get(k) ?? 1;
      const q = Math.abs(filledQty(t) ?? 0);
      if (isSplit(t)) {
        const after = (cur.get(k) ?? 0) / f;
        const before = after - (t.quantity ?? 0);
        if (before > EPS && after > EPS) fac.set(k, (f * after) / before);
        continue;
      }
      const dq = t.type === "buy" ? q : t.type === "sell" ? -q : t.type === "transfer" ? t.quantity ?? 0 : 0;
      cur.set(k, (cur.get(k) ?? 0) - dq * f);
    }
  }
  return out;
}

/**
 * Builds the daily value series: shares x close per held security, plus each day's start-of-day flow (share
 * changes at the previous close, minus income paid out). Fails on the first date where a held security has no
 * price. `flat` lists tickers priced at 1 (cash equivalents).
 */
export function portfolioSeries(
  qty: QtyByDate, dates: string[], prices: PriceMap, flat: Set<string>, income: Map<string, number>,
): Res<{ days: Day[] }> {
  const px = (t: string, d: string) => (flat.has(t) ? 1 : priceOn(prices.get(t), d));
  const miss = (t: string, d: string) => (flat.has(t) || prices.get(t)?.size
    ? `no price for ${t} on ${d}` : `no price history for ${t}`);
  const days: Day[] = [];
  for (const [i, d] of dates.entries()) {
    const q = qty.get(d) ?? new Map<string, number>();
    let value = 0;
    for (const [t, n] of q) {
      if (Math.abs(n) < EPS) continue;
      const p = px(t, d);
      if (p === null) return { ok: false, reason: miss(t, d) };
      value += n * p;
    }
    let flow = -(income.get(d) ?? 0);
    if (i > 0) {
      const prev = qty.get(dates[i - 1]!) ?? new Map<string, number>();
      for (const t of new Set([...q.keys(), ...prev.keys()])) {
        const dq = (q.get(t) ?? 0) - (prev.get(t) ?? 0);
        if (Math.abs(dq) < EPS) continue;
        const p = px(t, dates[i - 1]!) ?? px(t, d);
        if (p === null) return { ok: false, reason: miss(t, d) };
        flow += dq * p;
      }
    }
    days.push({ date: d, value, flow });
  }
  return { ok: true, days };
}

/**
 * Splits the transactions into the cash flows of the invested positions (`flows`) and the income part of them
 * (`income`, withdrawals of dividends and interest, positive amounts). `priceAt` values in-kind transfers.
 */
export function externalFlows(
  txns: InvTx[], priceAt: (ticker: string, date: string) => number | null,
): { flows: CashFlow[]; income: CashFlow[]; skipped: number } {
  const flows: CashFlow[] = [];
  const income: CashFlow[] = [];
  let skipped = 0;
  for (const t of txns) {
    if (!t.ticker) continue;
    const q = t.quantity ?? 0;
    if (t.type === "buy" || t.type === "sell") {
      const a = Math.abs(t.amount) || Math.abs(q) * (t.price ?? 0);
      flows.push({ date: t.date, amount: t.type === "buy" ? a : -a });
    } else if (t.type === "cash" && INCOME.test(t.subtype ?? "") && q === 0 && t.amount > 0) {
      flows.push({ date: t.date, amount: -t.amount });
      income.push({ date: t.date, amount: t.amount });
    } else if (q !== 0 && t.type === "transfer" && !isSplit(t)) {
      const p = t.price ?? priceAt(t.ticker, t.date);
      if (p === null) skipped++;
      else flows.push({ date: t.date, amount: q * p });
    }
  }
  return { flows, income, skipped };
}

/** Sums flows by date. */
export function sumByDate(f: CashFlow[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of f) m.set(x.date, (m.get(x.date) ?? 0) + x.amount);
  return m;
}

/**
 * Chains the daily sub-period returns (value over previous value plus the start-of-day flow) into a cumulative
 * return, annualized only when the window spans at least 365 days. Needs at least 30 days.
 */
export function twr(days: Day[]): TwrRes {
  const span = days.length < 2 ? 0 : daysBetween(days[0]!.date, days[days.length - 1]!.date);
  if (span < MIN_DAYS) return { ok: false, reason: `fewer than ${MIN_DAYS} days of data` };
  let g = 1;
  let active = false;
  for (let i = 1; i < days.length; i++) {
    const base = days[i - 1]!.value + days[i]!.flow;
    if (base <= EPS) {
      if (Math.abs(days[i]!.value) <= EPS) continue;
      return { ok: false, reason: `no invested value before ${days[i]!.date}` };
    }
    g *= days[i]!.value / base;
    active = true;
  }
  if (!active) return { ok: false, reason: "no invested value in the window" };
  return { ok: true, cumulative: g - 1, annualized: span >= 365 ? g ** (365 / span) - 1 : null };
}

/**
 * Solves the annualized money-weighted rate for dated flows (negative = money invested, positive = money
 * received, the ending value included). Newton's method from 10%, then bisection. Fails when the flows have
 * one sign only, span under 30 days, or no rate is found.
 */
export function xirr(cf: CashFlow[]): XirrRes {
  const t0 = cf.length ? cf.reduce((m, c) => (c.date < m ? c.date : m), cf[0]!.date) : "";
  const span = cf.length ? daysBetween(t0, cf.reduce((m, c) => (c.date > m ? c.date : m), t0)) : 0;
  if (!cf.some((c) => c.amount < 0) || !cf.some((c) => c.amount > 0)) {
    return { ok: false, reason: "no cash flows to solve for" };
  }
  if (span < MIN_DAYS) return { ok: false, reason: `fewer than ${MIN_DAYS} days of data` };
  const yrs = cf.map((c) => daysBetween(t0, c.date) / 365);
  const npv = (r: number) => cf.reduce((s, c, i) => s + c.amount * (1 + r) ** -yrs[i]!, 0);
  const dnpv = (r: number) => cf.reduce((s, c, i) => s - yrs[i]! * c.amount * (1 + r) ** (-yrs[i]! - 1), 0);
  const tol = 1e-9 * cf.reduce((s, c) => s + Math.abs(c.amount), 0);
  let r = 0.1;
  for (let i = 0; i < 100; i++) {
    const f = npv(r);
    const d = dnpv(r);
    if (!Number.isFinite(f) || !Number.isFinite(d) || d === 0) break;
    const nr = r - f / d;
    if (nr <= -0.999999) break;
    if (Math.abs(nr - r) < 1e-12 && Math.abs(npv(nr)) <= tol) return { ok: true, rate: nr };
    r = nr;
  }
  let lo = -0.999;
  let hi = 10;
  while (npv(lo) * npv(hi) > 0 && hi < 1e6) hi *= 10;
  if (!(npv(lo) * npv(hi) <= 0)) return { ok: false, reason: "the return did not converge" };
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (npv(lo) * npv(mid) <= 0) hi = mid;
    else lo = mid;
  }
  const rate = (lo + hi) / 2;
  return Number.isFinite(rate) && Math.abs(npv(rate)) <= Math.max(tol, 1e-6)
    ? { ok: true, rate } : { ok: false, reason: "the return did not converge" };
}

/**
 * Builds the XIRR flows of a window: the starting value as money invested on `start`, each flow after `start`
 * (contributions invested, withdrawals received) and the ending value received on `end`.
 */
export function windowFlows(flows: CashFlow[], startValue: number, endValue: number, start: string, end: string) {
  const cf: CashFlow[] = [];
  if (startValue > EPS) cf.push({ date: start, amount: -startValue });
  for (const f of flows) if (f.date > start && f.date <= end) cf.push({ date: f.date, amount: -f.amount });
  cf.push({ date: end, amount: endValue });
  return cf;
}

/**
 * Replays the portfolio's dated flows into a benchmark: the starting value and every contribution buy the
 * benchmark at that day's close, every withdrawal sells it. Returns its ending value, TWR and XIRR.
 */
export function benchmarkReplay(
  flows: CashFlow[], startValue: number, start: string, end: string, ticker: string, closes: Map<string, number>,
): Res<{ endValue: number; twr: TwrRes; xirr: XirrRes }> {
  const dates = dateRange(start, end);
  const fl = sumByDate(flows.filter((f) => f.date > start && f.date <= end));
  const px = (d: string) => priceOn(closes, d);
  const qty: QtyByDate = new Map();
  let units = 0;
  for (const d of dates) {
    const p = px(d);
    const a = (d === start ? startValue : 0) + (fl.get(d) ?? 0);
    if (Math.abs(a) > EPS) {
      if (p === null) {
        return { ok: false, reason: closes.size ? `no price for ${ticker} on ${d}` : `no price history for ${ticker}` };
      }
      units += a / p;
      if (units < -EPS) return { ok: false, reason: `withdrawals exceed the ${ticker} replay on ${d}` };
    }
    qty.set(d, new Map([[ticker, units]]));
  }
  const s = portfolioSeries(qty, dates, new Map([[ticker, closes]]), new Set(), new Map());
  if (!s.ok) return s;
  const endValue = s.days[s.days.length - 1]!.value;
  return { ok: true, endValue, twr: twr(s.days), xirr: xirr(windowFlows(flows, startValue, endValue, start, end)) };
}

/** Subtracts two return results, carrying the first failure's reason. */
function diff(a: Res<{ value: number }>, b: Res<{ value: number }>): Res<{ value: number }> {
  if (!a.ok) return a;
  return b.ok ? { ok: true, value: a.value - b.value } : b;
}

/**
 * Computes the YTD, 1Y and all-available performance of a set of holdings against a benchmark ticker.
 * `today` ends every window. Windows starting before the transaction history are unavailable. "All available"
 * starts at the earliest close of any held security; securities priced later join through the late-close rule.
 */
export function performance(inp: {
  hold: HoldQ[]; txns: InvTx[]; prices: PriceMap; bench: string; flat: Set<string>; today: string;
  /** Tickers the price source has no data for. */
  noData?: Set<string>;
}): Record<WindowKey, Perf> {
  const { hold, txns, prices, bench, flat, today, noData } = inp;
  const first = txns.reduce<string | null>((m, t) => (m === null || t.date < m ? t.date : m), null);
  const held = hold.filter((h) => !flat.has(h.ticker) && Math.abs(h.quantity) > EPS);
  const firstPx = held.flatMap((h) => [...(prices.get(h.ticker)?.keys() ?? [])].sort().slice(0, 1)).sort()[0] ?? "";
  const starts: Record<WindowKey, string> = {
    ytd: `${Number(today.slice(0, 4)) - 1}-12-31`,
    "1y": addDays(today, -365),
    all: [first ? addDays(first, -1) : "", firstPx].sort().pop() || today,
  };
  const priceAt = (t: string, d: string) => (flat.has(t) ? 1 : priceOn(prices.get(t), d));
  const total = hold.reduce((s, h) => s + (h.value ?? 0), 0);
  const tv = (r: TwrRes): Res<{ value: number }> => (r.ok ? { ok: true, value: r.cumulative } : r);
  const xv = (r: XirrRes): Res<{ value: number }> => (r.ok ? { ok: true, value: r.rate } : r);
  const out = {} as Record<WindowKey, Perf>;
  for (const k of Object.keys(starts) as WindowKey[]) {
    const start = starts[k];
    const no = (reason: string, excluded: Excluded[] = []): Perf => {
      const r = { ok: false, reason } as const;
      return { start, end: today, twr: r, xirr: r, bTwr: r, bXirr: r, dTwr: r, dXirr: r, excluded, notes: [] };
    };
    const early = hold.length === 0 ? "no holdings"
      : daysBetween(start, today) < MIN_DAYS ? `fewer than ${MIN_DAYS} days of data`
      : first && start < addDays(first, -1) ? `transaction history starts ${first}` : null;
    if (early) {
      out[k] = no(early);
      continue;
    }
    const dates = dateRange(start, today);
    const qty = positionsOverTime(hold, txns, start, today);
    // Sorts each security held in the window: no close in it (excluded), first close after the start (cut), or
    // priced from the start.
    const ex = new Set<string>();
    const cut = new Map<string, string>();
    const seen = new Set([...qty.values()].flatMap((m) => [...m].filter(([, n]) => Math.abs(n) > EPS).map(([t]) => t)));
    for (const t of seen) {
      if (flat.has(t)) continue;
      const f = dates.find((d) => priceOn(prices.get(t), d) !== null);
      if (!f) ex.add(t);
      else if (f > start) cut.set(t, f);
    }
    for (const [d, m] of qty) for (const t of m.keys()) if (ex.has(t) || d < (cut.get(t) ?? "")) m.delete(t);
    const excluded = [...ex].sort().map((t): Excluded => ({
      ticker: t,
      cause: noData?.has(t) ? "no price history" : prices.get(t)?.size ? "no close in the window" : "not fetched",
      share: total > EPS ? hold.filter((h) => h.ticker === t).reduce((s, h) => s + (h.value ?? 0), 0) / total : 0,
    }));
    if (ex.size && [...seen].every((t) => ex.has(t) || flat.has(t))) {
      out[k] = no(`no prices for ${excluded.map((x) => `${x.ticker} (${x.cause})`).join(", ")}`, excluded);
      continue;
    }
    const kept = txns.filter((t) => !t.ticker || !(ex.has(t.ticker) || t.date <= (cut.get(t.ticker) ?? "")));
    const { flows, income, skipped } = externalFlows(kept, priceAt);
    for (const [t, f] of cut) {
      const n = qty.get(f)?.get(t) ?? 0;
      if (Math.abs(n) > EPS) flows.push({ date: f, amount: n * (priceOn(prices.get(t), f) ?? 0) });
    }
    // The benchmark needs only the starting value and the flows, so a later gap in a holding cannot block it.
    const s = portfolioSeries(qty, dates, prices, flat, sumByDate(income));
    const s0 = portfolioSeries(qty, [start], prices, flat, new Map());
    const rep = s0.ok
      ? benchmarkReplay(flows, s0.days[0]!.value, start, today, bench, prices.get(bench) ?? new Map()) : s0;
    const bt: TwrRes = rep.ok ? rep.twr : rep;
    const bx: XirrRes = rep.ok ? rep.xirr : rep;
    const pt: TwrRes = s.ok ? twr(s.days) : s;
    const px: XirrRes = s.ok
      ? xirr(windowFlows(flows, s.days[0]!.value, s.days[s.days.length - 1]!.value, start, today)) : s;
    out[k] = {
      start, end: today, twr: pt, xirr: px, bTwr: bt, bXirr: bx,
      dTwr: diff(tv(pt), tv(bt)), dXirr: diff(xv(px), xv(bx)), excluded,
      notes: [
        ...[...cut].map(([t, f]) => `${t} counts from ${f}, its first close in the window`),
        ...(skipped ? [`${skipped} in-kind transfer(s) without a price left out of the flows`] : []),
        ...(first ? [] : ["no transaction history, so share counts are assumed unchanged"]),
      ],
    };
  }
  return out;
}
