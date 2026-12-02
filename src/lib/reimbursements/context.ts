/**
 * Context around person-to-person payments, built from the ledger alone: events (payments and purchases that
 * belong to one outing), per-person history (who usually pays whom), and calibration (how often the owner
 * accepted each kind of evidence). The categorizer, the matcher and the review page read it. Pure functions
 * with no outside calls; nothing here leaves the server.
 */
import { primaryOf } from "@/lib/categories";
import { memoHit, NOT_REPAYMENT, namesMerchant, p2pOf, tokens, type MatchTxn } from "./p2p";

/** Rows that sit this many days apart or less can share an event, and an event never spans more. */
const EVENT_DAYS = 3;
/** A purchase this large or more paid back by 2+ people within `GROUP_DAYS` anchors an event. */
const GROUP_MIN = 40, GROUP_DAYS = 4;

export interface TxnEvent {
  id: string;
  members: string[];
  /** Person keys of the P2P rows in the event. */
  people: string[];
  /** The purchase 2+ people paid back right after, or that a memo names, else null. */
  anchor: string | null;
  /** Plain-words reasons the rows were joined, such as `shared "tahoe"` or `3 people paid within 4d`. */
  why: string[];
}

export interface PersonStats {
  key: string;
  sent: number;
  received: number;
  nOut: number;
  nIn: number;
  /** "pays you" when they sent 2x as many payments as you sent them, "you pay" for the reverse. */
  lean: "pays you" | "you pay" | "both ways";
}

export interface Context {
  byId: Map<string, MatchTxn>;
  /** Event per member row id; rows in no event are absent. */
  events: Map<string, TxnEvent>;
  people: Map<string, PersonStats>;
}

/** Returns the day a row happened: the authorized date when the feed has one, else the posted date. */
export function dayOf(t: MatchTxn): number {
  return Date.parse(t.authorized_date ?? t.posted_date) / 86_400_000;
}

/** Tells whether a row is a purchase a friend could pay back: a non-transfer outflow from a bank or card. */
export function isPurchase(t: MatchTxn, min = 5): boolean {
  return -t.amount >= min && !t.is_transfer && /^(depository|credit)$/.test(t.account_kind) && !p2pOf(t) &&
    !/^(TRANSFER_|LOAN_PAYMENTS|INCOME)/.test(t.category_id ?? "");
}

/** Lists the emoji in a memo. */
function emojiOf(memo: string): string[] {
  return memo.match(/\p{Extended_Pictographic}/gu) ?? [];
}

/**
 * Groups rows into events. Two P2P rows within 3 days join when they involve the same person, share a memo
 * word of 4+ letters or share an emoji; a P2P row joins a purchase its memo names; a purchase of $40+ joins
 * the inflows from 2+ different people that arrive within 4 days after it, when each is smaller than the
 * purchase, together they do not exceed it, and every memo points at the purchase's category. (Measured on
 * the owner's 2 years of rows: without the memo rule, inflows shifted by random weeks formed nearly as many
 * such groups as the real dates, so timing alone is coincidence.) An event never spans
 * more than 3 days of P2P rows, so a person paid every few days does not chain into one long event.
 */
export function buildEvents(txns: MatchTxn[]): Map<string, TxnEvent> {
  const p2p = txns.filter((t) => p2pOf(t)).sort((a, b) => dayOf(a) - dayOf(b));
  const parent = new Map<string, string>(), span = new Map<string, [number, number]>();
  const why = new Map<string, Set<string>>(), anchor = new Map<string, string>();
  const root = (id: string): string => {
    let r = id;
    while (parent.get(r) !== r) r = parent.get(r)!;
    parent.set(id, r);
    return r;
  };
  const add = (t: MatchTxn) => {
    if (parent.has(t.id)) return;
    parent.set(t.id, t.id);
    span.set(t.id, [dayOf(t), dayOf(t)]);
  };
  const join = (a: MatchTxn, b: MatchTxn, reason: string, force = false) => {
    add(a);
    add(b);
    const [ra, rb] = [root(a.id), root(b.id)];
    const [sa, sb] = [span.get(ra)!, span.get(rb)!];
    const s: [number, number] = [Math.min(sa[0], sb[0]), Math.max(sa[1], sb[1])];
    if (ra !== rb && !force && s[1] - s[0] > EVENT_DAYS) return;
    if (ra !== rb) {
      parent.set(rb, ra);
      span.set(ra, s);
      why.set(ra, new Set([...(why.get(ra) ?? []), ...(why.get(rb) ?? [])]));
      if (anchor.has(rb) && !anchor.has(ra)) anchor.set(ra, anchor.get(rb)!);
    }
    why.set(ra, (why.get(ra) ?? new Set()).add(reason));
  };

  for (let i = 0; i < p2p.length; i++) {
    const a = p2p[i]!, pa = p2pOf(a)!, ta = [...tokens(pa.memo)].filter((w) => w.length >= 4), ea = emojiOf(pa.memo);
    for (let j = i + 1; j < p2p.length && dayOf(p2p[j]!) - dayOf(a) <= EVENT_DAYS; j++) {
      const b = p2p[j]!, pb = p2pOf(b)!;
      if (pa.personKey && pa.personKey === pb.personKey) {
        join(a, b, "same person");
        continue;
      }
      const tb = tokens(pb.memo), word = ta.find((w) => tb.has(w));
      const emoji = !word ? ea.find((e) => emojiOf(pb.memo).includes(e)) : undefined;
      if (word || emoji) join(a, b, `shared "${word ?? emoji}"`);
    }
  }

  const purchases = txns.filter((t) => isPurchase(t)).sort((a, b) => dayOf(a) - dayOf(b));
  for (const e of purchases) {
    const near = p2p.filter((r) => Math.abs(dayOf(r) - dayOf(e)) <= GROUP_DAYS);
    for (const r of near) {
      const word = namesMerchant(tokens(p2pOf(r)!.memo), `${e.merchant_norm} ${e.merchant_raw ?? ""}`);
      if (word) {
        join(e, r, `memo names ${e.merchant_raw ?? e.merchant_norm}`, true);
        if (!anchor.has(root(e.id))) anchor.set(root(e.id), e.id);
      }
    }
    if (-e.amount < GROUP_MIN) continue;
    const cat = primaryOf(e.category_id)?.id;
    const ins = near.filter((r) => {
      const gap = dayOf(r) - dayOf(e), m = p2pOf(r)!.memo, hit = memoHit(m)?.category;
      return r.amount > 0 && gap >= 0 && gap <= GROUP_DAYS && r.amount < -e.amount - 0.01 && !NOT_REPAYMENT.test(m) &&
        !!hit && hit === cat;
    });
    const people = new Set(ins.map((r) => p2pOf(r)!.personKey));
    const sum = ins.reduce((a, r) => a + r.amount, 0);
    if (people.size < 2 || sum > -e.amount + 0.01) continue;
    const label = `${people.size} people paid within ${GROUP_DAYS}d of ${e.merchant_raw ?? e.merchant_norm}`;
    for (const r of ins) join(e, r, label, true);
    anchor.set(root(e.id), e.id);
  }

  const groups = new Map<string, string[]>();
  for (const id of parent.keys()) groups.set(root(id), [...(groups.get(root(id)) ?? []), id]);
  const byId = new Map(txns.map((t) => [t.id, t]));
  const out = new Map<string, TxnEvent>();
  for (const [r, members] of groups) {
    if (members.length < 2) continue;
    const ev: TxnEvent = {
      id: r, members, anchor: anchor.get(r) ?? null, why: [...(why.get(r) ?? [])],
      people: [...new Set(members.map((id) => p2pOf(byId.get(id)!)?.personKey).filter((k): k is string => !!k))],
    };
    for (const id of members) out.set(id, ev);
  }
  return out;
}

