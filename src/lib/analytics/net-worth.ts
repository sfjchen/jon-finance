/**
 * Pure net-worth math for the Net worth page: date helpers, balance changes over a history series, the
 * per-account breakdown, the cash / invested / owed split and emergency-fund months. No DB access and no
 * clock reads, so "today" is always passed in as a YYYY-MM-DD string.
 */

export interface NwPoint {
  as_of: string;
  assets: number;
  liabilities: number;
  net: number;
}

export interface NwAccount {
  id: string;
  name: string;
  institution_name: string;
  kind: "depository" | "credit" | "investment" | "loan" | "other";
  current_balance: number | null;
}

export interface BreakdownRow {
  id: string;
  name: string;
  institution: string;
  kind: NwAccount["kind"];
  /** Balance as a positive number, whichever side of the sheet the account is on. */
  balance: number;
  debt: boolean;
  /** Share of its own side: assets over total assets, debts over total owed. */
  share: number;
}

export interface Buckets {
  cash: number;
  invested: number;
  other: number;
  owed: number;
  assets: number;
  net: number;
}

export interface EssentialRow {
  posted_date: string;
  net: number;
  category_kind: string | null;
  category_bucket: string | null;
}

/** Returns the ISO date `n` days after `iso` (negative `n` goes back). */
export function shiftDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Returns the whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/**
 * Returns `current` minus the net worth on the last history point at or before `days` days ago, or
 * null when the history does not reach back that far.
 */
export function changeSince(series: NwPoint[], current: number, today: string, days: number): number | null {
  const cutoff = shiftDays(today, -days);
  let base: NwPoint | null = null;
  for (const p of series) if (p.as_of <= cutoff && (!base || p.as_of > base.as_of)) base = p;
  return base ? current - base.net : null;
}

/** Returns each account as a positive balance with its share of its own side (assets or debts), largest first. */
export function breakdown(accts: NwAccount[]): BreakdownRow[] {
  const rows = accts.map((a) => ({
    id: a.id, name: a.name, institution: a.institution_name, kind: a.kind,
    balance: Number(a.current_balance ?? 0), debt: a.kind === "credit" || a.kind === "loan", share: 0,
  }));
  for (const debt of [false, true]) {
    const total = rows.filter((r) => r.debt === debt).reduce((s, r) => s + r.balance, 0);
    for (const r of rows) if (r.debt === debt) r.share = total > 0 ? r.balance / total : 0;
  }
  return rows.sort((a, b) => Number(a.debt) - Number(b.debt) || b.balance - a.balance);
}

/** Splits the accounts into cash, invested, other assets and money owed, with total assets and net worth. */
export function buckets(accts: NwAccount[]): Buckets {
  const b: Buckets = { cash: 0, invested: 0, other: 0, owed: 0, assets: 0, net: 0 };
  for (const a of accts) {
    const v = Number(a.current_balance ?? 0);
    if (a.kind === "depository") b.cash += v;
    else if (a.kind === "investment") b.invested += v;
    else if (a.kind === "other") b.other += v;
    else b.owed += v;
  }
  b.assets = b.cash + b.invested + b.other;
  b.net = b.assets - b.owed;
  return b;
}

/**
 * Returns the average monthly essential spend over the 3 full calendar months before the month of `today`,
 * from expense rows in the "need" bucket (summing `net`, so reimbursements reduce it), and the window used.
 */
export function essentialMonthly(rows: EssentialRow[], today: string): { avg: number; start: string; end: string } {
  const [y, m] = today.split("-").map(Number) as [number, number];
  const first = (back: number) => new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 10);
  const start = first(3);
  const end = first(0);
  let sum = 0;
  for (const r of rows) {
    const live = r.posted_date >= start && r.posted_date < end;
    if (live && r.category_kind === "expense" && r.category_bucket === "need") sum -= r.net;
  }
  return { avg: sum / 3, start, end };
}

/** Returns months of essential spend that `cash` covers, or null when there is no essential spend to divide by. */
export function emergencyMonths(cash: number, avgEssential: number): number | null {
  return avgEssential > 0 ? cash / avgEssential : null;
}
