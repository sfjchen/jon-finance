/**
 * Monthly report facts. `buildMonthFacts` turns ledger rows into the numbers for one month (income,
 * spending, category changes, top merchants, largest purchases) and `factsToPrompt` renders the text
 * sent to the LLM. Pure functions over rows: no database, no clock. Everything sums `net` (the amount
 * net of confirmed reimbursements), never `amount`.
 */
import { moneyDelta, moneyWhole } from "@/lib/format";
import type { LedgerRow } from "@/lib/analytics/ledger";
import { incomeOf, shiftMonth } from "./cash-flow";

export interface CategoryFact {
  /** Primary category id, null for uncategorized. */
  id: string | null;
  name: string;
  total: number;
  prev: number;
  vsPrev: number;
  vsPrevPct: number | null;
  /** Average of the 3 months before this one that have any data, null when there are none. */
  avg3: number | null;
  vsAvg3: number | null;
  vsAvg3Pct: number | null;
}

export interface MerchantFact {
  merchant: string;
  total: number;
  count: number;
}

export interface LargestFact {
  date: string;
  merchant: string;
  category: string;
  amount: number;
}

export interface MonthFacts {
  month: string;
  label: string;
  income: number;
  spending: number;
  net: number;
  /** (income - spending) / income, null when there is no income. */
  savingsRate: number | null;
  categories: CategoryFact[];
  /** Top 5 by spend, person-to-person rows left out. */
  merchants: MerchantFact[];
  /** 5 biggest purchases, person-to-person rows left out. */
  largest: LargestFact[];
  txnCount: number;
  /** Spending removed by confirmed reimbursements. */
  reimbursed: number;
  /** Spending that went to or came from people (Venmo, PayPal, Cash App, Zelle). */
  p2p: { total: number; count: number };
}

/** Rounds to cents. */
const r2 = (n: number): number => Math.round(n * 100) / 100;

/** Returns "October 2026" for "2026-10". */
export function monthName(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, 1))
    .toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** Returns the rows posted in `month`. */
function inMonth(rows: LedgerRow[], month: string): LedgerRow[] {
  return rows.filter((r) => r.posted_date.startsWith(month));
}

/**
 * Returns true for money moved to or from a person, whose merchant name is a friend's name: transfer
 * categories, rows on a wallet's balance account (not its credit card), and Zelle, Venmo or Cash App
 * lines on a bank statement.
 */
function isP2p(r: LedgerRow): boolean {
  return (r.category_primary ?? "").startsWith("TRANSFER_") ||
    (r.account_kind === "depository" && /venmo|paypal|cash ?app/i.test(r.institution_name)) ||
    /zelle|venmo|cash ?app/i.test(r.raw_description);
}

interface CatTotal {
  id: string | null;
  name: string;
  total: number;
}

/** Sums spending per primary category for `month`, refunds and reimbursements netted off. */
function categoryTotals(rows: LedgerRow[], month: string): Map<string, CatTotal> {
  const out = new Map<string, CatTotal>();
  for (const r of inMonth(rows, month).filter((r) => r.category_kind === "expense")) {
    const name = r.category_primary_name ?? "Uncategorized";
    const e = out.get(r.category_primary ?? "") ?? { id: r.category_primary, name, total: 0 };
    e.total -= r.net;
    out.set(r.category_primary ?? "", e);
  }
  return out;
}

/** Returns `cur - base` as a fraction of `base`, null when `base` is 0. */
function frac(cur: number, base: number): number | null {
  return base === 0 ? null : (cur - base) / Math.abs(base);
}

