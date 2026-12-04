/**
 * Reimbursement matching: links P2P repayments (Venmo, Zelle, PayPal and Cash App inflows from a person)
 * to the purchase they pay back, and suggests categories for payments to people. Everything here is a pure
 * function, so the pipeline, the page and the tests share one implementation. Amounts follow the ledger
 * convention: negative = money leaves the account.
 */
import { primaryOf } from "@/lib/categories";
import {
  buildContext, CALIBRATE_MIN, dayOf, eventCategory, isPurchase, trusted, type Context, type Tally,
} from "./context";
import { memoHit, namesMerchant, NOT_REPAYMENT, p2pOf, tokens, type MatchTxn, type P2P } from "./p2p";

export { memoCategory, memoHit, p2pOf, personKey, walletLine } from "./p2p";
export type { MatchTxn, P2P, P2PFields } from "./p2p";

export interface MatchOptions {
  /** A repayment may arrive this many days before the purchase posts. */
  beforeDays: number;
  afterDays: number;
  minExpense: number;
  autoConfirm: number;
  suggest: number;
  /** Auto-confirm needs the runner-up purchase to score at least this much lower. */
  margin: number;
}

export const MATCH_DEFAULTS: MatchOptions = {
  beforeDays: 5, afterDays: 60, minExpense: 5, autoConfirm: 0.75, suggest: 0.45, margin: 0.1,
};

/** Money sent to a person and returned by them (or the reverse) within this many days is a wash. */
const WASH_DAYS = 7;

/**
 * Describes how a repayment relates to a purchase total: the whole amount ("full"), an equal share to the
 * cent ("clean"), or a share a friend rounded to the nearest 50 cents ("rounded"). `n` counts the people
 * sharing, payer included. Returns null for an arbitrary partial amount.
 */
export function splitOf(total: number, part: number): { n: number; kind: "full" | "clean" | "rounded" } | null {
  if (Math.abs(part - total) <= 0.01) return { n: 1, kind: "full" };
  const n = Math.round(total / part);
  if (n < 2 || n > 12) return null;
  const off = Math.abs(part - total / n);
  if (off <= 0.011) return { n, kind: "clean" };
  return off <= 1 && Math.abs(part * 2 - Math.round(part * 2)) < 0.001 ? { n, kind: "rounded" } : null;
}

export interface Scored {
  expense_id: string;
  score: number;
  /** People sharing the purchase when the amount is an equal share, else null. */
  n: number | null;
  reasons: string[];
}

/**
 * What the owner's past decisions say: categories chosen per payee and per memo word, as weighted counts,
 * plus up to 3 example row ids per key so the review page can show the decision it learned from.
 */
export interface Learned {
  person: Map<string, Map<string, number>>;
  token: Map<string, Map<string, number>>;
  examples: Map<string, string[]>;
  /** `t:word|category` keys the owner chose one row at a time, which a memo word needs before it files. */
  direct: Set<string>;
}

/**
 * Tallies decided payments to people (category set by the owner, weight 2, or by a reviewed model pass or an
 * owner's bulk accept, weight 1) by payee and by memo word. Lexicon output is left out, so the lexicon never
 * confirms itself.
 * `skip` leaves one row out, which is how calibration asks what the engine would have guessed without it.
 */
export function learnP2P(txns: MatchTxn[], skip?: string): Learned {
  const out: Learned = { person: new Map(), token: new Map(), examples: new Map(), direct: new Set() };
  for (const t of txns) {
    const bulk = t.category_confidence === BULK_CONFIDENCE;
    // An owner row still waiting for review (a cleared transfer keeps the engine's category) is no decision yet.
    const w = t.category_source === "user" ? (t.needs_review === true ? 0 : bulk ? 1 : 2) :
      t.category_source === "llm" ? 1 : 0;
    const cat = primaryOf(t.category_id);
    if (!w || t.id === skip || t.amount >= 0 || !cat || cat.kind !== "expense") continue;
    const p = p2pOf(t);
    if (!p) continue;
    const keys = [[out.person, p.personKey, "p"] as const,
      ...[...tokens(p.memo)].map((x) => [out.token, x, "t"] as const)];
    for (const [m, k, tag] of keys) {
      if (!k) continue;
      const c = m.get(k) ?? new Map<string, number>();
      m.set(k, c.set(cat.id, (c.get(cat.id) ?? 0) + w));
      out.examples.set(`${tag}:${k}`, [t.id, ...(out.examples.get(`${tag}:${k}`) ?? [])].slice(0, 3));
      if (w === 2) out.direct.add(`${tag}:${k}|${cat.id}`);
    }
  }
  return out;
}

