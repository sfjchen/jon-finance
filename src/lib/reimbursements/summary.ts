/**
 * Reimbursement summaries: turns transactions, repayment links and the owner's shared-expense settings
 * into what the Reimbursements page shows - received and outstanding per purchase and per person, the
 * review queue, and repayments nothing is linked to yet. Pure functions, shared by the page and the tests.
 */
import { p2pOf, personKey, rankExpenses, splitOf, type MatchTxn, type Scored } from "./match";

export interface LinkRow {
  id: string;
  expense_id: string;
  repayment_id: string;
  amount: number;
  status: "suggested" | "confirmed" | "rejected";
  source: "auto" | "user";
  score: number | null;
  reasons: string[];
}

export interface Share { person: string; amount: number }

export interface SharedRow {
  transaction_id: string;
  expected_back: number | null;
  shares: Share[];
  written_off: boolean;
}

export interface LinkView extends LinkRow {
  expense: MatchTxn;
  repayment: MatchTxn;
  /** Display name after aliases, "Unknown" when the feed carries no counterparty. */
  person: string;
  personKey: string;
  memo: string;
}

export interface PersonLine {
  key: string;
  person: string;
  expected: number | null;
  received: number;
  outstanding: number;
}

export interface ExpenseSummary {
  expense: MatchTxn;
  /** What the owner expects back in total: the shares, else expected_back, else what has arrived. */
  expected: number;
  expectedBy: "user" | "received";
  received: number;
  outstanding: number;
  status: "open" | "settled" | "written_off";
  /** Expected total if the purchase was split evenly, offered when 2+ people paid the same share. */
  splitHint: { n: number; expected: number } | null;
  people: PersonLine[];
  links: LinkView[];
}

export interface Unmatched {
  repayment: MatchTxn;
  person: string;
  memo: string;
  candidates: Array<Scored & { expense: MatchTxn }>;
}

export interface Summary {
  expenses: ExpenseSummary[];
  people: PersonLine[];
  review: LinkView[];
  unmatched: Unmatched[];
  totals: { outstanding: number; received: number };
}

/** Rounds to cents. */
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Builds the page summary. A link counts only while both of its rows are live (present in `txns` and not
 * marked as a transfer), which mirrors the v_ledger view. `aliases` maps a person key to the name the
 * owner gave it, so a Venmo display name and a Zelle legal name can be one person.
 */
export function summarize(
  txns: MatchTxn[], links: LinkRow[], shared: SharedRow[], aliases: Map<string, string> = new Map(),
): Summary {
  const byId = new Map(txns.map((t) => [t.id, t]));
  const named = (name: string | null) => {
    let display = name ?? "Unknown";
    for (let hop = 0; hop < 5 && aliases.has(personKey(display)); hop++) {
      display = aliases.get(personKey(display))!;
    }
    return { person: display, key: personKey(display) };
  };

  const views: LinkView[] = [];
  for (const l of links) {
    const expense = byId.get(l.expense_id), repayment = byId.get(l.repayment_id);
    if (!expense || !repayment || l.status === "rejected") continue;
    if (expense.is_transfer || repayment.is_transfer) continue;
    const p = p2pOf(repayment), who = named(p?.person ?? null);
    views.push({ ...l, expense, repayment, person: who.person, personKey: who.key, memo: p?.memo ?? "" });
  }

  const sharedById = new Map(shared.map((s) => [s.transaction_id, s]));
  const confirmed = views.filter((v) => v.status === "confirmed");
  const ids = new Set([...confirmed.map((v) => v.expense_id), ...sharedById.keys()]);
  const expenses: ExpenseSummary[] = [], totalByPerson = new Map<string, PersonLine>();
  for (const id of ids) {
    const expense = byId.get(id), s = sharedById.get(id);
    if (!expense || expense.is_transfer) continue;
    const mine = confirmed.filter((v) => v.expense_id === id);
    const received = cents(mine.reduce((a, v) => a + v.amount, 0));
    const lines = new Map<string, PersonLine>();
    for (const sh of s?.shares ?? []) {
      const who = named(sh.person);
      lines.set(who.key, { ...who, expected: sh.amount, received: 0, outstanding: 0 });
    }
    for (const v of mine) {
      const line = lines.get(v.personKey) ??
          { key: v.personKey, person: v.person, expected: null, received: 0, outstanding: 0 };
      line.received = cents(line.received + v.amount);
      lines.set(v.personKey, line);
    }
    const shareSum = cents((s?.shares ?? []).reduce((a, sh) => a + sh.amount, 0));
    const user = shareSum > 0 ? shareSum : s?.expected_back ?? null;
    const expected = user ?? received;
    const outstanding = s?.written_off ? 0 : cents(Math.max(0, expected - received));
    let assigned = 0;
    for (const line of lines.values()) {
      line.outstanding = s?.written_off || line.expected === null ?
          0 : cents(Math.max(0, line.expected - line.received));
      assigned += line.outstanding;
    }
    if (outstanding - assigned > 0.005) {
      const rest = cents(outstanding - assigned);
      lines.set("", { key: "", person: "Unassigned", expected: null, received: 0, outstanding: rest });
    }

    const payers = new Set(mine.map((v) => v.personKey)), share = mine[0]?.amount ?? 0;
    const even = mine.length >= 2 && payers.size === mine.length &&
        mine.every((v) => Math.abs(v.amount - share) <= 0.01);
    const split = even ? splitOf(-expense.amount, share) : null;
    expenses.push({
      expense, expected, expectedBy: user === null ? "received" : "user", received, outstanding,
      status: s?.written_off ? "written_off" : outstanding > 0.005 ? "open" : "settled",
      splitHint: user === null && split && split.n - 1 > mine.length ?
          { n: split.n, expected: cents((split.n - 1) * share) } : null,
      people: [...lines.values()], links: mine,
    });
    for (const line of lines.values()) {
      const t = totalByPerson.get(line.key) ??
          { key: line.key, person: line.person, expected: null, received: 0, outstanding: 0 };
      t.received = cents(t.received + line.received);
      t.outstanding = cents(t.outstanding + line.outstanding);
      totalByPerson.set(line.key, t);
    }
  }

  const taken = new Set(views.map((v) => v.repayment_id));
  const unmatched: Unmatched[] = [];
  for (const r of txns) {
    const p = p2pOf(r);
    const cashOut = !p && !r.is_transfer && r.account_kind === "depository" &&
        /\b(venmo|paypal|cash app)\b/i.test(r.raw_description);
    if (r.amount <= 0 || taken.has(r.id) || !(p || cashOut)) continue;
    const candidates = rankExpenses(r, txns, undefined, true).slice(0, 6)
      .map((c) => ({ ...c, expense: byId.get(c.expense_id)! }));
    const person = p ? named(p.person).person : "Wallet cash-out";
    unmatched.push({ repayment: r, person, memo: p?.memo ?? "", candidates });
  }

  expenses.sort((a, b) => b.expense.posted_date.localeCompare(a.expense.posted_date));
  unmatched.sort((a, b) => b.repayment.posted_date.localeCompare(a.repayment.posted_date));
  return {
    expenses,
    people: [...totalByPerson.values()].sort((a, b) => b.outstanding - a.outstanding || b.received - a.received),
    review: views.filter((v) => v.status === "suggested").sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
    unmatched,
    totals: {
      outstanding: cents(expenses.reduce((a, e) => a + e.outstanding, 0)),
      received: cents(expenses.reduce((a, e) => a + e.received, 0)),
    },
  };
}
