/**
 * Pure cash-flow math for the Cash flow page: month totals, the category breakdown with its drift flag,
 * the 12-month trend, the 50/30/20 split and the largest purchases. Every function sums `net` (the amount
 * net of confirmed reimbursements). Spending is `-net` over expense rows, so a refund reduces it, and
 * income is the positive `net` over income rows. No database and no `server-only`, so scripts can run it.
 */
import type { LedgerRow } from "./ledger";

export type CfRow = Pick<
  LedgerRow,
  "id" | "posted_date" | "net" | "merchant_norm" | "account_name" | "category_id" | "category_name"
  | "category_primary" | "category_primary_name" | "category_kind" | "category_bucket" | "category_color"
>;

export interface CatLine {
  /** Category id, null for uncategorized rows. */
  id: string | null;
  name: string;
  color: string | null;
  amount: number;
  /** Average monthly spending over the 3 months before the selected one. */
  avg3: number;
  change: number;
  /** Change as a fraction of `avg3`, null when `avg3` is 0. */
  pct: number | null;
  /** True when the change exceeds 25% of the average and $25. */
  flag: boolean;
  /** Fraction of the month's total spending. */
  share: number;
  /** Detailed categories, empty when the primary has no detail rows. */
  kids: CatLine[];
}

export interface TrendMonth {
  month: string;
  income: number;
  spending: number;
  /** Spending per primary category id (or "other"). */
  by: Record<string, number>;
}

export interface Trend {
  months: TrendMonth[];
  cats: Array<{ id: string; name: string; color: string }>;
}

export interface Bucket {
  key: "needs" | "wants" | "saved";
  label: string;
  amount: number;
  /** Fraction of income, null when income is 0. */
  share: number | null;
  target: number;
}

export const DRIFT_PCT = 0.25;
export const DRIFT_USD = 25;
export const TARGETS = { needs: 0.5, wants: 0.3, saved: 0.2 } as const;

