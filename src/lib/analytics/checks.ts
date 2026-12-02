/**
 * "Anything look off?" checks over ledger rows for the last 45 days: possible duplicate charges, bank
 * fees and interest, recurring price increases, unusually large charges and categories running hot
 * month to date. Pure functions: no database, no clock (callers pass today as an ISO date).
 */
import type { LedgerRow } from "@/lib/analytics/ledger";
import { addDays, dayDiff, detectRecurring, isOutflow, median, merchantHref } from "@/lib/analytics/recurring";
import { money, shortDate } from "@/lib/format";

export type FindingKind = "duplicate" | "fee" | "price" | "large" | "pace";

export interface Finding {
  kind: FindingKind;
  /** A full sentence for text (the MCP tool, reports), e.g. "Large charge: AMAZON". */
  title: string;
  /** The merchant or category alone, for the home card, which shows the kind as a label. */
  subject: string;
  detail: string;
  /** Positive dollars the finding is about. */
  amount: number;
  /** Transactions-page link to the rows behind it. */
  href: string;
}

const WINDOW = 45;

/** Returns expense spend per primary category for rows dated within `[from, to]`, as positive dollars. */
function spendBetween(rows: LedgerRow[], from: string, to: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.category_kind !== "expense" || !r.category_primary || r.posted_date < from || r.posted_date > to) continue;
    out.set(r.category_primary, (out.get(r.category_primary) ?? 0) - r.net);
  }
  return out;
}

/**
 * Returns the findings for the 45 days ending `today` (YYYY-MM-DD), biggest dollar amount first.
 * `rows` should hold about 13 months of ledger history so medians and trailing averages have data.
 */
export function findLookOffs(rows: LedgerRow[], today: string): Finding[] {
  const start = addDays(today, -WINDOW);
  const series = detectRecurring(rows, today);
  const known = new Set(series.map((s) => s.merchant));
  const win = rows.filter((r) => isOutflow(r) && r.posted_date >= start && r.posted_date <= today);
  const out: Finding[] = [];

  // Duplicates: same merchant and amount within 3 days, skipping known recurring series.
  const groups = new Map<string, LedgerRow[]>();
  for (const r of win) {
    if (known.has(r.merchant_norm)) continue;
    const k = `${r.merchant_norm}|${Math.round(-r.net * 100)}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const g of groups.values()) {
    const s = [...g].sort((a, b) => a.posted_date.localeCompare(b.posted_date));
    let run = [s[0]];
    for (const r of [...s.slice(1), null]) {
      if (r && dayDiff(run[run.length - 1].posted_date, r.posted_date) <= 3) {
        run.push(r);
        continue;
      }
      if (run.length > 1) {
        out.push({
          kind: "duplicate", title: `Possible duplicate: ${run[0].merchant_norm}`,
          subject: run[0].merchant_norm, amount: -run[0].net,
          detail: `${run.length} charges of ${money(-run[0].net)} between ${shortDate(run[0].posted_date)} and ` +
            shortDate(run[run.length - 1].posted_date),
          href: merchantHref(run[0].merchant_norm),
        });
      }
      run = r ? [r] : [];
    }
  }

  // Bank fees and interest, one finding per merchant.
  const fees = new Map<string, LedgerRow[]>();
  for (const r of win) {
    if (r.category_primary === "BANK_FEES") fees.set(r.merchant_norm, [...(fees.get(r.merchant_norm) ?? []), r]);
  }
  for (const [m, g] of fees) {
    const sum = g.reduce((t, r) => t - r.net, 0);
    out.push({
      kind: "fee", title: `Fee or interest: ${m}`, subject: m, amount: sum, href: merchantHref(m),
      detail: `${g.length} charge${g.length > 1 ? "s" : ""} totaling ${money(sum)}, ` +
        `last on ${shortDate(g[g.length - 1].posted_date)}`,
    });
  }

  // Price increases on series still charging, whose latest charge landed in the window.
  for (const s of series) {
    if (!s.creep || s.stopped || s.lastDate < start) continue;
    out.push({
      kind: "price", title: `Price increase: ${s.merchant}`, subject: s.merchant, amount: s.lastAmount - s.prior,
      href: merchantHref(s.merchant),
      detail: `${money(s.prior)} to ${money(s.lastAmount)} on a ${s.cadence} charge`,
    });
  }

  // Large charges: over 3x the merchant's prior 12-month median and $50, or a first-time merchant over $200.
  const first = rows.reduce((m, r) => (r.posted_date < m ? r.posted_date : m), today);
  const seasoned = dayDiff(first, start) >= 90;
  for (const r of win) {
    const a = -r.net;
    if (r.category_primary === "BANK_FEES" || known.has(r.merchant_norm)) continue;
    const prior = rows.filter((p) => p.id !== r.id && isOutflow(p) && p.merchant_norm === r.merchant_norm &&
      p.posted_date < r.posted_date && dayDiff(p.posted_date, r.posted_date) <= 365).map((p) => -p.net);
    if (prior.length ? a > 3 * median(prior) && a >= 50 : seasoned && a > 200) {
      out.push({
        kind: "large", title: `Large charge: ${r.merchant_norm}`, subject: r.merchant_norm, amount: a,
        href: merchantHref(r.merchant_norm),
        detail: prior.length
          ? `${money(a)} on ${shortDate(r.posted_date)}, usually ${money(median(prior))}`
          : `${money(a)} on ${shortDate(r.posted_date)}, first time seen`,
      });
    }
  }

  // Category pace: month-to-date spend vs the average of the same days in the 3 previous months.
  const ym = today.slice(0, 7);
  const dom = Number(today.slice(8));
  const mtd = spendBetween(rows, `${ym}-01`, today);
  const prev = [1, 2, 3].map((i) => {
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - i, 1));
    const p = d.toISOString().slice(0, 7);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    return spendBetween(rows, `${p}-01`, `${p}-${String(Math.min(dom, end)).padStart(2, "0")}`);
  });
  for (const [c, v] of mtd) {
    const avg = prev.reduce((t, p) => t + (p.get(c) ?? 0), 0) / 3;
    if (avg <= 0 || v <= avg * 1.4 || v - avg <= 50) continue;
    const name = rows.find((r) => r.category_primary === c)?.category_primary_name ?? c;
    out.push({
      kind: "pace", title: `${name} is running high`, subject: name, amount: v - avg,
      href: `/transactions?category=${encodeURIComponent(c)}&month=${ym}`,
      detail: `${money(v)} this month so far vs ${money(avg)} usual by day ${dom}`,
    });
  }
  return out.sort((a, b) => b.amount - a.amount);
}