/** The kinds of evidence a category guess can rest on, strongest first. Calibration counts per kind. */
export type GuessKind = "memo keyword" | "memo word" | "event" | "person";

export interface Guess {
  category: string;
  confidence: number;
  kind: GuessKind;
  /** The evidence in plain words, such as `memo: "sushi"`. */
  reason: string;
  /** Row ids that back the guess: earlier payments the owner sorted, or the event's other rows. */
  evidence: string[];
}

/**
 * Suggests a category for a payment to a person, strongest evidence first: a memo keyword or emoji
 * (0.7), a memo word the owner sorted the same way before (0.65 at weight 4, which takes 2+ separate payments,
 * else 0.55), the category most of the payment's event points at (0.55, needs `t` and `ctx`), then the payee's
 * usual category (0.5). `fileGuess` decides which
 * guesses are filed and which wait in the review queue as suggestions.
 */
export function guessP2P(p: P2P, l: Learned, t?: MatchTxn, ctx?: Context): Guess | null {
  const lex = memoHit(p.memo);
  if (lex) {
    const reason = `memo: "${lex.word}"`;
    return { category: lex.category, confidence: 0.7, kind: "memo keyword", reason, evidence: [] };
  }
  const best = (c: Map<string, number> | undefined, min: number) => {
    const [top] = [...(c ?? [])].sort((a, b) => b[1] - a[1]);
    const sum = [...(c?.values() ?? [])].reduce((x, y) => x + y, 0);
    return top && top[1] >= min && top[1] / sum >= 0.7 ? top : null;
  };
  for (const w of tokens(p.memo)) {
    const top = best(l.token.get(w), 2);
    if (top) {
      // One decision suggests; weight 4 with 1+ one-at-a-time owner choice files, so a single choice, a bulk
      // click or model passes alone never file other payments.
      const files = top[1] >= 4 && l.direct.has(`t:${w}|${top[0]}`);
      return {
        category: top[0], confidence: files ? 0.65 : 0.55, kind: "memo word",
        reason: `you sorted "${w}" this way before`,
        evidence: l.examples.get(`t:${w}`) ?? [],
      };
    }
  }
  const ev = t && ctx?.events.get(t.id);
  const evCat = ev ? eventCategory(ev, ctx!.byId, t!.id) : null;
  if (ev && evCat) {
    return {
      category: evCat, confidence: 0.55, kind: "event",
      reason: `same outing: ${ev.why.slice(0, 2).map((w) => (w === "same person" ? "more payments with them" : w))
        .join(", ")}`,
      evidence: ev.members.filter((id) => id !== t!.id).slice(0, 3),
    };
  }
  const usual = best(l.person.get(p.personKey), 3);
  return usual ? {
    category: usual[0], confidence: 0.5, kind: "person", reason: "usual category for this person",
    evidence: l.examples.get(`p:${p.personKey}`) ?? [],
  } : null;
}

/**
 * Decides whether a guess is filed without review. Outing and usual-person guesses never are: a person's other
 * payments make their record look better than it is. For memo guesses, a kind the owner decided 10+ times is
 * filed when they accepted 90%+ of it; otherwise a guess of 0.6 or more is filed.
 */
export function fileGuess(g: Guess, calib: Map<string, Tally>): boolean {
  return g.kind !== "event" && g.kind !== "person" && trusted(calib.get(g.kind), g.confidence >= 0.6);
}

