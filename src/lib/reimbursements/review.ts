/**
 * Review workspace model: turns ledger rows, links and the engine's context into the 2 queues the owner
 * clears on the Reimbursements page. "Payments to sort" holds payments to people without a category the owner
 * set; "Repayments to link" holds suggested links, auto-confirmed links to spot-check, and money from people
 * with nothing linked. Every item carries its suggestion, the evidence in plain words, and up to 3 nearby rows
 * that are that evidence. Pure functions, shared by the page and the tests.
 */
import { categoryById, primaryOf } from "@/lib/categories";
import { money } from "@/lib/format";
import { buildContext, type Context, type Tally } from "./context";
import {
  calibrateCategories, calibrateLinks, fileGuess, guessP2P, learnP2P, linkKind, type GuessKind,
} from "./match";
import { memoHit, namesMerchant, p2pOf, tokens, type MatchTxn } from "./p2p";
import type { LinkRow, LinkView, Summary } from "./summary";

/** A nearby row shown under an item as its evidence. */
export interface EvidenceRow {
  id: string;
  date: string;
  label: string;
  amount: number;
}

export interface PaymentItem {
  id: string;
  date: string;
  amount: number;
  person: string;
  personKey: string;
  memo: string;
  category_id: string | null;
  category_source: string;
  category_confidence: number | null;
  /** True while the row waits in the queue; false for payments the engine filed that the owner can spot-check. */
  open: boolean;
  suggestion: { category: string; kind: GuessKind; confidence: number; filed: boolean } | null;
  chips: string[];
  evidence: EvidenceRow[];
  eventId: string | null;
}

export interface LinkItem {
  /** The link's id, or null for a repayment with no link (then `candidates` lists purchases to pick). */
  linkId: string | null;
  repaymentId: string;
  date: string;
  amount: number;
  person: string;
  personKey: string;
  memo: string;
  /** "suggested" waits for review, "auto" is an auto-confirmed link to spot-check, "none" has no link. */
  state: "suggested" | "auto" | "none";
  expense: EvidenceRow | null;
  score: number | null;
  kind: string;
  /** The engine's reasons as stored, which a decision keeps so the engine can learn from it. */
  reasons: string[];
  chips: string[];
  evidence: EvidenceRow[];
  candidates: Array<EvidenceRow & { score: number; why: string; reasons: string[] }>;
  eventId: string | null;
}

export interface PersonNote {
  key: string;
  /** "sent you $120 in 4 · you sent $60 in 2", with who usually pays whom. */
  line: string;
}

export interface CalibrationRow {
  target: "category" | "link";
  kind: string;
  yes: number;
  no: number;
}

export interface ReviewModel {
  payments: PaymentItem[];
  links: LinkItem[];
  people: Record<string, PersonNote>;
  calibration: CalibrationRow[];
}

/**
 * Builds the family rule's pattern for a person key of 2+ name words: one lookahead per word on the raw
 * description, so word order is free. The family switch writes and removes exactly this pattern, never a rule
 * written by hand. Returns null for a key too short to name 1 person.
 */
export function familyPattern(key: string): string | null {
  const words = key.trim().split(" ");
  if (words.length < 2 || !words.every((w) => /^[A-Z]{2,}$/.test(w))) return null;
  return words.map((w) => `(?=.*\\b${w}\\b)`).join("") + ".*";
}

/** Describes a row as a short evidence line: the person and memo for a payment, else the merchant. */
function evidenceOf(t: MatchTxn, name: (raw: string | null) => string): EvidenceRow {
  const p = p2pOf(t);
  const label = p ? `${name(p.person)}${p.memo ? ` "${p.memo}"` : ""}` : (t.merchant_raw ?? t.merchant_norm);
  return { id: t.id, date: t.posted_date, label, amount: t.amount };
}

/** Writes how many days apart 2 dates are, as "same day", "1 day" or "N days". */
function days(a: string, b: string): string {
  const d = Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000);
  return d === 0 ? "same day" : d === 1 ? "1 day" : `${d} days`;
}

/**
 * Rewrites a link's stored reasons as plain chips with the numbers filled in, such as "exact 1/4 of $200.00"
 * or `memo names Nopa`, given the repayment, the purchase and how many people paid the same share.
 */
function linkChips(reasons: string[], r: MatchTxn, e: MatchTxn, peers: number): string[] {
  const total = money(-e.amount), memo = p2pOf(r)?.memo ?? "", merchant = e.merchant_raw ?? e.merchant_norm;
  return reasons.map((x) => {
    const share = /^(clean|rounded) 1\/(\d+) share$/.exec(x);
    if (share) return `${share[1] === "clean" ? "exact" : "about"} 1/${share[2]} of ${total}`;
    const gap = /^(\d+)d after$/.exec(x);
    if (gap) return `${days(r.posted_date, e.authorized_date ?? e.posted_date)} after the purchase`;
    switch (x) {
      case "full amount": return `full ${total}`;
      case "partial amount": return `part of ${total}`;
      case "memo names merchant": return `memo names ${merchant}`;
      case "memo resembles merchant":
        return `memo "${namesMerchant(tokens(memo), merchant) ?? memo}" looks like ${merchant}`;
      case "memo fits category": {
        const hit = memoHit(memo);
        return `memo "${hit?.word ?? memo}" fits ${primaryOf(e.category_id)?.name ?? "the category"}`;
      }
      case "memo points elsewhere":
        return `memo points at ${categoryById(memoHit(memo)?.category)?.name ?? "another category"}`;
      case "same person sent the same amount back":
        return `same amount came back in ${days(r.posted_date, e.posted_date)}`;
      case "same share from others": return `${peers} people paid ${money(r.amount)}`;
      case "several people paid right after": return "several people paid right after it";
      case "payment you sent to someone": return "a payment you sent";
      case "paid before purchase posted": return "paid before the purchase posted";
      default: return x;
    }
  });
}

