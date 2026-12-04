/**
 * Data access for the MCP server. `Store` is the only way the tools touch the database, so its shape is the
 * whole read and write surface: reads select display-safe columns only (never `plaid_items`, tokens, Plaid ids
 * or full account numbers), and the 6 write methods can change only the app's own data - a transaction's
 * category, review flag and transfer flag, reimbursement links, person aliases and stock notes. Nothing deletes
 * a row. `supabaseStore` backs it with the service-role client; the test backs it with fixture arrays.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { loadLedger, type LedgerRow } from "@/lib/analytics/ledger";
import type { HoldIn, SecIn } from "@/lib/analytics/investments";
import type { NwPoint } from "@/lib/analytics/net-worth";
import type { Closes, Note } from "@/lib/analytics/stock";
import type { StatementIn } from "@/lib/analytics/rewards";
import { loadLinks, pageAll } from "@/lib/load";
import { clearTransfer } from "@/lib/pipeline/transfers";
import type { MatchTxn } from "@/lib/reimbursements/match";
import type { LinkRow, Share, SharedRow } from "@/lib/reimbursements/summary";

type Db = SupabaseClient<Database>;
type Source = Database["public"]["Enums"]["category_source"];

export interface AccountRow {
  id: string;
  name: string;
  institution_name: string;
  kind: "depository" | "credit" | "investment" | "loan" | "other";
  subtype: string | null;
  /** Last 4 digits only, as the institution reports them. */
  mask: string | null;
  current_balance: number | null;
  available_balance: number | null;
  credit_limit: number | null;
  balance_as_of: string | null;
  card_id: string | null;
  include_in_net_worth: boolean;
  is_active: boolean;
}

/** A live transaction in the matcher's shape, plus the review fields and an account label. */
export interface TxnRow extends MatchTxn {
  account_id: string;
  /** "Institution · Name ••1234". */
  account: string;
  category_source: Source;
  category_confidence: number | null;
  needs_review: boolean;
}

export interface StatementRow extends StatementIn {
  account_id: string;
  as_of: string;
}

export interface CardRow {
  id: string;
  name: string;
  reward_program: unknown;
  credit_limit: number | null;
}

export interface InvTxn {
  account_id: string;
  date: string;
  type: string;
  name: string | null;
  quantity: number | null;
  price: number | null;
  amount: number | null;
  security_id: string | null;
}

export interface TxnPatch {
  category_id?: string | null;
  category_source?: Source;
  category_confidence?: number | null;
  needs_review?: boolean;
  is_transfer?: boolean;
}

export interface LinkPatch {
  status: LinkRow["status"];
  source: LinkRow["source"];
  reasons?: string[];
}

/** The values a write tool read and decided on; the write applies only while the row still has them. */
export type TxnExpect = Pick<TxnPatch, "category_source" | "needs_review" | "is_transfer">;
/** The columns `updateTxn` checks; a caller may pass a whole row, and only these become filters. */
export const EXPECT_KEYS = ["category_source", "needs_review", "is_transfer"] as const;

export interface NewLink {
  expense_id: string;
  repayment_id: string;
  amount: number;
  status: "confirmed";
  source: LinkRow["source"];
  reasons: string[];
}

export interface Store {
  accounts(): Promise<AccountRow[]>;
  /** `v_ledger` rows since a date, the rows every analytics page sums. */
  ledger(since: string): Promise<LedgerRow[]>;
  /** Live transactions (posted, not excluded, not superseded) since a date, transfers included. */
  txns(since: string): Promise<TxnRow[]>;
  /** The same rows by id, whatever their date. */
  txnsById(ids: string[]): Promise<TxnRow[]>;
  links(): Promise<LinkRow[]>;
  shared(): Promise<SharedRow[]>;
  /** Person key to the name the owner gave it. */
  aliases(): Promise<Map<string, string>>;
  /** Merchant key to the date the owner marked that subscription cancelled. */
  cancels(): Promise<Map<string, string>>;
  netWorthDaily(): Promise<NwPoint[]>;
  /** Daily balance snapshots of every account, oldest first. */
  snapshots(): Promise<Array<{ account_id: string; as_of: string; current: number | null }>>;
  /** Signed amounts of every posted, not superseded transaction, oldest first, for the net worth rebuild. */
  flows(): Promise<Array<{ account_id: string; posted_date: string; amount: number }>>;
  /** Credit statements, newest first. */
  statements(): Promise<StatementRow[]>;
  cards(): Promise<CardRow[]>;
  /** Each investment account's latest holdings snapshot. */
  holdings(accountIds: string[]): Promise<HoldIn[]>;
  securities(): Promise<SecIn[]>;
  /** The `n` newest investment transactions of the accounts. */
  investmentTxns(accountIds: string[], n: number): Promise<InvTxn[]>;
  /**
   * Writes `patch` to row `id` only while it still has the `expect` values, so an edit on the page between the
   * tool's read and its write wins. Returns false when the row changed meanwhile.
   */
  updateTxn(id: string, patch: TxnPatch, expect: TxnExpect): Promise<boolean>;
  /** Clears the transfer mark from a row and the other leg of its pair (`clearTransfer`); returns the ids cleared. */
  clearTransfer(id: string): Promise<string[]>;
  updateLink(id: string, patch: LinkPatch): Promise<void>;
  upsertLink(link: NewLink): Promise<void>;
  upsertAlias(personKey: string, displayName: string): Promise<void>;
  /** Every stock note, newest first. */
  notes(): Promise<Note[]>;
  /** Stored daily closes from `since`, by ticker, oldest first. */
  closes(tickers: string[], since: string): Promise<Map<string, Closes>>;
  /** Inserts or replaces the note with the same ticker and title. */
  upsertNote(note: Omit<Note, "id">): Promise<void>;
}

