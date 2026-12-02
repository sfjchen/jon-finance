/**
 * Pure investment math for the Investments page: Roth detection, the latest holdings snapshot per account,
 * positions joined to securities, portfolio totals with unrealized gain, allocation by asset class and the
 * single-position concentration flag. No DB access.
 */

export interface SecIn {
  id: string;
  ticker: string | null;
  name: string | null;
  type: string | null;
  asset_class: string | null;
  close_price: number | null;
  is_cash_equivalent: boolean;
}

export interface HoldIn {
  account_id: string;
  security_id: string;
  as_of: string;
  quantity: number;
  cost_basis: number | null;
  institution_price: number | null;
  institution_value: number | null;
}

export interface Position {
  security_id: string;
  ticker: string;
  name: string;
  assetClass: string;
  cash: boolean;
  quantity: number;
  price: number | null;
  value: number;
  /** Total cost basis, null unless every holding of the security has one. */
  cost: number | null;
  gain: number | null;
  share: number;
}

export interface Totals {
  value: number;
  /** Cost basis of the positions that have one. */
  cost: number;
  /** Unrealized gain on those same positions, null when none has a cost basis. */
  gain: number | null;
  gainPct: number | null;
}

export interface Slice {
  label: string;
  value: number;
  share: number;
}

export const CONCENTRATION_LIMIT = 0.1;

/** Returns true when the account is a Roth: its subtype or name contains "roth" or "ira". */
export function isRoth(a: { subtype: string | null; name: string }): boolean {
  return /roth|ira/i.test(`${a.subtype ?? ""} ${a.name}`);
}

/** Keeps, for each account, only the holdings rows on that account's most recent snapshot date. */
export function latestHoldings(rows: HoldIn[]): HoldIn[] {
  const last = new Map<string, string>();
  for (const r of rows) if (r.as_of > (last.get(r.account_id) ?? "")) last.set(r.account_id, r.as_of);
  return rows.filter((r) => r.as_of === last.get(r.account_id));
}

/** Merges holdings across accounts into one position per security, valued and sized against the whole set. */
export function buildPositions(rows: HoldIn[], secs: Map<string, SecIn>): Position[] {
  const by = new Map<string, Position>();
  for (const r of rows) {
    const s = secs.get(r.security_id);
    const price = r.institution_price ?? s?.close_price ?? null;
    const value = r.institution_value ?? (price === null ? 0 : r.quantity * price);
    // One position per ticker: Plaid and the CSV importer can each create a securities row for the same symbol.
    const key = s?.ticker ? `t:${s.ticker}` : r.security_id;
    const cur = by.get(key);
    if (!cur) {
      by.set(key, {
        security_id: r.security_id, ticker: s?.ticker ?? "", name: s?.name ?? "Unknown security",
        assetClass: s?.asset_class ?? s?.type ?? "other", cash: !!s?.is_cash_equivalent || s?.asset_class === "cash",
        quantity: r.quantity, price, value, cost: r.cost_basis, gain: null, share: 0,
      });
    } else {
      cur.quantity += r.quantity;
      cur.value += value;
      cur.cost = cur.cost === null || r.cost_basis === null ? null : cur.cost + r.cost_basis;
      cur.price = cur.price ?? price;
    }
  }
  const list = [...by.values()];
  const total = list.reduce((s, p) => s + p.value, 0);
  for (const p of list) {
    p.gain = p.cost === null ? null : p.value - p.cost;
    p.share = total > 0 ? p.value / total : 0;
  }
  return list.sort((a, b) => b.value - a.value);
}

/** Returns the portfolio value and the unrealized gain over the positions that have a cost basis. */
export function totals(pos: Position[]): Totals {
  const known = pos.filter((p) => p.cost !== null);
  const cost = known.reduce((s, p) => s + (p.cost ?? 0), 0);
  const gain = known.length ? known.reduce((s, p) => s + (p.gain ?? 0), 0) : null;
  return {
    value: pos.reduce((s, p) => s + p.value, 0), cost, gain, gainPct: gain !== null && cost > 0 ? gain / cost : null,
  };
}

/** Groups position value by asset class (falling back to security type, then "other"), largest first. */
export function allocation(pos: Position[]): Slice[] {
  const by = new Map<string, number>();
  for (const p of pos) by.set(p.assetClass, (by.get(p.assetClass) ?? 0) + p.value);
  const total = [...by.values()].reduce((s, v) => s + v, 0);
  return [...by.entries()].map(([label, value]) => ({ label, value, share: total > 0 ? value / total : 0 }))
    .sort((a, b) => b.value - a.value);
}

/** Returns the non-cash positions larger than `limit` of the portfolio. */
export function concentrated(pos: Position[], limit = CONCENTRATION_LIMIT): Position[] {
  return pos.filter((p) => !p.cash && p.share > limit);
}
