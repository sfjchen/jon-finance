/**
 * Recurring charge detection over ledger rows. Groups expense outflows by `merchant_norm`, classifies the
 * gap between charges as weekly, biweekly, monthly, quarterly, semiannual or yearly, and keeps series whose
 * amounts stay stable. When a merchant's other purchases (usage overages, trials, one-offs) hide a plan, the
 * plan's equal-to-the-cent charges are tried on their own. Pure functions: no database, no clock (callers pass
 * today as an ISO date).
 */
import type { LedgerRow } from "@/lib/analytics/ledger";

export type Cadence = "weekly" | "biweekly" | "monthly" | "quarterly" | "semiannual" | "yearly";

/** Days of ledger history the Recurring page and MCP tool read: 2 renewals of a yearly plan. */
export const HISTORY_DAYS = 760;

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
  /** First charge in the series and the sum of all its charges, positive dollars. */
  firstDate: string;
  total: number;
  categoryId: string | null;
  categoryName: string | null;
  /** True for a fixed-price, monthly-or-slower charge in a subscription-like category: worth a review. */
  sub: boolean;
  /** True when the last charge is older than 1.5 cadences, or the owner cancelled it and nothing charged since. */
  stopped: boolean;
  /** The date the owner marked it cancelled, or null. */
  cancelledOn: string | null;
  /** True when that date is known only to the month (shown as the month). */
  cancelApprox: boolean;
  /** True when a charge posted more than `CANCEL_GRACE_DAYS` after the owner cancelled. */
  chargedAfterCancel: boolean;
}

/** An owner's cancel: the date, and whether it is known only to the month. */
export interface Cancel {
  on: string;
  approx: boolean;
}

/** Days after a cancel in which a charge still counts as made before it (cards post 1-3 days late). */
export const CANCEL_GRACE_DAYS = 3;

const CADENCES: ReadonlyArray<{ name: Cadence; days: number; lo: number; hi: number }> = [
  { name: "weekly", days: 7, lo: 5, hi: 9 },
  { name: "biweekly", days: 14, lo: 12, hi: 16 },
  { name: "monthly", days: 30, lo: 27, hi: 34 },
  { name: "quarterly", days: 91, lo: 84, hi: 98 },
  { name: "semiannual", days: 182, lo: 170, hi: 195 },
  { name: "yearly", days: 365, lo: 350, hi: 380 },
];

/** Category prefixes whose purchases repeat naturally with varying amounts. */
const VARIABLE = ["FOOD_AND_DRINK", "TRANSPORTATION_GAS", "TRANSPORTATION_TAXIS_AND_RIDE_SHARES"];

/**
 * Bills and subscriptions, where a plan among other charges may show only twice (a semiannual premium, a
 * plan after a trial, a car-share membership among trips). Elsewhere 2 equal charges a year apart (2 movie
 * tickets) are chance: a plan needs 3.
 */
const PLANS = ["GENERAL_SERVICES", "RENT_AND_UTILITIES", "LOAN_PAYMENTS", "ENTERTAINMENT_TV_AND_MOVIES",
  "ENTERTAINMENT_MUSIC_AND_AUDIO", "TRAVEL_RENTAL_CARS"];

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

/**
 * Returns a series for one merchant's dated charges (oldest first), or null when they do not form one.
 * Person-to-person payments (a wallet's own balance or a Zelle line) count only when every one is equal to the
 * cent, like rent, so friends paid now and then never form a series.
 */