const TXN_COLS = `id, account_id, posted_date, authorized_date, amount, raw_description, merchant_raw, merchant_norm,
  category_id, category_source, category_confidence, needs_review, plaid_pfc_primary, is_transfer, note:raw->>note,
  type:raw->>type, original_description:raw->>original_description, counterparties:raw->counterparties,
  accounts!inner(institution_name, kind, name, mask)` as const;

/** Converts a nullable numeric column to a number or null. */
function num(v: number | string | null): number | null {
  return v === null ? null : Number(v);
}

/** Throws a Supabase error so the tool reports it, and returns the rows (none for a write) otherwise. */
function ok<T>(res: { data: T[] | null; error: { message: string } | null }): T[] {
  if (res.error) throw new Error(res.error.message);
  return res.data ?? [];
}

/** Builds the Store over a Supabase client. Writes go through the same 6 narrow methods the type allows. */
export function supabaseStore(db: Db): Store {
  const liveTxns = () => db.from("transactions").select(TXN_COLS)
    .eq("pending", false).eq("is_excluded", false).is("superseded_by", null);
  type Raw = NonNullable<Awaited<ReturnType<typeof liveTxns>>["data"]>[number];
  // Plaid's original description carries the quoted `Person "memo"` line of wallet rows synced before
  // raw_description kept it; p2pOf reads it there, as the app does.
  const toTxn = ({ accounts: a, note, type, original_description, counterparties, ...t }: Raw): TxnRow => ({
    ...t, amount: Number(t.amount), category_confidence: num(t.category_confidence),
    institution: a.institution_name, account_kind: a.kind,
    account: `${a.institution_name} · ${a.name}${a.mask ? ` ••${a.mask}` : ""}`,
    raw: { note, type, original_description, counterparties },
  });
  return {
    accounts: async () => ok(await db.from("accounts").select(`id, name, institution_name, kind, subtype, mask,
        current_balance, available_balance, credit_limit, balance_as_of, card_id, include_in_net_worth, is_active`)
      .order("institution_name").order("name"))
      .map((a) => ({
        ...a, current_balance: num(a.current_balance), available_balance: num(a.available_balance),
        credit_limit: num(a.credit_limit),
      })),
    ledger: (since) => loadLedger(db, since),
    txns: async (since) => (await pageAll((from, to) => liveTxns().gte("posted_date", since)
      .order("posted_date", { ascending: true }).order("id", { ascending: true }).range(from, to))).map(toTxn),
    txnsById: async (ids) => ids.length === 0 ? [] : ok(await liveTxns().in("id", ids)).map(toTxn),
    links: () => loadLinks(db),
    shared: async () => ok(await db.from("shared_expenses")
      .select("transaction_id, expected_back, shares, written_off"))
      .map((s) => ({ ...s, expected_back: num(s.expected_back), shares: s.shares as unknown as Share[] })),
    cancels: async () => new Map(ok(await db.from("recurring_cancels").select("merchant_norm, cancelled_on"))
      .map((c) => [c.merchant_norm, c.cancelled_on])),
    aliases: async () => new Map(ok(await db.from("person_aliases").select("person_key, display_name"))
      .map((a) => [a.person_key, a.display_name])),
    netWorthDaily: async () => (await pageAll((from, to) => db.from("v_net_worth_daily")
      .select("as_of, assets, liabilities, net_worth").order("as_of", { ascending: true }).range(from, to)))
      .map((r) => ({
        as_of: String(r.as_of), assets: Number(r.assets ?? 0), liabilities: Number(r.liabilities ?? 0),
        net: Number(r.net_worth ?? 0),
      })),
    snapshots: async () => (await pageAll((from, to) => db.from("balance_snapshots")
      .select("account_id, as_of, current").order("as_of", { ascending: true }).order("id").range(from, to)))
      .map((x) => ({ ...x, current: num(x.current) })),
    flows: async () => (await pageAll((from, to) => db.from("transactions")
      .select("account_id, posted_date, amount").eq("pending", false).is("superseded_by", null)
      .order("posted_date", { ascending: true }).order("id").range(from, to)))
      .map((f) => ({ ...f, amount: Number(f.amount) })),
    statements: async () => (await pageAll((from, to) => db.from("credit_statements")
      .select(`account_id, as_of, last_statement_balance, last_statement_issue_date, next_payment_due_date,
        minimum_payment_amount, last_payment_amount, last_payment_date, is_overdue`)
      .order("as_of", { ascending: false }).order("account_id").range(from, to)))
      .map((s) => ({
        ...s, last_statement_balance: num(s.last_statement_balance),
        minimum_payment_amount: num(s.minimum_payment_amount), last_payment_amount: num(s.last_payment_amount),
      })),
    cards: async () => ok(await db.from("cards").select("id, name, reward_program, credit_limit").order("sort"))
      .map((c) => ({ ...c, credit_limit: num(c.credit_limit) })),
    holdings: async (accountIds) => (await Promise.all(accountIds.map(async (id) => {
      const [last] = ok(await db.from("holdings").select("as_of").eq("account_id", id)
        .order("as_of", { ascending: false }).limit(1));
      if (!last) return [];
      return (await pageAll((from, to) => db.from("holdings")
        .select("account_id, security_id, as_of, quantity, cost_basis, institution_price, institution_value")
        .eq("account_id", id).eq("as_of", last.as_of).order("security_id").range(from, to)))
        .map((r) => ({
          ...r, quantity: Number(r.quantity), cost_basis: num(r.cost_basis),
          institution_price: num(r.institution_price), institution_value: num(r.institution_value),
        }));
    }))).flat(),
    securities: async () => (await pageAll((from, to) => db.from("securities")
      .select("id, ticker, name, type, asset_class, close_price, is_cash_equivalent").order("id").range(from, to)))
      .map((s) => ({ ...s, close_price: num(s.close_price) })),
    investmentTxns: async (accountIds, n) => accountIds.length === 0 ? [] : ok(await db.from("investment_transactions")
      .select("account_id, date, type, name, quantity, price, amount, security_id")
      .in("account_id", accountIds).order("date", { ascending: false }).order("id").limit(n))
      .map((x) => ({ ...x, quantity: num(x.quantity), price: num(x.price), amount: num(x.amount) })),
    updateTxn: async (id, patch, expect) => {
      let q = db.from("transactions").update(patch).eq("id", id);
      for (const k of EXPECT_KEYS) if (expect[k] !== undefined) q = q.eq(k, expect[k]!);
      return (ok(await q.select("id")) as unknown[]).length > 0;
    },
    clearTransfer: (id) => clearTransfer(db, id),
    updateLink: async (id, patch) => {
      ok(await db.from("reimbursement_links").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id));
    },
    upsertLink: async (link) => {
      ok(await db.from("reimbursement_links").upsert(
        { ...link, score: null, updated_at: new Date().toISOString() }, { onConflict: "expense_id,repayment_id" },
      ));
    },
    upsertAlias: async (personKey, displayName) => {
      ok(await db.from("person_aliases").upsert({ person_key: personKey, display_name: displayName }));
    },
    notes: async () => ok(await db.from("stock_notes").select("id, ticker, stance, title, body, source, as_of")
      .order("as_of", { ascending: false })) as Note[],
    closes: async (tickers, since) => {
      const out = new Map<string, Closes>();
      const secs = tickers.length ? ok(await db.from("securities").select("id, ticker").in("ticker", tickers)) : [];
      const tickerOf = new Map(secs.map((s) => [s.id, s.ticker!]));
      if (tickerOf.size === 0) return out;
      const rows = await pageAll((from, to) => db.from("security_prices").select("security_id, date, close")
        .in("security_id", [...tickerOf.keys()]).gte("date", since).order("security_id").order("date").range(from, to));
      // 2 securities rows can share a ticker, so closes merge by date and come back sorted.
      const by = new Map<string, Map<string, number>>();
      for (const r of rows) {
        const t = tickerOf.get(r.security_id)!;
        by.set(t, (by.get(t) ?? new Map()).set(r.date, Number(r.close)));
      }
      for (const [t, m] of by) out.set(t, [...m].sort((a, b) => a[0].localeCompare(b[0])));
      return out;
    },
    upsertNote: async (note) => {
      ok(await db.from("stock_notes").upsert(note, { onConflict: "ticker,title" }));
    },
  };
}
