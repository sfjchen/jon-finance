/**
 * Person-to-person payment parsing: tells a Venmo, Zelle, PayPal or Cash App payment between people apart
 * from purchases and own-account moves, pulls out the counterparty and the memo, and reads the memo
 * (keyword and emoji lexicon, word tokens, fuzzy merchant names). Pure functions with no outside calls,
 * shared by the categorizer, the matcher, the review page and the tests.
 */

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
  /** How the category was set ("user", "llm", "rule", ...). Learning and calibration read it. */
  category_source?: string | null;
  /** True while the row waits in the owner's review queue. */
  needs_review?: boolean;
  category_confidence?: number | null;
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

/**
 * Memo keywords and emoji mapped to a primary category. First match wins: rent, gifts and trips sit above
 * food, so "bday dinner" is a gift and "ski trip food" is travel, medical sits above food ("flu shot"), and food
 * sits above "uber". A bare "trip" is no keyword, since "costco trip" is groceries.
 */
const MEMO_LEXICON: Array<[RegExp, string]> = [
  [
    /\b(rent|utilit\w*|electric\w*|pg&?e|wifi|internet|comcast|xfinity|down payment)\b|[🏠🏡💡🔌]/iu,
    "RENT_AND_UTILITIES",
  ],
  [/\b(b-?day|birthday|gifts?|present|congrats|graduation|toy)\b|[🎂🎁🎓🎉🥳]/iu, "GENERAL_MERCHANDISE"],
  [new RegExp(
    "\\b(airbnb|hotel|flights?|road ?trip|ski ?trip|vrbo|hostel|cabin|tahoe|vegas|ski|skiing|skis|lift tickets?|" +
        "miami|yosemite|island)\\b|[✈🏨🏖⛷🏔]", "iu",
  ), "TRAVEL"],
  [/\b(meds?|medicine|dramamine|pharmacy|doctor|dentist|copay|flu ?shots?|vaccines?)\b|[💊]/iu, "MEDICAL"],
  [new RegExp(
    "\\b(dinner|lunch|brunch|breakfast|food|gr[io]cer\\w*|costco|safeway|pizza|sush\\w*|ramen|boba|coffee|latte|" +
        "drinks?|bar|beer|tacos?|k?bbq|hot ?pot|doordash|uber ?eats|takeout|dessert|noodles?|mein|chipotle|" +
        "popeyes|dosa|salad|sammich|sandwich|chicken|kimch\\w*|watermelon|snacks?|yum+|protein|milk|yogurt|" +
        "tiffins?|zhangliang\\w*|malatang|paratha|curry|pho|dumplings?|wings?|burgers?|brekky)\\b|" +
        "[🍕🍜🍣🍔🌮🍻🍺🍷🧋☕🍱🥘🍝🍦🥡🍗🥟🛒🍉🥩🍹🍾🐓🥓🧀🍲]", "iu",
  ), "FOOD_AND_DRINK"],
  [
    /\b(uber|lyft|gas|ride|parking|tolls?|taxi|cab|zipcar|caltrain|bart|vrom|bikes?)\b|[🚗🚕🚙⛽🏎🚲]/iu,
    "TRANSPORTATION",
  ],
  [new RegExp(
    "\\b(tickets?|tix|concert|movie|show|festival|museum|bowling|karaoke|arcade|poker|gambl\\w*|catan+|pool|" +
        "disney|nintendo|pokemon|golf|board ?game|fishing|charter)\\b|[🎟🎫🎬🎤🎳🎢🎶⛳♠♣♦🃏🎣]", "iu",
  ), "ENTERTAINMENT"],
  [/\b(spa|massage\w*|haircut|nails|salon)\b|[💇💅]/iu, "PERSONAL_CARE"],
];

/** Memos that say the money is a gift, so the matcher leaves the row for the owner to link by hand. */
export const NOT_REPAYMENT = /\b(birthday|bday|gift|congrats|graduation)\b|[🎂🎁🎓]/iu;

/** Filler words that say nothing about what a payment was for. */
const STOP = new Set([
  "the", "for", "and", "from", "with", "our", "your", "split", "share", "half", "thanks", "thank", "you", "pay",
  "payment", "money", "back", "last", "night", "inc", "llc", "restaurant", "store", "purchase", "thx", "lol",
  "hehe", "haha", "bro", "man", "sis", "pls", "plz", "appreciate", "lemme", "but", "that", "this", "too", "not",
  "got", "said", "very", "doing", "both", "next", "time", "love", "hope", "fun", "least", "venmo", "zelle",
]);

/**
 * Lowercases a memo, turns `:emoji_code:` and other underscores into spaces and squeezes a letter repeated 3+
 * times to one, so "pumpkin_spice_latte" and "dinnerrrr" read as plain words.
 */
export function cleanMemo(memo: string): string {
  return memo.toLowerCase().replace(/[_:]+/g, " ").replace(/([a-z])\1{2,}/g, "$1");
}

/**
 * Returns the primary category a memo points at and the word or emoji that did it, or null when nothing
 * matches. Words are read before emoji, and a trailing plural "s" is also tried, so "dinners" is "dinner".
 */
