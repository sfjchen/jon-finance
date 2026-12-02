/**
 * Reimbursement matching: links P2P repayments (Venmo, Zelle, PayPal and Cash App inflows from a person)
 * to the purchase they pay back. Everything here is a pure function, so the pipeline, the page and the
 * tests share one implementation. Amounts follow the ledger convention: negative = money leaves the account.
 */
import { primaryOf } from "@/lib/categories";

/** The transaction fields the matcher reads, joined with the account's institution and kind. */
export interface MatchTxn {
  id: string;
  institution: string;
  account_kind: string;
  posted_date: string;
  authorized_date: string | null;
  amount: number;
  raw_description: string;
  merchant_raw: string | null;
  merchant_norm: string;
  category_id: string | null;
  /** How the category was set ("user", "llm", "rule", ...). Only `learnP2P` reads it. */
  category_source?: string | null;
  plaid_pfc_primary: string | null;
  is_transfer: boolean;
  raw: unknown;
}

export type P2PFields = Pick<
  MatchTxn,
  "institution" | "account_kind" | "raw_description" | "merchant_raw" | "plaid_pfc_primary" | "is_transfer" | "raw"
>;

export interface P2P {
  rail: "venmo" | "zelle" | "paypal" | "cashapp";
  /** Counterparty as the feed spells it, or null when the feed does not carry one. */
  person: string | null;
  /** `personKey(person)`, so "DOE JANE" and "Jane Doe" are one person. */
  personKey: string;
  memo: string;
}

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

/**
 * Memo keywords and emoji mapped to a primary category. First match wins: rent, gifts and trips sit above
 * food, so "bday dinner" is a gift and "ski trip food" is travel, and food sits above "uber".
 */
const MEMO_LEXICON: Array<[RegExp, string]> = [
  [
    /\b(rent|utilit\w*|electric\w*|pg&?e|wifi|internet|comcast|xfinity|down payment)\b|[🏠🏡💡🔌]/iu,
    "RENT_AND_UTILITIES",
  ],
  [/\b(b-?day|birthday|gifts?|present|congrats|graduation|toy)\b|[🎂🎁🎓🎉🥳]/iu, "GENERAL_MERCHANDISE"],
  [
    /\b(airbnb|hotel|flights?|trip|vrbo|hostel|cabin|tahoe|vegas|ski\w*|miami|yosemite|island)\b|[✈🏨🏖⛷🏔]/iu,
    "TRAVEL",
  ],
  [new RegExp(
    "\\b(dinner|lunch|brunch|breakfast|food|gr[io]cer\\w*|costco|safeway|pizza|sush\\w*|ramen|boba|coffee|latte|" +
        "drinks?|bar|beer|tacos?|k?bbq|hot ?pot|doordash|uber ?eats|takeout|dessert|noodles?|mein+|chipotle|" +
        "popeyes|dosa|salad|sammich|sandwich|chicken|kimch\\w*|watermelon|snacks?|yum+|protein|milk|yogurt|" +
        "tiffins?|zhangliang\\w*|malatang|shots?)\\b|" +
        "[🍕🍜🍣🍔🌮🍻🍺🍷🧋☕🍱🥘🍝🍦🥡🍗🥟🛒🍉🥩🍹🍾🐓🥓🧀🍲]", "iu",
  ), "FOOD_AND_DRINK"],
  [
    /\b(uber|lyft|gas|ride|parking|tolls?|taxi|cab|zipcar|caltrain|bart|vro+m|bikes?)\b|[🚗🚕🚙⛽🏎🚲]/iu,
    "TRANSPORTATION",
  ],
  [new RegExp(
    "\\b(tickets?|tix|concert|movie|show|festival|museum|bowling|karaoke|arcade|poker|gambl\\w*|catan+|pool|" +
        "disney|nintendo|pokemon|golf|board ?game)\\b|[🎟🎫🎬🎤🎳🎢🎶⛳♠]", "iu",
  ), "ENTERTAINMENT"],
  [/\b(meds?|medicine|dramamine|pharmacy|doctor|dentist|copay)\b|[💊]/iu, "MEDICAL"],
  [/\b(spa|massage\w*|haircut|nails|salon)\b|[💇💅]/iu, "PERSONAL_CARE"],
];

