/**
 * Per-ticker statistics for the stock page, from stored daily closes alone: trailing returns (1D, 1M, YTD, 1Y)
 * next to the benchmark's, the position in the 52-week range, the deepest and the current drawdown, annualized
 * volatility, and beta and correlation against the benchmark over the last year. Pure functions, no I/O.
 *
 * Closes are split-adjusted and not dividend-adjusted (see `pipeline/prices.ts`), so every return here is a price
 * return. A stat that lacks the data it needs is null, never a guess.
 */
import { addDays } from "@/lib/analytics/returns";

/** Ascending [date, close] pairs. */
export type Closes = Array<[string, number]>;

export type Stance = "long" | "short" | "watch" | "hold";

/** One row of `stock_notes`: a thesis or journal entry on a ticker, or portfolio-wide context when ticker is null. */
export interface Note {
  id: string;
  ticker: string | null;
  stance: Stance | null;
  title: string;
  body: string;
  source: string | null;
  as_of: string;
}

export interface Stats {
  last: { date: string; close: number } | null;
  ret: Record<"d1" | "m1" | "ytd" | "y1", number | null>;
  bench: Record<"d1" | "m1" | "ytd" | "y1", number | null>;
  hi52: number | null;
  lo52: number | null;
  /** 0 at the 52-week low, 1 at the high. */
  rangePos: number | null;
  /** Deepest peak-to-trough fall over the last year, as a negative fraction. */
  maxDD: number | null;
  /** Fall from the 1-year peak to the last close. */
  curDD: number | null;
  /** Annualized standard deviation of daily returns over the last year. */
  vol: number | null;
  beta: number | null;
  corr: number | null;
}

/** Days of history a stat needs before it is shown, so a 3-week-old IPO gets no "1Y" volatility. */
const MIN_DAYS = 20;

/** Returns the last close on or before `d`, or null when there is none within 7 days. */
function closeOn(c: Closes, d: string): number | null {
  let lo = 0;
  let hi = c.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c[mid]![0] <= d) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at >= 0 && c[at]![0] >= addDays(d, -7) ? c[at]![1] : null;
}

/** Returns the trailing returns of a series ending at its last close. */
function trailing(c: Closes): Stats["ret"] {
  const n = c.length;
  if (n === 0) return { d1: null, m1: null, ytd: null, y1: null };
  const [end, last] = c[n - 1]!;
  const from = (d: string) => {
    const p = c[0]![0] <= d ? closeOn(c, d) : null;
    return p ? last / p - 1 : null;
  };
  return {
    d1: n > 1 ? last / c[n - 2]![1] - 1 : null,
    m1: from(addDays(end, -30)),
    ytd: from(addDays(`${end.slice(0, 4)}-01-01`, -1)),
    y1: from(addDays(end, -365)),
  };
}

/** Returns the mean of a list. */
const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;

/** Computes every stat for `c` against the benchmark closes `b` (both ascending). */
export function stockStats(c: Closes, b: Closes): Stats {
  const n = c.length;
  const out: Stats = {
    last: n ? { date: c[n - 1]![0], close: c[n - 1]![1] } : null,
    ret: trailing(c), bench: trailing(b),
    hi52: null, lo52: null, rangePos: null, maxDD: null, curDD: null, vol: null, beta: null, corr: null,
  };
  if (!out.last) return out;
  const yr = c.filter(([d]) => d > addDays(out.last!.date, -365));
  if (yr.length < MIN_DAYS) return out;

  const px = yr.map(([, p]) => p);
  out.hi52 = Math.max(...px);
  out.lo52 = Math.min(...px);
  out.rangePos = out.hi52 > out.lo52 ? (out.last.close - out.lo52) / (out.hi52 - out.lo52) : null;
  let peak = px[0]!;
  let dd = 0;
  for (const p of px) {
    peak = Math.max(peak, p);
    dd = Math.min(dd, p / peak - 1);
  }
  out.maxDD = dd;
  out.curDD = out.last.close / out.hi52 - 1;

  const r = yr.slice(1).map(([, p], i) => p / yr[i]![1] - 1);
  const mr = mean(r);
  const varR = r.reduce((s, v) => s + (v - mr) ** 2, 0) / (r.length - 1);
  out.vol = Math.sqrt(varR * 252);

  // Beta and correlation pair the stock's and the benchmark's returns over the same consecutive trading days.
  const bm = new Map(b);
  const pairs: Array<[number, number]> = [];
  for (let i = 1; i < yr.length; i++) {
    const [d0, p0] = yr[i - 1]!;
    const [d1, p1] = yr[i]!;
    const q0 = bm.get(d0);
    const q1 = bm.get(d1);
    if (q0 && q1) pairs.push([p1 / p0 - 1, q1 / q0 - 1]);
  }
  if (pairs.length >= MIN_DAYS) {
    const ms = mean(pairs.map(([s]) => s));
    const mb = mean(pairs.map(([, v]) => v));
    let cov = 0;
    let vs = 0;
    let vb = 0;
    for (const [s, v] of pairs) {
      cov += (s - ms) * (v - mb);
      vs += (s - ms) ** 2;
      vb += (v - mb) ** 2;
    }
    out.beta = vb > 0 ? cov / vb : null;
    out.corr = vb > 0 && vs > 0 ? cov / Math.sqrt(vs * vb) : null;
  }
  return out;
}

/** One buy or sell marker for the price chart: the day, the side and the shares. */
export interface Trade {
  date: string;
  side: "buy" | "sell";
  quantity: number;
  price: number | null;
}

/**
 * Merges the stock's and the benchmark's closes from `start` into chart points, with the benchmark rebased to the
 * stock's first close so the 2 lines start together, and trades attached to the nearest trading day on or after
 * their date.
 */
export function chartSeries(c: Closes, b: Closes, start: string, trades: Trade[]) {
  const win = c.filter(([d]) => d >= start);
  if (win.length === 0) return [];
  const bm = new Map(b);
  const base = win[0]![1];
  const bBase = closeOn(b, win[0]![0]);
  const pending = trades.filter((t) => t.date >= win[0]![0]).sort((x, y) => x.date.localeCompare(y.date));
  let k = 0;
  return win.map(([date, close]) => {
    const q = bm.get(date);
    const here: Trade[] = [];
    while (k < pending.length && pending[k]!.date <= date) here.push(pending[k++]!);
    return {
      date, close,
      bench: q && bBase ? (q / bBase) * base : null,
      buy: here.some((t) => t.side === "buy") ? close : null,
      sell: here.some((t) => t.side === "sell") ? close : null,
      trades: here,
    };
  });
}