/**
 * Builds the review model. `aliasOf` maps a raw counterparty name to the display name the owner chose, `links`
 * are all stored links (for calibration and the auto-linked spot-check list), and `summary` supplies the
 * suggested links and unlinked repayments already computed for the page. Payments fully offset by a confirmed
 * link (a wash) are left out, since their category no longer changes any total.
 */
export function buildReview(
  txns: MatchTxn[], links: LinkRow[], summary: Summary, aliasOf: (raw: string | null) => string,
  ctx: Context = buildContext(txns),
): ReviewModel {
  const byId = ctx.byId, learned = learnP2P(txns), catCalib = calibrateCategories(txns, ctx);
  const offset = new Map<string, number>();
  for (const l of links) {
    if (l.status === "confirmed") offset.set(l.expense_id, (offset.get(l.expense_id) ?? 0) + l.amount);
  }
  const ev = (ids: string[]) => ids.map((id) => byId.get(id)).filter((t): t is MatchTxn => !!t)
    .slice(0, 3).map((t) => evidenceOf(t, aliasOf));

  const payments: PaymentItem[] = [];
  for (const t of txns) {
    const p = t.amount < 0 ? p2pOf(t) : null;
    // The owner's rows are done, except a cleared transfer, which keeps its old category and waits for review.
    const decided = t.category_source === "user" && t.needs_review !== true;
    if (!p || decided || (offset.get(t.id) ?? 0) >= -t.amount - 0.01) continue;
    const g = guessP2P(p, learned, t, ctx);
    const stats = ctx.people.get(p.personKey);
    const chips = g ? [g.reason] : [];
    if (stats && stats.nIn + stats.nOut > 1) {
      chips.push(stats.lean === "you pay" ? "you usually pay them" : stats.lean === "pays you" ?
        "they usually pay you" : "you pay each other");
    }
    payments.push({
      id: t.id, date: t.posted_date, amount: t.amount, person: aliasOf(p.person), personKey: p.personKey,
      memo: p.memo, category_id: t.category_id, category_source: t.category_source ?? "none",
      category_confidence: t.category_confidence ?? null,
      open: t.needs_review !== false,
      suggestion: g ?
        { category: g.category, kind: g.kind, confidence: g.confidence, filed: fileGuess(g, catCalib) } : null,
      chips, evidence: ev(g?.evidence ?? []), eventId: ctx.events.get(t.id)?.id ?? null,
    });
  }

  const peersOf = (eid: string, amount: number) => links.filter((l) => l.expense_id === eid &&
    l.status !== "rejected" && Math.abs(l.amount - amount) < 0.01).length;
  const linkItem = (v: LinkView, state: LinkItem["state"]): LinkItem => {
    const others = summary.review.filter((o) => o.expense_id === v.expense_id && o.id !== v.id)
      .map((o) => o.repayment_id);
    const evIds = ctx.events.get(v.repayment_id)?.members.filter((id) => id !== v.repayment_id && id !== v.expense_id);
    return {
      linkId: v.id, repaymentId: v.repayment_id, date: v.repayment.posted_date, amount: v.amount, person: v.person,
      personKey: v.personKey, memo: v.memo, state, expense: evidenceOf(v.expense, aliasOf), score: v.score,
      kind: linkKind(v.reasons), reasons: v.reasons,
      chips: linkChips(v.reasons, v.repayment, v.expense, peersOf(v.expense_id, v.amount)),
      evidence: ev([...others, ...(evIds ?? [])]).slice(0, 2), candidates: [],
      eventId: ctx.events.get(v.repayment_id)?.id ?? null,
    };
  };
  const linkItems = [
    ...summary.review.map((v) => linkItem(v, "suggested")),
    ...summary.autoLinked.map((v) => linkItem(v, "auto")),
    ...summary.unmatched.filter((u) => p2pOf(u.repayment)).map((u): LinkItem => {
      const p = p2pOf(u.repayment)!;
      return {
        linkId: null, repaymentId: u.repayment.id, date: u.repayment.posted_date, amount: u.remaining,
        person: u.person, personKey: p.personKey, memo: u.memo, state: "none", expense: null, score: null,
        kind: "no match", reasons: [], chips: u.candidates.length ? [] : ["no purchase in the 60 days before"],
        evidence: [], eventId: ctx.events.get(u.repayment.id)?.id ?? null,
        candidates: u.candidates.slice(0, 3).map((c) => ({
          ...evidenceOf(c.expense, aliasOf), score: c.score, reasons: c.reasons,
          why: linkChips(c.reasons, u.repayment, c.expense, 1).filter((x) => !/after the purchase$/.test(x))
            .join(", "),
        })),
      };
    }),
  ];

  const people: Record<string, PersonNote> = {};
  for (const s of ctx.people.values()) {
    const lean = s.lean === "you pay" ? "you usually pay them" : s.lean === "pays you" ? "they usually pay you" :
      "you pay each other";
    people[s.key] = {
      key: s.key,
      line: `sent you ${money(s.received)} in ${s.nIn} · you sent ${money(s.sent)} in ${s.nOut} · ${lean}`,
    };
  }
  const rows = (target: CalibrationRow["target"], m: Map<string, Tally>) =>
    [...m].map(([kind, t]) => ({ target, kind, yes: t.yes, no: t.no }));
  return {
    payments, links: linkItems, people,
    calibration: [...rows("category", catCalib), ...rows("link", calibrateLinks(links))],
  };
}
