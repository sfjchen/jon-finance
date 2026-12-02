/**
 * Credit-card analytics for the Cards page. Interprets the `cards.reward_program` JSON (flat, fixed,
 * rotating quarterly, auto-top-category), maps ledger categories to reward keys in one table, builds the
 * which-card matrix, totals the reward leak (rewards earned on the card used vs the best card) and derives
 * utilization and due-date flags. Pure functions: no DB, no clock reads.
 */
import { daysBetween } from "@/lib/analytics/net-worth";

export type Program =
  | { type: "flat"; base: number; excluded: string[] }
  | { type: "fixed"; base: number; rates: Record<string, number> }
  | { type: "rotating"; base: number; bonus: number; cap: number; calendar: Record<string, string[]> }
  | { type: "auto_top_category"; tiers: number[]; categories: string[] };

export interface RewardCard {
  id: string;
  name: string;
  program: Program;
}

export interface Purchase {
  date: string;
  /** Positive dollars spent, net of reimbursements. */
  amount: number;
  /** Reward keys the purchase qualifies for, most specific first. Empty means "everything else". */
  keys: string[];
  /** The reward card paid with, or null for a debit card, cash or an unlinked credit account. */
  card_id: string | null;
  merchant: string;
}

export interface LedgerLike {
  posted_date: string;
  net: number;
  category_id: string | null;
  category_primary: string | null;
  category_kind: string | null;
  account_kind: string;
  card_id: string | null;
  merchant_norm: string;
}

/** Per card, the rank (0 = top) of each eligible category by spend, for the auto-top-category program. */
export type Ranks = Map<string, Map<string, number>>;

export interface MatrixRow {
  key: string;
  label: string;
  spend: number;
  /** Spend-weighted reward rate per card id. */
  rates: Record<string, number>;
  best: string;
}

export interface LeakMerchant {
  merchant: string;
  leak: number;
  spend: number;
  n: number;
}

export interface Leak {
  earned: number;
  best: number;
  leak: number;
  merchants: LeakMerchant[];
}

export const UTIL_FLAG = 0.3;
export const DUE_SOON_DAYS = 7;

/** Reward keys by Plaid category id (a detailed id wins over its primary). An empty list earns the base rate only. */
export const CATEGORY_KEYS: Record<string, string[]> = {
  FOOD_AND_DRINK: ["dining"],
  FOOD_AND_DRINK_GROCERIES: ["grocery"],
  FOOD_AND_DRINK_BEER_WINE_AND_LIQUOR: [],
  FOOD_AND_DRINK_VENDING_MACHINES: [],
  TRANSPORTATION: ["transportation"],
  TRANSPORTATION_GAS: ["gas", "transportation"],
  TRANSPORTATION_PARKING: ["transit", "transportation"],
  TRANSPORTATION_TOLLS: ["transit", "transportation"],
  TRANSPORTATION_PUBLIC_TRANSIT: ["transit", "transportation"],
  TRANSPORTATION_TAXIS_AND_RIDE_SHARES: ["transit", "transportation"],
  TRANSPORTATION_BIKES_AND_SCOOTERS: ["transit", "transportation"],
  TRAVEL: ["travel"],
  ENTERTAINMENT: ["entertainment"],
  ENTERTAINMENT_TV_AND_MOVIES: ["streaming", "entertainment"],
  ENTERTAINMENT_MUSIC_AND_AUDIO: ["streaming", "entertainment"],
  ENTERTAINMENT_CASINOS_AND_GAMBLING: [],
  MEDICAL_PHARMACIES_AND_SUPPLEMENTS: ["drugstore", "health_beauty"],
  PERSONAL_CARE: ["health_beauty"],
  RENT_AND_UTILITIES: ["bills_utilities"],
  RENT_AND_UTILITIES_RENT: [],
  HOME_IMPROVEMENT: ["home_improvement"],
  GENERAL_SERVICES_EDUCATION: ["education"],
  GENERAL_SERVICES_INSURANCE: ["insurance"],
  GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT: ["tax"],
};

