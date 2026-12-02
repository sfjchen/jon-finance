/**
 * Recurring charge detection over ledger rows. Groups expense outflows by `merchant_norm`, classifies the
 * gap between charges as weekly, biweekly, monthly, quarterly or yearly, and keeps series whose amounts stay
 * stable. Pure functions: no database, no clock (callers pass today as an ISO date).
 */
import type { LedgerRow } from "@/lib/analytics/ledger";

export type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly";

export interface Series {
  merchant: string;
  cadence: Cadence;
  /** Nominal days between charges. */
  days: number;
  /** Median charge, positive dollars. */
  typical: number;
  lastDate: string;
  lastAmount: number;
  /** Last charge date plus one cadence (calendar months for monthly and slower). */
  next: string;
  /** Latest charge scaled to a month. */
  monthly: number;
  /** Median of the charges before the latest, used to judge price creep. */
  prior: number;
  /** True when the latest charge is more than 10% above the earlier median. */
  creep: boolean;
  count: number;
  categoryId: string | null;
  categoryName: string | null;
  /** True for a fixed-price, monthly-or-slower charge in a subscription-like category: worth a review. */
  sub: boolean;
  /** True when the last charge is older than 1.5 cadences. */
  stopped: boolean;
}

const CADENCES: ReadonlyArray<{ name: Cadence; days: number; lo: number; hi: number }> = [
  { name: "weekly", days: 7, lo: 5, hi: 9 },
  { name: "biweekly", days: 14, lo: 12, hi: 16 },
  { name: "monthly", days: 30, lo: 27, hi: 34 },
  { name: "quarterly", days: 91, lo: 84, hi: 98 },
  { name: "yearly", days: 365, lo: 350, hi: 380 },
];

/** Category prefixes whose purchases repeat naturally with varying amounts. */
const VARIABLE = ["FOOD_AND_DRINK", "TRANSPORTATION_GAS", "TRANSPORTATION_TAXIS_AND_RIDE_SHARES"];

/** Primary categories that are fixed bills rather than subscriptions to second-guess. */
const BILLS = ["RENT_AND_UTILITIES", "LOAN_PAYMENTS", "MEDICAL", "GOVERNMENT_AND_NON_PROFIT", "BANK_FEES"];

/** Returns the whole days from ISO date `a` to ISO date `b`. */
export function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000);
}

/** Returns the ISO date `n` days after ISO date `d`. */
export function addDays(d: string, n: number): string {
  return new Date(Date.parse(d + "T00:00:00Z") + n * 86_400_000).toISOString().slice(0, 10);
}

/** Returns ISO date `d` moved forward `k` calendar months, clamping the day to the target month's length. */
function addMonths(d: string, k: number): string {
  const t = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1 + k, 1));
  const end = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(Number(d.slice(8)), end));
  return t.toISOString().slice(0, 10);
}

/** Returns the median of a non-empty list. */
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Returns true for a settled expense outflow: the rows recurring and check logic look at. */
export function isOutflow(r: LedgerRow): boolean {
  return (r.category_kind === "expense" || r.category_kind === null) && r.net < 0 && r.merchant_norm !== "";
}

/** Returns the transactions-page link that lists every row of one merchant. */
export function merchantHref(merchant: string): string {
  return `/transactions?merchant=${encodeURIComponent(merchant)}`;
}

/** Returns a series for one merchant's dated charges (oldest first), or null when they do not form one. */
function classify(m: string, ch: Array<{ d: string; a: number; r: LedgerRow }>, today: string): Series | null {
  if (ch.length < 2) return null;
  const amts = ch.map((c) => c.a);
  const gaps = ch.slice(1).map((c, i) => dayDiff(ch[i].d, c.d));
  const mg = median(gaps);
  const cad = CADENCES.find((c) => mg >= c.lo && mg <= c.hi);
  if (!cad || gaps.filter((g) => g >= cad.lo && g <= cad.hi).length < gaps.length * 0.8) return null;
  const med = median(amts);
  const last = ch[ch.length - 1];
  const cents = new Set(amts.map((a) => Math.round(a * 100)));
  const near = (tol: number) => amts.every((a) => Math.abs(a - med) <= tol * med);
  const breaks = amts.slice(1).filter((a, i) => Math.abs(a - amts[i]) > 0.15 * amts[i]);
  const step = breaks.length === 1 && amts.every((a, i) => i === 0 || (a / amts[i - 1] >= 0.5 && a / amts[i - 1] <= 2));
  const cat = last.r.category_id ?? "";
  const variable = VARIABLE.some((p) => cat.startsWith(p) || (last.r.category_primary ?? "").startsWith(p));
  if (variable ? cents.size > 1 : !(near(0.15) || step)) return null;
  if (cad.name === "yearly" ? ch.length < 2 || (ch.length === 2 && !near(0.05)) : ch.length < 3) return null;
  const prior = median(amts.slice(0, -1));
  const tail = amts.slice(-3);
  const fixed = tail.every((a) => Math.abs(a - last.a) <= 0.02 * last.a);
  const prim = last.r.category_primary ?? "";
  return {
    merchant: m, cadence: cad.name, days: cad.days, typical: med, lastDate: last.d, lastAmount: last.a,
    next: cad.days >= 30 ? addMonths(last.d, Math.round(cad.days / 30.4375)) : addDays(last.d, cad.days),
    monthly: cad.name === "monthly" ? last.a : (last.a * 30.4375) / cad.days, prior, creep: last.a > prior * 1.1,
    count: ch.length, categoryId: last.r.category_primary, categoryName: last.r.category_primary_name,
    sub: fixed && cad.days >= 30 && !BILLS.includes(prim),
    stopped: dayDiff(last.d, today) > cad.days * 1.5,
  };
}

/**
 * Detects recurring series among expense outflows: 3+ charges (2 for yearly) whose gaps fit one cadence and
 * whose amounts sit within 15% of the median, or step once by up to 2x. Groceries, restaurants, gas and
 * rideshare count only when every charge is equal to the cent. Same-day charges per merchant are summed.
 * Returns series sorted by monthly cost, biggest first.
 */
export function detectRecurring(rows: LedgerRow[], today: string): Series[] {
  const by = new Map<string, Map<string, { a: number; r: LedgerRow }>>();
  for (const r of rows) {
    if (!isOutflow(r)) continue;
    const days = by.get(r.merchant_norm) ?? new Map<string, { a: number; r: LedgerRow }>();
    days.set(r.posted_date, { a: (days.get(r.posted_date)?.a ?? 0) - r.net, r });
    by.set(r.merchant_norm, days);
  }
  const out: Series[] = [];
  for (const [m, days] of by) {
    const ch = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([d, v]) => ({ d, a: v.a, r: v.r }));
    const s = classify(m, ch, today);
    if (s) out.push(s);
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}