/** Memos that say the money is a gift, so the matcher leaves the row for the owner to link by hand. */
const NOT_REPAYMENT = /\b(birthday|bday|gift|congrats|graduation)\b|[🎂🎁🎓]/iu;

const STOP = new Set([
  "the", "for", "and", "from", "with", "our", "your", "split", "share", "half", "thanks", "thank", "you", "pay",
  "payment", "money", "back", "last", "night", "inc", "llc", "restaurant", "store", "purchase",
]);

/** Returns the primary category a P2P memo points at, or null when no keyword or emoji matches. */
export function memoCategory(memo: string): string | null {
  for (const [re, cat] of MEMO_LEXICON) if (re.test(memo)) return cat;
  return null;
}

/** Splits text into lowercase word tokens of 3+ characters, minus filler words. */
function tokens(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)));
}

/** Builds the order-insensitive key for a person's name: uppercase letters only, words sorted. */
export function personKey(name: string): string {
  return name.toUpperCase().replace(/[^A-Z ]/g, " ").split(/\s+/).filter(Boolean).sort().join(" ");
}

/**
 * Splits a line written the way Plaid's wallet feed writes a payment between people, `Jane Doe "memo"`,
 * into its 2 parts. Returns null for any other line (purchases, transfers and cash-outs carry no quotes).
 */