export function memoHit(memo: string): { category: string; word: string } | null {
  const text = cleanMemo(memo), words = text.replace(/\p{Extended_Pictographic}/gu, " ");
  // Words beat emoji ("airbnb w alin 🏠" is travel), and a plural is tried as its singular after the words.
  for (const t of [words, words.replace(/\b([a-z]{4,})s\b/g, "$1"), text]) {
    for (const [re, category] of MEMO_LEXICON) {
      const m = re.exec(t);
      if (m) return { category, word: m[0].trim() };
    }
  }
  return null;
}

/** Returns the primary category a P2P memo points at, or null when no keyword or emoji matches. */
export function memoCategory(memo: string): string | null {
  return memoHit(memo)?.category ?? null;
}

/** Splits text into lowercase word tokens of 3+ characters after `cleanMemo`, minus filler words. */
export function tokens(s: string): Set<string> {
  return new Set((cleanMemo(s).match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w)));
}

/** Counts the single-character edits that turn `a` into `b`, giving up (returning 3) past 2. */
function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Returns the memo word that names a merchant, or null. A word names it when it equals a merchant word, when
 * one of 5+ letters starts the other, when it is the merchant words run together ("traderjoes"), or when it is
 * 1 typo away (2 for words of 8+ letters). Words under 4 letters only count as exact matches.
 */
export function namesMerchant(memo: Set<string>, merchant: string): string | null {
  const words = [...tokens(merchant)], joined = words.join("");
  for (const w of memo) {
    if (/^\d+$/.test(w)) continue;
    for (const m of [...words, joined]) {
      if (w === m) return w;
      if (w.length < 4 || m.length < 4 || /^\d+$/.test(m)) continue;
      const [short, long] = w.length <= m.length ? [w, m] : [m, w];
      if (short.length >= 5 && long.startsWith(short)) return w;
      if (short.length >= 5 && editDistance(w, m) <= (short.length >= 8 ? 2 : 1)) return w;
    }
  }
  return null;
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

/** Wallet lines made only of words that describe moving cash ("Standard Transfer", "Bank Withdrawal"). */
const CASH_MOVE = new RegExp("^(?:(?:transfer|withdrawal|deposit|bank|instant|standard|add|added|cash|money|to|" +
  "from|venmo|paypal|card|debit|balance|crypto|bitcoin|purchase|refund|reward|interest|fee|out|in|the|a|of|" +
  "funds?)\\s*)+$", "i");

/**
 * Tells whether a Plaid wallet row without a quoted line is proven not to be a payment to a person: Plaid
 * names a merchant, marketplace or bank as the counterparty, it is a cash move to or from the wallet (a transfer
 * category with the wallet as counterparty and only cash words), or it is a crypto trade (an amount of coins).
 */
export function notPerson(
  t: Pick<P2PFields, "raw_description" | "plaid_pfc_primary">, cps: Array<{ name?: string; type?: string }>,
): boolean {
  if (cps.some((c) => /^(merchant|marketplace|financial_institution)$/.test(c.type ?? ""))) return true;
  const words = t.raw_description.replace(/[^A-Za-z ]/g, " ").trim();
  if (/^TRANSFER_(IN|OUT)$/.test(t.plaid_pfc_primary ?? "") && CASH_MOVE.test(words)) return true;
  return /\b\d+\.\d{4,}\b/.test(t.raw_description);
}

/**
 * Classifies a row as a person-to-person payment and extracts the counterparty and memo.
 * Wallet rows (Venmo, PayPal, Cash App balance accounts) count unless they are proven purchases, cash moves
 * or crypto trades; bank rows count only when they are Zelle lines. Bank-side VENMO lines are funding or
 * cash-out legs of the wallet, not payments from a person, so they return null. A Plaid wallet row with a
 * category but no quoted line is no payment between people either; `notPerson` tells the categorizer whether
 * it is a proven purchase or cash move, or an unknown row to hold for review away from the LLM.
 */
export function p2pOf(t: P2PFields): P2P | null {
  if (t.is_transfer) return null;
  const raw = (t.raw ?? {}) as {
    note?: unknown; type?: unknown; original_description?: unknown;
    counterparties?: Array<{ name?: string; type?: string }> | null;
  };
  const wallet = /venmo|paypal|cash ?app/i.exec(t.institution)?.[0].toLowerCase().replace(" ", "");
  const zelle = /\bzelle\b/i.test(t.raw_description);
  if (!zelle && !(wallet && t.account_kind === "depository")) return null;
  // A Plaid wallet row has no export `type`; its quoted line is the proof, whatever merchant Plaid guessed. Rows
  // synced before the quoted line was kept carry it only in Plaid's original description.
  const plaid = !zelle && typeof raw.type !== "string";
  const od = typeof raw.original_description === "string" ? raw.original_description : "";
  const line = plaid ? walletLine(t.raw_description) ?? (od ? walletLine(od) : null) : null;
  // Proven not a person: no payment. Unproven and unquoted (no name, no memo): no payment either; the
  // categorizer holds such wallet rows for review and never sends them to the LLM.
  if (plaid && !line && t.plaid_pfc_primary) return null;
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