function classify(m: string, ch: Array<{ d: string; a: number; r: LedgerRow }>, today: string): Series | null {
  if (ch.length < 2) return null;
  const amts = ch.map((c) => c.a);
  const gaps = ch.slice(1).map((c, i) => dayDiff(ch[i].d, c.d));
  const mg = median(gaps);
  const cad = CADENCES.find((c) => mg >= c.lo && mg <= c.hi);
  if (!cad) return null;
  // A gap over 2.5 cadences is a pause (cancelled, then resumed), not a missed beat.
  const fit = gaps.filter((g) => g >= cad.lo && g <= cad.hi).length;
  const pauses = gaps.filter((g) => g > cad.hi * 2.5).length;
  if (fit < (gaps.length - pauses) * 0.8 || fit < Math.min(2, gaps.length)) return null;
  const med = median(amts);
  const last = ch[ch.length - 1];
  const cents = new Set(amts.map((a) => Math.round(a * 100)));
  const near = (tol: number) => amts.every((a) => Math.abs(a - med) <= tol * med);
  const breaks = amts.slice(1).filter((a, i) => Math.abs(a - amts[i]) > 0.15 * amts[i]);
  const step = breaks.length === 1 && amts.every((a, i) => i === 0 || (a / amts[i - 1] >= 0.5 && a / amts[i - 1] <= 2));
  const cat = last.r.category_id ?? "";
  const variable = VARIABLE.some((p) => cat.startsWith(p) || (last.r.category_primary ?? "").startsWith(p));
  const person = ch.some(({ r }) => (/venmo|paypal|cash ?app/i.test(r.institution_name) &&
      r.account_kind === "depository") || /\bzelle\b/i.test(r.raw_description));
  if (variable || person ? cents.size > 1 || (person && ch.length < 3) : !(near(0.15) || step)) return null;
  if (cad.name === "yearly" ? ch.length < 2 || (ch.length === 2 && !near(0.05)) : ch.length < 3) return null;
  const prior = median(amts.slice(0, -1));
  const tail = amts.slice(-3);
  const fixed = tail.every((a) => Math.abs(a - last.a) <= 0.02 * last.a);
  const prim = last.r.category_primary ?? "";
  return {
    merchant: m, cadence: cad.name, days: cad.days, typical: med, lastDate: last.d, lastAmount: last.a,
    next: cad.days >= 30 ? addMonths(last.d, Math.round(cad.days / 30.4375)) : addDays(last.d, cad.days),
    monthly: cad.name === "monthly" ? last.a : (last.a * 30.4375) / cad.days, prior, creep: last.a > prior * 1.1,
    count: ch.length, firstDate: ch[0].d, total: amts.reduce((t, a) => t + a, 0),
    categoryId: last.r.category_primary, categoryName: last.r.category_primary_name,
    sub: fixed && cad.days >= 30 && !BILLS.includes(prim),
    stopped: dayDiff(last.d, today) > cad.days * 1.5, cancelledOn: null, cancelApprox: false,
    chargedAfterCancel: false,
  };
}

/**
 * Detects recurring series among expense outflows: 3+ charges (2 for yearly) whose gaps fit one cadence and
 * whose amounts sit within 15% of the median, or step once by up to 2x. Groceries, restaurants, gas, rideshare
 * and person-to-person payments count only when every charge is equal to the cent. When a merchant's charges
 * as a whole fail, each amount charged 3+ times to the cent (2+ for bills and subscriptions) is tried alone and the plan charged
 * most recently wins, which finds a plan among usage overages, trials and one-offs; food, gas and rideshare skip
 * this so a usual coffee order is not a subscription. Gaps over 2.5 cadences are pauses and do not break a
 * series. Same-day charges per merchant are summed. `cancels` maps a merchant key to the owner's cancel of
 * it: that series counts as stopped unless a charge posted after the cancel (and its grace days), which flags it.
 * Returns series sorted by monthly cost, biggest first.
 */
export function detectRecurring(
  rows: LedgerRow[], today: string, cancels: ReadonlyMap<string, Cancel> = new Map(),
): Series[] {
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
    const cat = ch[ch.length - 1].r.category_id ?? "";
    const counts = new Map<number, number>();
    for (const c of ch) counts.set(Math.round(c.a * 100), (counts.get(Math.round(c.a * 100)) ?? 0) + 1);
    const s = classify(m, ch, today) ?? (VARIABLE.some((p) => cat.startsWith(p)) ? [] : [...counts]
      .filter(([, k]) => k >= (PLANS.some((p) => cat.startsWith(p)) ? 2 : 3) && k < ch.length)
      .map(([c]) => classify(m, ch.filter((x) => Math.round(x.a * 100) === c), today))
      .filter((x): x is Series => x !== null)
      .sort((a, b) => b.lastDate.localeCompare(a.lastDate) || b.count - a.count))[0];
    if (!s) continue;
    const c = cancels.get(m);
    if (c) {
      s.cancelledOn = c.on;
      s.cancelApprox = c.approx;
      s.chargedAfterCancel = dayDiff(c.on, s.lastDate) > CANCEL_GRACE_DAYS;
      s.stopped ||= !s.chargedAfterCancel;
    }
    out.push(s);
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}