/** The confidence a category set in a 1-click bulk accept is stored with, so calibration can leave it out. */
export const BULK_CONFIDENCE = 0.99;

/**
 * Counts how often the owner kept the engine's guess, per kind of evidence: for every payment to a person
 * the owner categorized one at a time, it reruns the guess without that row's own lesson and compares primary
 * categories. Bulk accepts are left out, since 1 click on 10 rows is 1 decision.
 */
export function calibrateCategories(txns: MatchTxn[], ctx: Context = buildContext(txns)): Map<string, Tally> {
  const out = new Map<string, Tally>();
  for (const t of txns) {
    const p = t.amount < 0 && t.category_source === "user" && t.category_confidence !== BULK_CONFIDENCE &&
      t.needs_review !== true ?
      p2pOf(t) : null;
    const g = p && guessP2P(p, learnP2P(txns, t.id), t, ctx);
    if (!g) continue;
    const tally = out.get(g.kind) ?? { yes: 0, no: 0 };
    if (g.category === primaryOf(t.category_id)?.id) tally.yes++;
    else tally.no++;
    out.set(g.kind, tally);
  }
  return out;
}

const BACK = "same person sent the same amount back", PEERS = "same share from others";
const GROUP = "several people paid right after", NAMES = "memo names merchant", LIKE = "memo resembles merchant";
const THEIRS = "payment you sent to someone", FITS = "memo fits category", ELSEWHERE = "memo points elsewhere";
/** Added to a link's reasons when the owner confirmed it with others in 1 click; calibration leaves it out. */
export const BULK = "bulk accept";
/** A payment sent to someone counts as the owner's own purchase only from this size (rent sent to a landlord). */
const THEIRS_MIN = 200;

/**
 * Ranks every purchase a repayment could be paying back, best first. Score = 0.45 amount fit +
 * 0.35 memo fit + 0.20 date fit, minus 0.15 when the memo names a different category than the purchase.
 * Amount fit: equal share 1, full amount 0.8, rounded share 0.7, other partial 0.3. Memo fit: names the
 * merchant 1, resembles it 0.85, fits the category 0.7, no memo 0.25, unrelated memo 0.15. Date fit: 1 on
 * the day, 0.93 at a week, 0.3 at the end of the window, 0.7 when the repayment came first. A purchase that
 * 2+ people paid back within days (an event anchor in `ctx`) gains 0.1 when the share is not an exact one.
 * A purchase qualifies when it is a non-transfer outflow of at least `minExpense`, no smaller than the
 * repayment, and dated from `beforeDays` after to `afterDays` before the repayment. A payment the owner sent
 * to a person is usually the owner's share of that person's purchase: it is a wash when the same person returns
 * the exact amount within a week (either order), a candidate when both memos share a word, and otherwise
 * carries the "payment you sent" reason, which `matchReimbursements` drops unless it is $200+ and 2+ people
 * paid an equal share of it (rent paid to a landlord by Zelle).
 * `loose` drops the size rule for the manual picker, where one deposit (a Venmo cash-out) can cover several.
 */