/** Merchant patterns that add reward keys on top of the category (the card networks pay by merchant here). */
export const MERCHANT_KEYS: Array<[RegExp, string[]]> = [
  [/amazon|amzn/i, ["amazon"]],
  [/whole ?foods|wholefds/i, ["whole_foods", "grocery"]],
  [/costco|sam'?s club|bj'?s wholesale/i, ["grocery", "wholesale"]],
  [/\bcvs\b|walgreens|rite aid/i, ["drugstore", "health_beauty"]],
  [/chargepoint|evgo|supercharger|electrify america/i, ["ev_charging", "gas", "transportation"]],
];

/** Row labels for the which-card matrix, by first reward key; keys not listed show as-is, no key shows "Other". */
export const KEY_LABELS: Record<string, string> = {
  dining: "Dining", grocery: "Groceries", whole_foods: "Whole Foods", gas: "Gas", ev_charging: "EV charging",
  travel: "Travel", transit: "Transit and rideshare", transportation: "Transportation", amazon: "Amazon",
  drugstore: "Drugstores", health_beauty: "Health and beauty", entertainment: "Entertainment",
  streaming: "Streaming and music", bills_utilities: "Bills and utilities", home_improvement: "Home improvement",
  wholesale: "Warehouse clubs", education: "Education", insurance: "Insurance", tax: "Taxes", other: "Everything else",
};

/** Returns true when `v` is a plain object. */
function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Returns `v` as a finite number, or `d` when it is not one. */
function num(v: unknown, d = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : d;
}

