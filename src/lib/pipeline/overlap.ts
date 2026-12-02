/**
 * Matches CSV backfill rows to the Plaid rows that describe the same transaction, so each one is
 * counted once. Pure, so the importer, the sync and the tests share it.
 */

export interface OverlapRow { id: string; posted_date: string; amount: number }

/**
 * Pairs each CSV row with the closest unused Plaid row of the same amount posted within 3 days.
 * `taken` holds Plaid ids that already supersede a CSV row from an earlier run, so a second run
 * cannot hand the same Plaid row to another CSV row. Returns [csv id, plaid id] pairs.
 */
export function matchOverlap(plaid: OverlapRow[], csv: OverlapRow[], taken: Set<string>): Array<[string, string]> {
  const byAmount = new Map<string, OverlapRow[]>(), used = new Set(taken), pairs: Array<[string, string]> = [];
  for (const p of plaid) {
    const k = p.amount.toFixed(2);
    byAmount.set(k, (byAmount.get(k) ?? []).concat(p));
  }
  for (const c of csv) {
    let best: OverlapRow | null = null, bestGap = Infinity;
    for (const p of byAmount.get(c.amount.toFixed(2)) ?? []) {
      const gap = Math.abs(Date.parse(p.posted_date) - Date.parse(c.posted_date)) / 86_400_000;
      if (!used.has(p.id) && gap <= 3 && gap < bestGap) { best = p; bestGap = gap; }
    }
    if (!best) continue;
    used.add(best.id);
    pairs.push([c.id, best.id]);
  }
  return pairs;
}