/** Builds the facts for `month` (YYYY-MM) from ledger rows that include the 3 months before it. */
export function buildMonthFacts(rows: LedgerRow[], month: string): MonthFacts {
  const cur = inMonth(rows, month);
  let income = 0, spending = 0, reimbursed = 0;
  const p2p = { total: 0, count: 0 };
  const mer = new Map<string, MerchantFact>();
  const big: LargestFact[] = [];
  for (const r of cur) {
    income += incomeOf(r);
    if (r.category_kind !== "expense") continue;
    spending -= r.net;
    reimbursed += r.net - r.amount;
    if (isP2p(r)) {
      p2p.total -= r.net;
      p2p.count++;
      continue;
    }
    const m = mer.get(r.merchant_norm) ?? { merchant: r.merchant_norm, total: 0, count: 0 };
    m.total -= r.net;
    m.count++;
    mer.set(r.merchant_norm, m);
    if (r.net < 0) {
      big.push({
        date: r.posted_date, merchant: r.merchant_norm, category: r.category_primary_name ?? "Uncategorized",
        amount: -r.net,
      });
    }
  }

  const now = categoryTotals(rows, month);
  const prev = categoryTotals(rows, shiftMonth(month, -1));
  const back = [1, 2, 3].map((n) => shiftMonth(month, -n)).filter((m) => inMonth(rows, m).length > 0);
  const hist = back.map((m) => categoryTotals(rows, m));
  const categories: CategoryFact[] = [];
  for (const [k, c] of now) {
    const p = prev.get(k)?.total ?? 0;
    const avg = hist.length ? hist.reduce((a, h) => a + (h.get(k)?.total ?? 0), 0) / hist.length : null;
    categories.push({
      id: c.id, name: c.name, total: r2(c.total), prev: r2(p), vsPrev: r2(c.total - p), vsPrevPct: frac(c.total, p),
      avg3: avg === null ? null : r2(avg), vsAvg3: avg === null ? null : r2(c.total - avg),
      vsAvg3Pct: avg === null ? null : frac(c.total, avg),
    });
  }
  categories.sort((a, b) => b.total - a.total);

  return {
    month, label: monthName(month), income: r2(income), spending: r2(spending), net: r2(income - spending),
    savingsRate: income > 0 ? (income - spending) / income : null,
    categories: categories.filter((c) => c.total !== 0),
    merchants: [...mer.values()].filter((m) => m.total > 0).sort((a, b) => b.total - a.total).slice(0, 5)
      .map((m) => ({ ...m, total: r2(m.total) })),
    largest: big.sort((a, b) => b.amount - a.amount).slice(0, 5).map((b) => ({ ...b, amount: r2(b.amount) })),
    txnCount: cur.length, reimbursed: r2(reimbursed), p2p: { total: r2(p2p.total), count: p2p.count },
  };
}

/** Formats a fraction as a whole percent with a sign, "+11%", or "n/a" when there is no base. */
function pctText(p: number | null): string {
  if (p === null) return "n/a";
  const n = Math.round(p * 100);
  return `${n > 0 ? "+" : ""}${n}%`;
}

/**
 * Renders the LLM prompt. It holds only the month names, category names, merchant names, counts,
 * percentages and whole-dollar amounts: no account names, raw descriptions or person-to-person rows.
 */
export function factsToPrompt(f: MonthFacts): string {
  const prev = monthName(shiftMonth(f.month, -1));
  const lines = [
    `Write a short summary of one person's spending in ${f.label}.`,
    "Rules:",
    "- Write 5 to 8 short bullets in plain words.",
    "- Cite only numbers that appear in the facts below. Do not calculate new numbers.",
    "- No advice about investments. Do not guess who people or accounts are.",
    "",
    `Facts for ${f.label}:`,
    `- Income ${moneyWhole(f.income)}, spending ${moneyWhole(f.spending)}, net ${moneyDelta(f.net)}.`,
    `- Savings rate ${f.savingsRate === null ? "n/a" : `${Math.round(f.savingsRate * 100)}%`}.`,
    `- ${f.txnCount} transactions. Friends paid back ${moneyWhole(f.reimbursed)} of purchases.`,
    `- Money to or from people over ${f.p2p.count} payments: ${moneyWhole(f.p2p.total)}.`,
    "",
    `Spending by category, with change vs ${prev} and vs the average of the 3 months before:`,
  ];
  for (const c of f.categories) {
    const avg = c.vsAvg3 === null ? "no 3-month average" :
      `${moneyDelta(c.vsAvg3)} (${pctText(c.vsAvg3Pct)}) vs 3-month average`;
    const vs = `${moneyDelta(c.vsPrev)} (${pctText(c.vsPrevPct)}) vs ${prev}`;
    lines.push(`- ${c.name}: ${moneyWhole(c.total)}, ${vs}, ${avg}`);
  }
  lines.push("", "Top merchants by spending:");
  for (const m of f.merchants) lines.push(`- ${m.merchant}: ${moneyWhole(m.total)}, ${m.count}x`);
  lines.push("", "Largest purchases:");
  for (const l of f.largest) lines.push(`- ${l.merchant} (${l.category}): ${moneyWhole(l.amount)}`);
  return lines.join("\n");
}

/** Returns a short stable hash (53-bit, base 36) of `s`, used to tell whether a stored summary is stale. */
export function hashText(s: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
