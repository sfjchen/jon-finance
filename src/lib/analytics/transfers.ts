/**
 * Internal-transfer pairing as a pure function: finds opposite-sign, equal-amount rows on 2 of the owner's
 * accounts within a few days. `detectTransfers` in `src/lib/pipeline/transfers.ts` loads the rows and writes the
 * pairs; `scripts/test-transfers.ts` covers the rules.
 */

const WINDOW_DAYS = 5;

/** The fields pairing reads from a transaction. */
export interface TransferTxn {
  id: string;
  account_id: string;
  posted_date: string;
  amount: number | string;
  raw_description: string;
  merchant_norm: string;
  plaid_pfc_primary: string | null;
  category_source: string;
  transfer_group_id: string | null;
  /** True for a payment to or from a person (`p2pOf`), which is never both legs of a move between own accounts. */
  p2p?: boolean;
}

/**
 * Pairs opposite-sign, equal-amount rows across the owner's own accounts within ±WINDOW_DAYS, closest date first.
 * Candidates are rows that look like transfers (Plaid TRANSFER_* / LOAN_PAYMENTS or transfer-ish descriptions),
 * which keeps coincidental equal amounts (2 $20 lunches) from pairing. Rows already in a group and rows the owner
 * sorted (`category_source = 'user'`, which also covers a transfer flag the owner cleared) are never candidates,
 * so the owner's decision is not flipped and an unrelated deposit is not paired with it. 2 payments between people
 * never pair (a $20 Venmo to 1 friend and a $20 Zelle from another are 2 real payments); a cash-out from a wallet
 * to the bank still does, since its wallet leg is no payment to a person.
 */
export function pairTransfers(txns: TransferTxn[]): Array<[string, string]> {
  const transferish = (t: TransferTxn) =>
    ["TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS"].includes(t.plaid_pfc_primary ?? "") ||
    /\b(transfer|xfer|payment|pymt|pmt|autopay|deposit|withdrawal|venmo|paypal|zelle|robinhood|fidelity|ach)\b/i
      .test(`${t.raw_description} ${t.merchant_norm}`);
  const byAmount = new Map<string, TransferTxn[]>();
  for (const t of txns) {
    if (t.transfer_group_id || t.category_source === "user" || !transferish(t)) continue;
    const key = Math.abs(Number(t.amount)).toFixed(2);
    byAmount.set(key, [...(byAmount.get(key) ?? []), t]);
  }

  const used = new Set<string>();
  const pairs: Array<[string, string]> = [];
  const day = (d: string) => new Date(`${d}T00:00:00Z`).getTime() / 86_400_000;
  for (const group of byAmount.values()) {
    for (const a of group) {
      if (used.has(a.id)) continue;
      let best: TransferTxn | null = null, bestGap = Infinity;
      for (const b of group) {
        if (b.id === a.id || used.has(b.id) || b.account_id === a.account_id) continue;
        if (Math.sign(Number(b.amount)) === Math.sign(Number(a.amount)) || (a.p2p && b.p2p)) continue;
        const gap = Math.abs(day(a.posted_date) - day(b.posted_date));
        if (gap <= WINDOW_DAYS && gap < bestGap) { best = b; bestGap = gap; }
      }
      if (best) {
        used.add(a.id); used.add(best.id);
        pairs.push([a.id, best.id]);
      }
    }
  }
  return pairs;
}