/** Returns the strings in `v` when it is an array, else an empty list. */
function strs(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** Parses a `cards.reward_program` JSON value into a typed program, or null for a shape it does not know. */
export function parseProgram(j: unknown): Program | null {
  if (!isRec(j)) return null;
  if (j.type === "flat") return { type: "flat", base: num(j.base), excluded: strs(j.excluded) };
  if (j.type === "fixed") {
    const rates: Record<string, number> = {};
    if (isRec(j.rates)) for (const [k, v] of Object.entries(j.rates)) rates[k] = num(v);
    return { type: "fixed", base: num(j.base), rates };
  }
  if (j.type === "rotating") {
    const calendar: Record<string, string[]> = {};
    if (isRec(j.calendar)) for (const [q, v] of Object.entries(j.calendar)) calendar[q] = strs(v);
    return {
      type: "rotating", base: num(j.base), bonus: num(j.bonus), cap: num(j.quarterly_cap, Infinity), calendar,
    };
  }
  if (j.type === "auto_top_category") {
    const tiers = Array.isArray(j.tiers) ? j.tiers.map((t) => num(t)) : [];
    return { type: "auto_top_category", tiers, categories: strs(j.categories) };
  }
  return null;
}

/** Returns the reward keys a ledger row qualifies for: merchant keys first, then the category's keys. */
export function keysFor(categoryId: string | null, primary: string | null, merchant: string): string[] {
  const keys: string[] = [];
  for (const [re, ks] of MERCHANT_KEYS) if (re.test(merchant)) keys.push(...ks);
  const byCat = CATEGORY_KEYS[categoryId ?? ""] ?? CATEGORY_KEYS[primary ?? ""] ?? [];
  return [...new Set([...keys, ...byCat])];
}

/** Turns ledger rows into purchases: expense rows with money out (net of reimbursements), one per row. */
export function toPurchases(rows: LedgerLike[]): Purchase[] {
  const out: Purchase[] = [];
  for (const r of rows) {
    if (r.net >= 0 || r.category_kind !== "expense") continue;
    out.push({
      date: r.posted_date, amount: -r.net, keys: keysFor(r.category_id, r.category_primary, r.merchant_norm),
      card_id: r.account_kind === "credit" ? r.card_id : null, merchant: r.merchant_norm,
    });
  }
  return out;
}

/** Returns the calendar quarter of an ISO date as "2026Q4". */
export function quarterOf(date: string): string {
  return `${date.slice(0, 4)}Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
}

/** Ranks each auto-top-category card's eligible categories by total spend, so the top one earns tier 1. */
export function buildRanks(cards: RewardCard[], purchases: Purchase[]): Ranks {
  const ranks: Ranks = new Map();
  for (const c of cards) {
    if (c.program.type !== "auto_top_category") continue;
    const cats = c.program.categories;
    const spend = new Map<string, number>();
    for (const p of purchases) {
      const k = p.keys.find((x) => cats.includes(x));
      if (k) spend.set(k, (spend.get(k) ?? 0) + p.amount);
    }
    const order = [...spend.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    ranks.set(c.id, new Map(order.map(([k], i) => [k, i])));
  }
  return ranks;
}

/** Returns true when the purchase falls in the rotating card's bonus categories for its quarter. */
function inBonus(p: Program, pu: Purchase): boolean {
  return p.type === "rotating" && (p.calendar[quarterOf(pu.date)] ?? []).some((k) => pu.keys.includes(k));
}

/** Returns the reward rate `card` pays on a purchase, ignoring the rotating quarterly cap. */
export function rateOf(card: RewardCard, pu: Purchase, ranks: Ranks): number {
  const p = card.program;
  if (p.type === "flat") return p.excluded.some((k) => pu.keys.includes(k)) ? 0 : p.base;
  if (p.type === "fixed") return Math.max(p.base, ...pu.keys.map((k) => p.rates[k] ?? 0));
  if (p.type === "rotating") return inBonus(p, pu) ? p.bonus : p.base;
  const k = pu.keys.find((x) => p.categories.includes(x));
  const rank = k === undefined ? undefined : ranks.get(card.id)?.get(k);
  return p.tiers[rank ?? p.tiers.length - 1] ?? p.tiers[p.tiers.length - 1] ?? 0;
}

/** Returns the dollars `card` earns on a purchase, given how much bonus-eligible spend the quarter already used. */
export function earnOn(card: RewardCard, pu: Purchase, ranks: Ranks, used: number): number {
  const p = card.program;
  if (p.type === "rotating" && inBonus(p, pu)) {
    const b = Math.min(pu.amount, Math.max(0, p.cap - used));
    return b * p.bonus + (pu.amount - b) * p.base;
  }
  return pu.amount * rateOf(card, pu, ranks);
}

/** Builds the which-card matrix: one row per spending group in the purchases, with each card's weighted rate. */
export function whichCard(purchases: Purchase[], cards: RewardCard[], ranks: Ranks): MatrixRow[] {
  const groups = new Map<string, Purchase[]>();
  for (const p of purchases) {
    const k = p.keys[0] ?? "other";
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const rows: MatrixRow[] = [];
  for (const [key, ps] of groups) {
    const spend = ps.reduce((s, p) => s + p.amount, 0);
    const rates: Record<string, number> = {};
    let best = cards[0]?.id ?? "";
    for (const c of cards) {
      rates[c.id] = spend > 0 ? ps.reduce((s, p) => s + p.amount * rateOf(c, p, ranks), 0) / spend : 0;
      if (rates[c.id]! > (rates[best] ?? -1) + 1e-9) best = c.id;
    }
    rows.push({ key, label: KEY_LABELS[key] ?? key, spend, rates, best });
  }
  return rows.sort((a, b) => b.spend - a.spend);
}

/**
 * Totals rewards earned on the card used vs the best card for every purchase made with a reward card, in date
 * order so the rotating cap fills up as it would in life. Merchants are ranked by dollars left on the table.
 */
export function rewardLeak(purchases: Purchase[], cards: RewardCard[], ranks: Ranks): Leak {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const usedActual = new Map<string, number>();
  const usedBest = new Map<string, number>();
  const merchants = new Map<string, LeakMerchant>();
  let earned = 0;
  let best = 0;
  const sorted = purchases.filter((p) => p.card_id && byId.has(p.card_id)).sort((a, b) => a.date.localeCompare(b.date));
  for (const p of sorted) {
    const slot = (c: RewardCard) => `${c.id}|${quarterOf(p.date)}`;
    const bonus = (c: RewardCard) => inBonus(c.program, p);
    let top = 0;
    let topCard = cards[0]!;
    for (const c of cards) {
      const e = earnOn(c, p, ranks, usedBest.get(slot(c)) ?? 0);
      if (e > top + 1e-9) { top = e; topCard = c; }
    }
    const own = byId.get(p.card_id!)!;
    const mine = earnOn(own, p, ranks, usedActual.get(slot(own)) ?? 0);
    if (bonus(topCard)) usedBest.set(slot(topCard), (usedBest.get(slot(topCard)) ?? 0) + p.amount);
    if (bonus(own)) usedActual.set(slot(own), (usedActual.get(slot(own)) ?? 0) + p.amount);
    const leak = Math.max(0, top - mine);
    earned += mine;
    best += Math.max(top, mine);
    const m = merchants.get(p.merchant) ?? { merchant: p.merchant, leak: 0, spend: 0, n: 0 };
    merchants.set(p.merchant, { ...m, leak: m.leak + leak, spend: m.spend + p.amount, n: m.n + 1 });
  }
  const list = [...merchants.values()].filter((m) => m.leak > 0.005).sort((a, b) => b.leak - a.leak);
  return { earned, best, leak: best - earned, merchants: list };
}

export interface CardAcct {
  current_balance: number | null;
  credit_limit: number | null;
  /** The limit on the linked `cards` row, used when the account has none. */
  card_limit: number | null;
}

export interface StatementIn {
  last_statement_balance: number | null;
  last_statement_issue_date: string | null;
  next_payment_due_date: string | null;
  minimum_payment_amount: number | null;
  last_payment_amount: number | null;
  last_payment_date: string | null;
  is_overdue: boolean | null;
}

export interface CardStatus {
  balance: number;
  limit: number | null;
  util: number | null;
  utilFlag: boolean;
  statement: number | null;
  due: string | null;
  dueIn: number | null;
  dueFlag: boolean;
  minPayment: number | null;
}

/**
 * Derives utilization and due-date flags for one credit account. A due date stops being flagged once the last
 * payment, made after the statement issued, covers the statement balance.
 */
export function cardStatus(a: CardAcct, s: StatementIn | null, today: string): CardStatus {
  const balance = Number(a.current_balance ?? 0);
  const limit = Number(a.credit_limit ?? a.card_limit ?? 0) || null;
  const util = limit ? balance / limit : null;
  const dueIn = s?.next_payment_due_date ? daysBetween(today, s.next_payment_due_date) : null;
  const stmt = s?.last_statement_balance ?? null;
  const paid = !!s && stmt !== null && s.last_payment_date !== null && s.last_payment_amount !== null &&
    s.last_payment_date >= (s.last_statement_issue_date ?? "") && s.last_payment_amount >= stmt;
  const owes = stmt === null || stmt > 0;
  return {
    balance, limit, util, utilFlag: util !== null && util > UTIL_FLAG, statement: stmt,
    due: s?.next_payment_due_date ?? null, dueIn, minPayment: s?.minimum_payment_amount ?? null,
    dueFlag: owes && !paid && (!!s?.is_overdue || (dueIn !== null && dueIn <= DUE_SOON_DAYS)),
  };
}


/**
 * Guesses which reward card (a `cards.id`) a linked credit account is, from the institution and the
 * account's names. Returns null when nothing fits, which leaves the account out of the reward math.
 */
export function guessCardId(institution: string, name: string, official: string | null): string | null {
  const text = `${institution} ${name} ${official ?? ""}`.toLowerCase();
  if (/venmo/.test(text)) return "venmo-cc";
  if (/discover/.test(text)) return "discover-student";
  if (/u\.?s\.? ?bank/.test(text)) return "usbank-smartly";
  if (/chase/.test(text) && /prime|amazon/.test(text)) return "chase-prime";
  // Chase's feed names the Freedom cards after their points program, "Ultimate Rewards".
  if (/chase/.test(text) && /freedom|ultimate rewards/.test(text)) return "chase-cfu";
  return null;
}
