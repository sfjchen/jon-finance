/**
 * Matches CSV backfill rows to the Plaid rows that describe the same transaction, so each one is
 * counted once. Pure, so the importer, the sync and the tests share it.
 */

/** A row offered for matching; `desc` is its merchant key and description, the evidence of which merchant it is. */
export interface OverlapRow { id: string; posted_date: string; amount: number; desc: string }

/** Card-network words every bank prints, which say nothing about the merchant. */
const NOISE = new Set(["PURCHASE", "DEBIT", "CREDIT", "CARD", "CHECKCARD", "RECURRING", "AUTHORIZED", "POS", "THE"]);

/** Returns the words of 3+ letters in a description, less the card-network noise. */
function words(s: string): Set<string> {
  return new Set((s.toUpperCase().match(/[A-Z]{3,}/g) ?? []).filter((w) => !NOISE.has(w)));
}

/**
 * Pairs CSV rows with unused Plaid rows of the same amount posted within 3 days whose descriptions share a word,
 * closest date first. A Plaid row's description includes the bank's own line (Plaid's `original_description`), which
 * is what the bank's CSV prints, so the same charge shares a word while 2 different $20 charges stay apart and both
 * count. `taken` holds Plaid ids that already supersede a CSV row from an earlier run, so a second run cannot hand
 * the same Plaid row to another CSV row. Returns [csv id, plaid id] pairs.
 */
export function matchOverlap(plaid: OverlapRow[], csv: OverlapRow[], taken: Set<string>): Array<[string, string]> {
  const byAmount = new Map<string, OverlapRow[]>();
  for (const p of plaid) {
    if (taken.has(p.id)) continue;
    const k = p.amount.toFixed(2);
    byAmount.set(k, (byAmount.get(k) ?? []).concat(p));
  }
  const cands: Array<{ c: string; p: string; gap: number }> = [];
  const wordsOf = new Map<string, Set<string>>();
  const w = (r: OverlapRow) => wordsOf.get(r.id) ?? wordsOf.set(r.id, words(r.desc)).get(r.id)!;
  for (const c of csv) {
    for (const p of byAmount.get(c.amount.toFixed(2)) ?? []) {
      const gap = Math.abs(Date.parse(p.posted_date) - Date.parse(c.posted_date)) / 86_400_000;
      const cw = w(c);
      if (gap <= 3 && [...w(p)].some((x) => cw.has(x))) cands.push({ c: c.id, p: p.id, gap });
    }
  }
  cands.sort((a, b) => a.gap - b.gap);
  const usedC = new Set<string>(), usedP = new Set<string>(), pairs: Array<[string, string]> = [];
  for (const x of cands) {
    if (usedC.has(x.c) || usedP.has(x.p)) continue;
    usedC.add(x.c); usedP.add(x.p);
    pairs.push([x.c, x.p]);
  }
  return pairs;
}