export function rankExpenses(
  r: MatchTxn, txns: MatchTxn[], o: MatchOptions = MATCH_DEFAULTS, loose = false, ctx?: Context,
): Scored[] {
  const rp = p2pOf(r), note = rp?.memo ?? "", who = rp?.personKey;
  if (r.amount <= 0 || (!loose && NOT_REPAYMENT.test(note))) return [];
  const memoTok = tokens(note), memoCat = memoHit(note)?.category, anchor = ctx?.events.get(r.id)?.anchor;
  const out: Scored[] = [];
  for (const e of txns) {
    const total = -e.amount, ep = p2pOf(e);
    if (total < o.minExpense || (!loose && r.amount > total + 0.01) || e.is_transfer) continue;
    if (!/^(depository|credit)$/.test(e.account_kind)) continue;
    if (!ep && !isPurchase(e, o.minExpense)) continue;
    const gap = Date.parse(r.posted_date) / 86_400_000 - dayOf(e);
    // The category the purchase is for: a payment's own memo (its category may be an unreviewed guess), else
    // the row's category.
    const eCat = ep ? memoHit(ep.memo)?.category : primaryOf(e.category_id)?.id;
    const clash = !!memoCat && !!eCat && memoCat !== eCat;
    // A wash needs memos that agree: $20 "tix" back is not the return of a $20 "pizza" payment.
    const back = !!who && ep?.personKey === who && Math.abs(total - r.amount) < 0.01 &&
      Math.abs(gap) <= WASH_DAYS && !clash;
    if (!back && (gap < -o.beforeDays || gap > o.afterDays)) continue;
    // A payment sent to someone else counts as the owner's purchase when it shares a specific memo word (5+
    // letters, not a food word like "dinner" that recurs every week) with the repayment.
    const theirs = !!ep && !back &&
      ![...tokens(ep.memo)].some((w) => memoTok.has(w) && w.length >= 5 && memoHit(w)?.category !== "FOOD_AND_DRINK");

    const reasons: string[] = [];
    const split = r.amount > total + 0.01 ? null : splitOf(total, r.amount);
    const amt = !split ? 0.3 : split.kind === "clean" ? 1 : split.kind === "full" ? 0.8 : 0.7;
    reasons.push(
      !split ? "partial amount" : split.kind === "full" ? "full amount" : `${split.kind} 1/${split.n} share`,
    );

    let memo = note ? 0.15 : 0.25, penalty = 0;
    const named = namesMerchant(memoTok, `${e.merchant_norm} ${e.merchant_raw ?? ""}`);
    if (named && tokens(`${e.merchant_norm} ${e.merchant_raw ?? ""}`).has(named)) {
      memo = 1;
      reasons.push(NAMES);
    } else if (named) {
      memo = 0.85;
      reasons.push(LIKE);
    } else if (memoCat && memoCat === eCat) {
      memo = 0.7;
      reasons.push(FITS);
    } else if (clash) {
      memo = 0;
      penalty = 0.15;
      reasons.push(ELSEWHERE);
    }

    const date = gap < 0 ? 0.7 : gap <= 7 ? 1 - 0.01 * gap : 0.93 - 0.63 * ((gap - 7) / (o.afterDays - 7));
    reasons.push(gap < 0 ? "paid before purchase posted" : `${Math.round(gap)}d after`);
    if (back) reasons.push(BACK);
    if (theirs) reasons.push(THEIRS);
    // Unequal shares from 2+ people right after a purchase; equal shares already earn the peers bonus.
    const group = anchor === e.id && split?.kind !== "clean";
    if (group) reasons.push(GROUP);
    const score = back ? 0.95 : Math.max(0, 0.45 * amt + 0.35 * memo + 0.2 * date - penalty + (group ? 0.1 : 0));
    out.push({ expense_id: e.id, score: Math.min(1, score), n: split && split.n > 1 ? split.n : null, reasons });
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * Names the strongest kind of evidence in a link's reasons, the unit calibration counts: "wash", "memo names
 * merchant", "same share from others", "group after purchase", "memo fits category", "even share",
 * "full amount", or "amount and date". Reasons stored by older engine versions map the same way.
 */
export function linkKind(reasons: string[]): string {
  const has = (x: string) => reasons.includes(x);
  if (has(BACK)) return "wash";
  if (has(NAMES)) return NAMES;
  if (has(PEERS)) return PEERS;
  if (has(GROUP)) return "group after purchase";
  if (has(LIKE)) return LIKE;
  if (has("memo fits category")) return "memo fits category";
  if (reasons.some((x) => /^(clean|rounded) 1\//.test(x))) return "even share";
  return has("full amount") ? "full amount" : "amount and date";
}

export interface ExistingLink {
  expense_id: string;
  repayment_id: string;
  amount: number;
  status: "suggested" | "confirmed" | "rejected";
  /** "user" marks a link the owner confirmed or rejected, which is what the matcher learns from. */
  source?: string;
  reasons?: string[];
}

/** The reason on a link made by hand (the page's manual link, the MCP `link_repayment` tool). */
export const HAND = "linked by hand";
/** Marks a link a model confirmed or rejected in chat without the owner's word: still `auto`, never rebuilt. */
export const CHAT = "decided in chat";

/**
 * Returns true when a link is the matcher's own work, which each run may replace or delete: automatic, not
 * rejected, not made by hand and not decided in chat (such a link stays `auto` until the owner decides it, yet
 * the matcher must not rebuild or drop it).
 */
export function engineLink(l: ExistingLink): boolean {
  return l.source === "auto" && l.status !== "rejected" && !l.reasons?.includes(HAND) && !l.reasons?.includes(CHAT);
}

/** Counts the owner's confirmed and rejected links per kind of evidence. */
export function calibrateLinks(existing: ExistingLink[]): Map<string, Tally> {
  const out = new Map<string, Tally>();
  for (const l of existing) {
    if (l.source !== "user" || l.status === "suggested" || !l.reasons?.length || l.reasons.includes(BULK)) continue;
    const k = linkKind(l.reasons), tally = out.get(k) ?? { yes: 0, no: 0 };
    if (l.status === "confirmed") tally.yes++;
    else tally.no++;
    out.set(k, tally);
  }
  return out;
}

export interface ProposedLink {
  expense_id: string;
  repayment_id: string;
  amount: number;
  status: "suggested" | "confirmed";
  score: number;
  reasons: string[];
}

/**
 * Proposes one link per unlinked repayment. Confirmed links are never recomputed, and a repayment with a
 * rejected link is left for the owner to link by hand. Equal shares of one purchase from 2+ different
 * people raise each other's score, and so does a payee and merchant the owner linked before (a pair the
 * owner rejected loses score). Links are assigned best score first and never exceed what is left of the
 * purchase. A link is auto-confirmed only with proof, beating the runner-up purchase by `margin` and applying
 * in full. Proof is the owner's track record when they decided 10+ links of the same kind (90%+ confirmed,
 * then a score of `suggest` + 0.15 is enough); with fewer decisions it is the fixed rule: the memo names the
 * merchant, the same person sent the same amount back, or 2+ people paid the same clean share (score 0.8+),
 * with a score of `autoConfirm`. Anything else at `suggest` or above waits for review. Only repayments posted
 * on or after `since` get a proposal; older rows serve as purchase candidates, so a rerun over a short window
 * never rematches an old repayment against a partial list of purchases.
 */
export function matchReimbursements(
  txns: MatchTxn[], existing: ExistingLink[], o: MatchOptions = MATCH_DEFAULTS, since = "",
  ctx: Context = buildContext(txns),
): ProposedLink[] {
  const linked = new Set<string>(), left = new Map<string, number>();
  for (const t of txns) if (t.amount < 0) left.set(t.id, -t.amount);
  for (const l of existing) {
    if (l.status !== "suggested") linked.add(l.repayment_id);
    if (l.status !== "confirmed") continue;
    left.set(l.expense_id, (left.get(l.expense_id) ?? 0) - l.amount);
  }

  const byId = ctx.byId;
  const ranks = new Map<string, Scored[]>(), peers = new Map<string, Set<string>>();
  const addPeer = (eid: string, r: MatchTxn) => {
    const k = `${eid}|${r.amount.toFixed(2)}`;
    peers.set(k, (peers.get(k) ?? new Set()).add(p2pOf(r)!.personKey));
  };
  // A confirmed full share from someone is a peer too, so the 2nd roommate's rent share still sees the 1st.
  for (const l of existing) {
    const r = byId.get(l.repayment_id);
    if (l.status === "confirmed" && r && p2pOf(r) && Math.abs(r.amount - l.amount) < 0.01) addPeer(l.expense_id, r);
  }
  for (const r of txns) {
    if (r.amount <= 0 || r.posted_date < since || linked.has(r.id) || !p2pOf(r)) continue;
    const list = rankExpenses(r, txns, o, false, ctx);
    if (!list.length) continue;
    ranks.set(r.id, list);
    // Only a repayment's best purchase counts it as a peer, so an unrelated $25 weeks later is not one.
    const top = list[0]!;
    if (top.n) addPeer(top.expense_id, r);
  }
  for (const [rid, list] of ranks) {
    for (const s of list) {
      if (!s.n || (peers.get(`${s.expense_id}|${byId.get(rid)!.amount.toFixed(2)}`)?.size ?? 0) < 2) continue;
      s.score = Math.min(1, s.score + 0.1);
      s.reasons.push(PEERS);
    }
    const kept = list.filter((s) => !s.reasons.includes(THEIRS) ||
      (s.reasons.includes(PEERS) && -byId.get(s.expense_id)!.amount >= THEIRS_MIN));
    if (kept.length) ranks.set(rid, kept.sort((a, b) => b.score - a.score));
    else ranks.delete(rid);
  }

  // What the owner decided before: per payee and merchant, and per kind of evidence.
  const pairOf = (rid: string, eid: string) =>
    `${p2pOf(byId.get(rid)!)?.personKey}|${byId.get(eid)!.merchant_norm}`;
  const pairYes = new Map<string, number>(), calib = calibrateLinks(existing);
  for (const l of existing) {
    if (l.source !== "user" || l.status === "suggested") continue;
    if (!byId.has(l.repayment_id) || !byId.has(l.expense_id)) continue;
    const k = pairOf(l.repayment_id, l.expense_id);
    pairYes.set(k, (pairYes.get(k) ?? 0) + (l.status === "confirmed" ? 1 : -1));
  }
  for (const [rid, list] of ranks) {
    for (const s of list) {
      const seen = pairYes.get(pairOf(rid, s.expense_id)) ?? 0;
      if (!seen) continue;
      s.score = Math.max(0, Math.min(1, s.score + (seen > 0 ? 0.15 : -0.25)));
      s.reasons.push(seen > 0 ? "you linked this person and merchant before" : "you rejected this pair before");
    }
    list.sort((a, b) => b.score - a.score);
  }

  const pairs = [...ranks].flatMap(
    ([rid, list]) => list.map((s, i) => ({ rid, s, next: list[i + 1]?.score ?? 0 })),
  );
  const out: ProposedLink[] = [];
  for (const { rid, s, next } of pairs.sort((a, b) => b.s.score - a.s.score)) {
    const room = left.get(s.expense_id) ?? 0;
    if (linked.has(rid) || s.score < o.suggest || room < 0.01) continue;
    const full = byId.get(rid)!.amount, amount = Math.round(Math.min(full, room) * 100) / 100;
    const has = (x: string) => s.reasons.includes(x), tally = calib.get(linkKind(s.reasons));
    // Peers prove a link only with a memo that names the merchant or fits its category, and a memo that points
    // at another category stops every proof.
    const peerProof = has(PEERS) && s.reasons.some((x) => /^clean/.test(x)) && s.score >= 0.8 &&
      (has(NAMES) || has(LIKE) || has(FITS));
    const fixed = (has(NAMES) || has(BACK) || peerProof) && s.score >= o.autoConfirm;
    const learned = (tally?.yes ?? 0) + (tally?.no ?? 0) >= CALIBRATE_MIN;
    // A track record only counts for a link with evidence of its own: a memo tie or a wash.
    const own = has(NAMES) || has(LIKE) || has(FITS) || has(BACK);
    const proof = !has(ELSEWHERE) && trusted(tally, fixed) && (!learned || (own && s.score >= o.suggest + 0.15));
    const sure = proof && s.score - next >= o.margin && amount === full;
    linked.add(rid);
    left.set(s.expense_id, room - amount);
    out.push({
      expense_id: s.expense_id, repayment_id: rid, amount, status: sure ? "confirmed" : "suggested",
      score: Math.round(s.score * 1000) / 1000, reasons: s.reasons,
    });
  }
  return out;
}