/**
 * Returns the category most of an event's other rows point at: purchases by their category, payments the
 * owner sorted by theirs (weight 2), and memos by the lexicon. Needs 60% of the votes; null otherwise.
 */
export function eventCategory(ev: TxnEvent, byId: Map<string, MatchTxn>, skip: string): string | null {
  const votes = new Map<string, number>();
  for (const id of ev.members) {
    const t = byId.get(id);
    if (!t || id === skip) continue;
    const p = p2pOf(t);
    const user = p && t.amount < 0 && t.category_source === "user" ? primaryOf(t.category_id) : undefined;
    const own = primaryOf(t.category_id);
    const cat = user?.kind === "expense" ? user.id :
      p ? memoHit(p.memo)?.category : own?.kind === "expense" ? own.id : null;
    if (cat) votes.set(cat, (votes.get(cat) ?? 0) + (user ? 2 : 1));
  }
  const total = [...votes.values()].reduce((a, b) => a + b, 0);
  const [top] = [...votes].sort((a, b) => b[1] - a[1]);
  return top && top[1] / total >= 0.6 ? top[0] : null;
}

/** Tallies, per person, what the owner sent and received and who usually pays whom. */
export function personStats(txns: MatchTxn[]): Map<string, PersonStats> {
  const out = new Map<string, PersonStats>();
  for (const t of txns) {
    const p = p2pOf(t);
    if (!p?.personKey) continue;
    const s = out.get(p.personKey) ??
      { key: p.personKey, sent: 0, received: 0, nOut: 0, nIn: 0, lean: "both ways" as PersonStats["lean"] };
    if (t.amount < 0) {
      s.sent += -t.amount;
      s.nOut++;
    } else {
      s.received += t.amount;
      s.nIn++;
    }
    s.lean = s.nIn >= 2 * Math.max(1, s.nOut) ? "pays you" :
      s.nOut >= 2 * Math.max(1, s.nIn) ? "you pay" : "both ways";
    out.set(p.personKey, s);
  }
  return out;
}

/**
 * Returns `history` with each `filed` row in place of its stale copy (or appended when new) and the `gone` ids
 * dropped. A sync loads its history once and refiles each Item's categorized rows into it, so the next Item's
 * context sees a purchase the previous Item just filed as filed.
 */
export function refile(history: MatchTxn[], filed: MatchTxn[], gone: Set<string> = new Set()): MatchTxn[] {
  const byId = new Map(filed.map((t) => [t.id, t]));
  const kept = history.filter((t) => !gone.has(t.id)).map((t) => byId.get(t.id) ?? t);
  const seen = new Set(kept.map((t) => t.id));
  return [...kept, ...filed.filter((t) => !seen.has(t.id) && !gone.has(t.id))];
}

/** Builds the full context once per run, so every row's lookups are map reads. */
export function buildContext(txns: MatchTxn[]): Context {
  return { byId: new Map(txns.map((t) => [t.id, t])), events: buildEvents(txns), people: personStats(txns) };
}

/** Accepted and rejected owner decisions for one kind of evidence. */
export interface Tally { yes: number; no: number }

/** Decisions needed before a kind of evidence sets its own threshold instead of the fixed one. */
export const CALIBRATE_MIN = 10;

/**
 * Decides whether evidence of one kind may act without review. With 10+ owner decisions on the kind, it may
 * when the owner accepted 90%+ of them; with fewer, the caller's fixed rule (`fallback`) decides.
 */
export function trusted(t: Tally | undefined, fallback: boolean): boolean {
  const n = (t?.yes ?? 0) + (t?.no ?? 0);
  return n >= CALIBRATE_MIN ? t!.yes / n >= 0.9 : fallback;
}