/** Returns the month `n` months after `m` (YYYY-MM), n may be negative. */
export function shiftMonth(m: string, n: number): string {
  const [y, mo] = m.split("-").map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

/** Returns the spending a row contributes: `-net` for an expense row, else 0. */
export function spendOf(r: CfRow): number {
  return r.category_kind === "expense" ? -r.net : 0;
}

/** Returns the income a row contributes: positive `net` on an income row, else 0. */
export function incomeOf(r: CfRow): number {
  return r.category_kind === "income" && r.net > 0 ? r.net : 0;
}

/**
 * Sums income and spending for month `m` and derives net and the savings rate (null without income). `otherIn`
 * is money that arrived but is not income: transfers in from other people's accounts, cash and check deposits,
 * and repayments not yet linked to a purchase (own-account transfers are already out of the ledger).
 */
export function monthTotals(rows: CfRow[], m: string) {
  let income = 0, spending = 0, otherIn = 0;
  for (const r of rows) {
    if (r.posted_date.slice(0, 7) !== m) continue;
    income += incomeOf(r);
    spending += spendOf(r);
    if (r.category_primary === "TRANSFER_IN" && r.net > 0) otherIn += r.net;
  }
  const net = income - spending;
  return { income, spending, net, rate: income > 0 ? net / income : null, otherIn };
}

/**
 * Completes a line's change, percent, flag and share from its month amount and its sum over the `n` prior months
 * that have data. Only increases are flagged: spending less than usual needs no attention.
 */
function finish(l: CatLine, sum3: number, n: number, total: number): CatLine {
  const avg3 = sum3 / n, change = l.amount - avg3;
  const flag = change > DRIFT_USD && change > DRIFT_PCT * avg3;
  return { ...l, avg3, change, pct: avg3 > 0 ? change / avg3 : null, flag, share: total > 0 ? l.amount / total : 0 };
}

/**
 * Groups month `m` spending by primary category with detailed children, each compared against the
 * average of the 3 months before it, counting only months on or after the first row (so 1 month of history
 * averages over 1, not 3). Lines are sorted by amount, largest first.
 */
export function breakdown(rows: CfRow[], m: string): { lines: CatLine[]; total: number } {
  const first = rows.reduce((a, r) => (r.posted_date < a ? r.posted_date : a), "9999").slice(0, 7);
  const prev = new Set([1, 2, 3].map((i) => shiftMonth(m, -i)).filter((x) => x >= first));
  const n = Math.max(1, prev.size);
  type Acc = { id: string | null; name: string; color: string | null; cur: number; old: number };
  const prim = new Map<string, Acc & { kids: Map<string, Acc> }>();
  let total = 0;
  for (const r of rows) {
    const rm = r.posted_date.slice(0, 7), s = spendOf(r);
    const isCur = rm === m;
    if (r.category_kind !== "expense" || !(isCur || prev.has(rm))) continue;
    const pid = r.category_primary ?? "none", cid = r.category_id ?? "none";
    const p = prim.get(pid) ?? {
      id: r.category_primary, name: r.category_primary_name ?? "Uncategorized", color: r.category_color,
      cur: 0, old: 0, kids: new Map<string, Acc>(),
    };
    const k = p.kids.get(cid) ?? {
      id: r.category_id, name: r.category_name ?? "Uncategorized", color: r.category_color, cur: 0, old: 0,
    };
    for (const a of [p, k]) a[isCur ? "cur" : "old"] += s;
    if (isCur) total += s;
    p.kids.set(cid, k);
    prim.set(pid, p);
  }
  const line = (a: Acc, kids: CatLine[]): CatLine => finish(
    {
      id: a.id, name: a.name, color: a.color, amount: a.cur, avg3: 0, change: 0, pct: null, flag: false,
      share: 0, kids,
    },
    a.old, n, total,
  );
  const lines = [...prim.values()].map((p) => {
    const kids = [...p.kids.values()];
    const detailed = kids.some((k) => k.id !== p.id);
    return line(p, detailed ? kids.map((k) => line(k, [])).sort((a, b) => b.amount - a.amount) : []);
  });
  return { lines: lines.sort((a, b) => b.amount - a.amount), total };
}

/**
 * Builds `n` months of income and spending ending at `end`, with spending split across the `top` primary
 * categories by total (the rest go to "other"). Months without rows are zeros.
 */
export function trend(rows: CfRow[], end: string, n = 12, top = 6): Trend {
  const months = Array.from({ length: n }, (_, i) => shiftMonth(end, i - n + 1));
  const idx = new Map(months.map((m, i) => [m, i]));
  const out: TrendMonth[] = months.map((month) => ({ month, income: 0, spending: 0, by: {} }));
  const info = new Map<string, { id: string; name: string; color: string; total: number }>();
  for (const r of rows) {
    const i = idx.get(r.posted_date.slice(0, 7));
    if (i === undefined) continue;
    out[i].income += incomeOf(r);
    const s = spendOf(r);
    if (r.category_kind !== "expense") continue;
    out[i].spending += s;
    const id = r.category_primary ?? "none";
    const c = info.get(id) ?? {
      id, name: r.category_primary_name ?? "Uncategorized", color: r.category_color ?? "#BBBBBB", total: 0,
    };
    c.total += s;
    info.set(id, c);
    out[i].by[id] = (out[i].by[id] ?? 0) + s;
  }
  const cats = [...info.values()].sort((a, b) => b.total - a.total).slice(0, top);
  const keep = new Set(cats.map((c) => c.id));
  for (const t of out) {
    for (const [id, v] of Object.entries(t.by)) {
      if (keep.has(id)) continue;
      t.by.other = (t.by.other ?? 0) + v;
      delete t.by[id];
    }
  }
  if (out.some((t) => t.by.other !== undefined)) cats.push({ id: "other", name: "Other", color: "#BBBBBB", total: 0 });
  return { months: out, cats: cats.map(({ id, name, color }) => ({ id, name, color })) };
}

/**
 * Splits month `m` into needs, wants and saved against the 50/30/20 targets. Needs and wants come from
 * the category bucket of expense rows, saved is income minus all spending, and `other` is spending with no
 * need or want bucket.
 */
export function fiftyThirtyTwenty(rows: CfRow[], m: string) {
  const { income, spending } = monthTotals(rows, m);
  let needs = 0, wants = 0;
  for (const r of rows) {
    if (r.posted_date.slice(0, 7) !== m) continue;
    if (r.category_bucket === "need") needs += spendOf(r);
    else if (r.category_bucket === "want") wants += spendOf(r);
  }
  const amounts = { needs, wants, saved: income - spending };
  const labels = { needs: "Needs", wants: "Wants", saved: "Saved" } as const;
  const buckets: Bucket[] = (["needs", "wants", "saved"] as const).map((key) => ({
    key, label: labels[key], amount: amounts[key], share: income > 0 ? amounts[key] / income : null,
    target: TARGETS[key],
  }));
  return { income, buckets, other: spending - needs - wants };
}

/** Returns the `n` largest expense rows of month `m` by `-net`, largest first. */
export function largest(rows: CfRow[], m: string, n = 8): CfRow[] {
  return rows
    .filter((r) => r.posted_date.slice(0, 7) === m && spendOf(r) > 0)
    .sort((a, b) => spendOf(b) - spendOf(a))
    .slice(0, n);
}