export function walletLine(text: string): { person: string; memo: string } | null {
  const m = /^([^"“]{2,60}?)\s+[“"]([\s\S]*)[”"]\s*$/.exec(text.trim());
  return m ? { person: m[1]!.trim(), memo: m[2]!.trim() } : null;
}

/**
 * Classifies a row as a person-to-person payment and extracts the counterparty and memo.
 * Wallet rows (Venmo, PayPal, Cash App balance accounts) count unless they are merchant purchases;
 * bank rows count only when they are Zelle lines. Bank-side VENMO lines are funding or cash-out legs
 * of the wallet, not payments from a person, so they return null.
 */
export function p2pOf(t: P2PFields): P2P | null {
  if (t.is_transfer) return null;
  const raw = (t.raw ?? {}) as {
    note?: unknown; type?: unknown; counterparties?: Array<{ name?: string; type?: string }>;
  };
  const wallet = /venmo|paypal|cash ?app/i.exec(t.institution)?.[0].toLowerCase().replace(" ", "");
  const zelle = /\bzelle\b/i.test(t.raw_description);
  if (!zelle && !(wallet && t.account_kind === "depository")) return null;
  // A Plaid wallet row has no export `type`; its quoted line is the proof, whatever merchant Plaid guessed.
  const line = !zelle && typeof raw.type !== "string" ? walletLine(t.raw_description) : null;
  // Without a quoted line, a Plaid wallet row is a cash-out, a crypto buy or a purchase, never a person.
  if (!zelle && !line && typeof raw.type !== "string" && t.plaid_pfc_primary) return null;
  if (!zelle && !line) {
    const type = typeof raw.type === "string" ? raw.type.trim() : "";
    const p2pType = wallet === "venmo" ? /^(payment|charge)$/i : /general payment|mobile payment|friends|received/i;
    if (type && !p2pType.test(type)) return null;
    if (!type && t.plaid_pfc_primary && !/^TRANSFER_(IN|OUT)$/.test(t.plaid_pfc_primary)) return null;
    if (raw.counterparties?.some((c) => c.type === "merchant")) return null;
  }
  const named = t.merchant_raw && !/zelle|venmo|paypal/i.test(t.merchant_raw) ? t.merchant_raw.trim() : null;
  const parsed = /zelle\s+(?:\w+\s+){0,2}?(?:from|to)\s+(.+?)(?=\s+(?:on\s+\d|ref\b|conf\b|#)|\s+\S*\d{5,}|$)/i
      .exec(t.raw_description)?.[1];
  const person = line?.person ?? named ?? parsed ?? raw.counterparties?.find((c) => c.name)?.name ?? null;
  // Wells Fargo puts a Zelle memo after the reference number: "ZELLE TO DOE JANE ON 05/01 REF # WFCT0ABC rent".
  const memo = typeof raw.note === "string" ? raw.note : line ? line.memo :
      /[“"]([^”"]+)[”"]/.exec(t.raw_description)?.[1] ??
      (zelle ? /\bref\s*#\s*\S+\s+(.+)$/i.exec(t.raw_description)?.[1]?.trim() : null) ?? "";
  return { rail: zelle ? "zelle" : (wallet as P2P["rail"]), person, personKey: personKey(person ?? ""), memo };
}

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

/** What the owner's past decisions say: categories chosen per payee and per memo word, as weighted counts. */
export interface Learned {
  person: Map<string, Map<string, number>>;
  token: Map<string, Map<string, number>>;
}

/**
 * Tallies decided payments to people (category set by the owner, weight 2, or by a reviewed model pass,
 * weight 1) by payee and by memo word. Lexicon output is left out, so the lexicon never confirms itself.
 */
export function learnP2P(txns: MatchTxn[]): Learned {
  const out: Learned = { person: new Map(), token: new Map() };
  for (const t of txns) {
    const w = t.category_source === "user" ? 2 : t.category_source === "llm" ? 1 : 0;
    const cat = primaryOf(t.category_id);
    if (!w || t.amount >= 0 || !cat || cat.kind !== "expense") continue;
    const p = p2pOf(t);
    if (!p) continue;
    const keys = [[out.person, p.personKey] as const, ...[...tokens(p.memo)].map((x) => [out.token, x] as const)];
    for (const [m, k] of keys) {
      if (!k) continue;
      const c = m.get(k) ?? new Map<string, number>();
      m.set(k, c.set(cat.id, (c.get(cat.id) ?? 0) + w));
    }
  }
  return out;
}

/**
 * Suggests a category for a payment to a person, strongest evidence first: a memo keyword or emoji
 * (0.7), a memo word the owner sorted the same way before (0.65), then the payee's usual category (0.5).
 * Callers file a guess of 0.6 or more and keep a weaker one as a suggestion in the review queue.
 */
export function guessP2P(p: P2P, l: Learned): { category: string; confidence: number; reason: string } | null {
  const lex = memoCategory(p.memo);
  if (lex) return { category: lex, confidence: 0.7, reason: "memo keyword" };
  const best = (c: Map<string, number> | undefined, min: number) => {
    const [top] = [...(c ?? [])].sort((a, b) => b[1] - a[1]);
    const sum = [...(c?.values() ?? [])].reduce((x, y) => x + y, 0);
    return top && top[1] >= min && top[1] / sum >= 0.7 ? top[0] : null;
  };
  for (const w of tokens(p.memo)) {
    const cat = best(l.token.get(w), 2);
    if (cat) return { category: cat, confidence: 0.65, reason: `memo word "${w}" sorted before` };
  }
  const usual = best(l.person.get(p.personKey), 3);
  return usual ? { category: usual, confidence: 0.5, reason: "usual category for this person" } : null;
}

/**
 * Ranks every purchase a repayment could be paying back, best first. Score = 0.45 amount fit +
 * 0.35 memo fit + 0.20 date fit, minus 0.15 when the memo names a different category than the purchase.
 * Amount fit: equal share 1, full amount 0.8, rounded share 0.7, other partial 0.3. Memo fit: names the
 * merchant 1, fits the category 0.7, no memo 0.25, unrelated memo 0.15. Date fit: 1 on the day, 0.93 at
 * a week, 0.3 at the end of the window, 0.7 when the repayment came first.
 * A purchase qualifies when it is a non-transfer outflow of at least `minExpense`, no smaller than the
 * repayment, and dated from `beforeDays` after to `afterDays` before the repayment. `loose` drops the
 * size rule for the manual picker, where one deposit (a Venmo cash-out) can cover several purchases.
 */
export function rankExpenses(
  r: MatchTxn, txns: MatchTxn[], o: MatchOptions = MATCH_DEFAULTS, loose = false,
): Scored[] {
  const note = p2pOf(r)?.memo ?? "", who = p2pOf(r)?.personKey;
  if (r.amount <= 0 || (!loose && NOT_REPAYMENT.test(note))) return [];
  const memoTok = tokens(note), memoCat = memoCategory(note);
  const out: Scored[] = [];
  for (const e of txns) {
    const total = -e.amount;
    if (total < o.minExpense || (!loose && r.amount > total + 0.01) || e.is_transfer) continue;
    if (!/^(depository|credit)$/.test(e.account_kind)) continue;
    if (/^(TRANSFER_|LOAN_PAYMENTS|INCOME)/.test(e.category_id ?? "") && !p2pOf(e)) continue;
    const gap = (Date.parse(r.posted_date) - Date.parse(e.authorized_date ?? e.posted_date)) / 86_400_000;
    if (gap < -o.beforeDays || gap > o.afterDays) continue;

    const reasons: string[] = [];
    const split = r.amount > total + 0.01 ? null : splitOf(total, r.amount);
    const amt = !split ? 0.3 : split.kind === "clean" ? 1 : split.kind === "full" ? 0.8 : 0.7;
    reasons.push(
      !split ? "partial amount" : split.kind === "full" ? "full amount" : `${split.kind} 1/${split.n} share`,
    );

    let memo = note ? 0.15 : 0.25, penalty = 0;
    const merchTok = tokens(`${e.merchant_norm} ${e.merchant_raw ?? ""}`);
    if ([...memoTok].some((w) => merchTok.has(w))) {
      memo = 1;
      reasons.push("memo names merchant");
    } else if (memoCat && memoCat === primaryOf(e.category_id)?.id) {
      memo = 0.7;
      reasons.push("memo fits category");
    } else if (memoCat && e.category_id) {
      memo = 0;
      penalty = 0.15;
      reasons.push("memo points elsewhere");
    }

    const date = gap < 0 ? 0.7 : gap <= 7 ? 1 - 0.01 * gap : 0.93 - 0.63 * ((gap - 7) / (o.afterDays - 7));
    reasons.push(gap < 0 ? "paid before purchase posted" : `${Math.round(gap)}d after`);
    // Money that went to a person and came back from them in full within a week is a wash, not a split.
    const back = !!who && p2pOf(e)?.personKey === who && Math.abs(total - r.amount) < 0.01 &&
        Math.abs(gap) <= 7;
    if (back) reasons.push(BACK);
    out.push({
      expense_id: e.id, score: back ? 0.95 : Math.max(0, 0.45 * amt + 0.35 * memo + 0.2 * date - penalty),
      n: split && split.n > 1 ? split.n : null, reasons,
    });
  }
  return out.sort((a, b) => b.score - a.score);
}

const BACK = "same person sent the same amount back", PEERS = "same share from others";

/** Reduces a link's reasons to its kind of evidence, so "3d after" and "5d after" count as the same case. */
function sigOf(reasons: string[]): string {
  return reasons.filter((x) => !/^you /.test(x))
    .map((x) => x.replace(/1\/\d+/, "1/n")
      .replace(/^(\d+)d after$/, (_, d) => (+d <= 7 ? "week" : +d <= 30 ? "month" : "later")))
    .sort().join("|");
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
 * purchase. A link is auto-confirmed only with proof: the memo names the merchant, the same person sent
 * the same amount back, 2+ people paid the same clean share (score 0.8+), or the owner has confirmed this
 * kind of evidence 5+ times and rejected it at most 1 time in 10. It must also reach `autoConfirm`, beat
 * the runner-up purchase by `margin` and apply in full. Anything
 * else at `suggest` or above waits for review. Only repayments posted on or after `since` get a proposal;
 * older rows serve as purchase candidates, so a rerun over a short window never rematches an old repayment
 * against a partial list of purchases.
 */
export function matchReimbursements(
  txns: MatchTxn[], existing: ExistingLink[], o: MatchOptions = MATCH_DEFAULTS, since = "",
): ProposedLink[] {
  const linked = new Set<string>(), left = new Map<string, number>();
  for (const t of txns) if (t.amount < 0) left.set(t.id, -t.amount);
  for (const l of existing) {
    if (l.status !== "suggested") linked.add(l.repayment_id);
    if (l.status !== "confirmed") continue;
    left.set(l.expense_id, (left.get(l.expense_id) ?? 0) - l.amount);
  }

  const byId = new Map(txns.map((t) => [t.id, t]));
  const ranks = new Map<string, Scored[]>(), peers = new Map<string, Set<string>>();
  for (const r of txns) {
    if (r.amount <= 0 || r.posted_date < since || linked.has(r.id) || !p2pOf(r)) continue;
    const list = rankExpenses(r, txns, o);
    if (!list.length) continue;
    ranks.set(r.id, list);
    for (const s of list) {
      if (!s.n) continue;
      const k = `${s.expense_id}|${r.amount.toFixed(2)}`;
      peers.set(k, (peers.get(k) ?? new Set()).add(p2pOf(r)!.personKey));
    }
  }
  for (const [rid, list] of ranks) {
    for (const s of list) {
      if (!s.n || (peers.get(`${s.expense_id}|${byId.get(rid)!.amount.toFixed(2)}`)?.size ?? 0) < 2) continue;
      s.score = Math.min(1, s.score + 0.1);
      s.reasons.push(PEERS);
    }
    list.sort((a, b) => b.score - a.score);
  }

  // What the owner decided before: per payee and merchant, and per kind of evidence.
  const pairOf = (rid: string, eid: string) =>
    `${p2pOf(byId.get(rid)!)?.personKey}|${byId.get(eid)!.merchant_norm}`;
  const pairYes = new Map<string, number>(), sigYes = new Map<string, number>(), sigNo = new Map<string, number>();
  for (const l of existing) {
    if (l.source !== "user" || l.status === "suggested") continue;
    const yes = l.status === "confirmed" ? 1 : -1;
    const tally = yes > 0 ? sigYes : sigNo;
    if (l.reasons?.length) tally.set(sigOf(l.reasons), (tally.get(sigOf(l.reasons)) ?? 0) + 1);
    if (!byId.has(l.repayment_id) || !byId.has(l.expense_id)) continue;
    const k = pairOf(l.repayment_id, l.expense_id);
    pairYes.set(k, (pairYes.get(k) ?? 0) + yes);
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
    const has = (x: string) => s.reasons.includes(x), sig = sigOf(s.reasons);
    const proof = has("memo names merchant") || has(BACK) ||
        (has(PEERS) && s.reasons.some((x) => /^clean/.test(x)) && s.score >= 0.8) ||
        ((sigYes.get(sig) ?? 0) >= 5 && (sigNo.get(sig) ?? 0) * 9 <= (sigYes.get(sig) ?? 0));
    const sure = proof && s.score >= o.autoConfirm && s.score - next >= o.margin && amount === full;
    linked.add(rid);
    left.set(s.expense_id, room - amount);
    out.push({
      expense_id: s.expense_id, repayment_id: rid, amount, status: sure ? "confirmed" : "suggested",
      score: Math.round(s.score * 1000) / 1000, reasons: s.reasons,
    });
  }
  return out;
}
