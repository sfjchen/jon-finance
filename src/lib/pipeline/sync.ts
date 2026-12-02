import "server-only";

import type { AccountBase, Transaction as PlaidTransaction, Holding, Security, InvestmentTransaction, CreditCardLiability } from "plaid";
import { plaidClient } from "@/lib/plaid";
import type { AdminClient } from "@/lib/supabase/admin";
import { normalizeMerchant } from "@/lib/pipeline/normalize";
import { categorizePending } from "@/lib/pipeline/categorize";
import { detectTransfers } from "@/lib/pipeline/transfers";
import { detectReimbursements } from "@/lib/pipeline/reimbursements";
import { walletLine } from "@/lib/reimbursements/match";
import { reconcileOverlap } from "@/lib/importers/run";
import { guessCardId } from "@/lib/analytics/rewards";
import { isoDate } from "@/lib/format";
import { openToken } from "@/lib/crypto";
import type { Tables, TablesInsert, Enums, Json } from "@/types/database";

type Item = Tables<"plaid_items">;

/** Cache row that marks the shared stages (transfers, categories, reimbursements) as taken by 1 sync. */
const LOCK_KEY = "pipeline_lock";
const LOCK_STALE_MS = 6 * 60_000;
const LOCK_WAIT_MS = 150_000;

export interface SyncResult {
  item_id: string;
  institution: string | null;
  added: number;
  modified: number;
  removed: number;
  holdings: number;
  categorized: number;
  transfers: number;
  reimbursements: number;
  error?: string;
}

function accountKind(type: AccountBase["type"]): Enums<"account_kind"> {
  switch (type) {
    case "depository": return "depository";
    case "credit": return "credit";
    case "investment": case "brokerage": return "investment";
    case "loan": return "loan";
    default: return "other";
  }
}

/** Upsert accounts from a Plaid accounts array and write today's balance snapshot. Returns plaid_account_id → uuid. */
export async function upsertAccounts(db: AdminClient, item: Item, accounts: AccountBase[]): Promise<Map<string, string>> {
  const today = isoDate();
  // Some banks (Chase) name every card "CREDIT CARD"; the reward card's name, else the official name, says which.
  const { data: cards } = await db.from("cards").select("id, name");
  const naming = (a: AccountBase) => {
    if (!/^(credit card|checking|savings)$/i.test(a.name.trim())) return a.name;
    const cardId = a.type === "credit" ? guessCardId(item.institution_name ?? "", a.name, a.official_name ?? null) : null;
    return cards?.find((c) => c.id === cardId)?.name ?? a.official_name ?? a.name;
  };
  const rows: TablesInsert<"accounts">[] = accounts.map((a) => ({
    source: "plaid",
    plaid_item_id: item.id,
    plaid_account_id: a.account_id,
    institution_name: item.institution_name ?? "Unknown",
    name: naming(a),
    official_name: a.official_name ?? null,
    mask: a.mask ?? null,
    kind: accountKind(a.type),
    subtype: a.subtype ?? null,
    currency: a.balances.iso_currency_code ?? "USD",
    current_balance: a.balances.current ?? null,
    available_balance: a.balances.available ?? null,
    credit_limit: a.balances.limit ?? null,
    balance_as_of: new Date().toISOString(),
  }));
  const { data, error } = await db
    .from("accounts")
    .upsert(rows, { onConflict: "plaid_account_id", ignoreDuplicates: false })
    .select("id, plaid_account_id");
  if (error) throw error;
  // Ties each credit account to its reward card once; a card the owner set is never overwritten.
  for (const a of accounts.filter((x) => x.type === "credit")) {
    const cardId = guessCardId(item.institution_name ?? "", a.name, a.official_name ?? null);
    if (!cardId) continue;
    await db.from("accounts").update({ card_id: cardId }).eq("plaid_account_id", a.account_id).is("card_id", null);
  }
  const map = new Map<string, string>();
  for (const r of data ?? []) if (r.plaid_account_id) map.set(r.plaid_account_id, r.id);

  const snapshots: TablesInsert<"balance_snapshots">[] = accounts
    .filter((a) => map.has(a.account_id))
    .map((a) => ({
      account_id: map.get(a.account_id)!,
      as_of: today,
      current: a.balances.current ?? null,
      available: a.balances.available ?? null,
      credit_limit: a.balances.limit ?? null,
      source: "plaid",
    }));
  if (snapshots.length) {
    const { error: sErr } = await db.from("balance_snapshots").upsert(snapshots, { onConflict: "account_id,as_of" });
    if (sErr) throw sErr;
  }
  return map;
}

/**
 * Builds a ledger row from a Plaid transaction. On a wallet Item (Venmo, PayPal, Cash App) a payment
 * between people keeps its original line, `Jane Doe "memo"`, and takes the person as its merchant:
 * Plaid's cleaned name is often just "Venmo", and its merchant is a guess from the memo.
 */
function toTxnRow(t: PlaidTransaction, accountId: string, wallet: boolean): TablesInsert<"transactions"> {
  const line = wallet ? walletLine(t.original_description ?? "") : null;
  const merchantNorm = line ? normalizeMerchant(line.person) : normalizeMerchant(t.name, t.merchant_name);
  return {
    account_id: accountId,
    source: "plaid",
    source_id: t.transaction_id,
    posted_date: t.date,
    authorized_date: t.authorized_date ?? null,
    amount: -Number(t.amount), // Plaid: positive = outflow. Ours: negative = outflow.
    currency: t.iso_currency_code ?? "USD",
    raw_description: line ? t.original_description!.trim() : t.name,
    merchant_raw: line ? line.person : t.merchant_name ?? null,
    merchant_norm: merchantNorm,
    plaid_pfc_primary: t.personal_finance_category?.primary ?? null,
    plaid_pfc_detailed: t.personal_finance_category?.detailed ?? null,
    plaid_pfc_confidence: t.personal_finance_category?.confidence_level ?? null,
    payment_channel: t.payment_channel ?? null,
    pending: t.pending,
    pending_source_id: t.pending_transaction_id ?? null,
    logo_url: t.logo_url ?? null,
    website: t.website ?? null,
    location: t.location ? (t.location as unknown as Json) : null,
    raw: t as unknown as Json,
  };
}

/** Plaid error code of a failed call, or null for other failures. */
function plaidCode(e: unknown): string | null {
  return (e as { response?: { data?: { error_code?: string } } }).response?.data?.error_code ?? null;
}

/**
 * Pulls every change since the stored cursor and applies it page by page. Following Plaid's rule, the loop keeps
 * the cursor it started from: when Plaid reports TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, the whole loop
 * restarts from that cursor (at most 3 times), and the new cursor is saved only once `has_more` is false.
 * Pages are written as they arrive. Every write is idempotent (upserts on `(account_id, source_id)`, deletes by
 * id), so replaying pages after a restart ends in the same rows. Saving no cursor per page means a run cut off by
 * the 300-second limit redoes its pages next time instead of resuming midway; at 500 rows a page even 2 years of
 * history is a handful of pages, so the replay is cheap, and a mid-loop cursor that Plaid may later reject is
 * never stored.
 */
async function syncTransactions(db: AdminClient, item: Item, accountMap: Map<string, string>) {
  const plaid = plaidClient();
  const wallet = /venmo|paypal|cash ?app/i.test(item.institution_name ?? "");
  const startCursor = item.transactions_cursor ?? undefined;
  let earliest: string | null = null;

  for (let attempt = 1; ; attempt++) {
    let cursor = startCursor;
    let added = 0, modified = 0, removed = 0;
    let hasMore = true;
    try {
      while (hasMore) {
        const { data } = await plaid.transactionsSync({
          access_token: item.access_token,
          cursor,
          count: 500,
          options: { include_personal_finance_category: true, include_original_description: true },
        });

        // Accounts may appear mid-stream (new accounts on the item).
        for (const a of data.accounts) if (!accountMap.has(a.account_id)) {
          const m = await upsertAccounts(db, item, [a as unknown as AccountBase]);
          for (const [k, v] of m) accountMap.set(k, v);
        }

        const upserts = [...data.added, ...data.modified]
          .filter((t) => accountMap.has(t.account_id))
          .map((t) => toTxnRow(t, accountMap.get(t.account_id)!, wallet));
        for (let i = 0; i < upserts.length; i += 200) {
          const chunk = upserts.slice(i, i + 200);
          const { error } = await db.from("transactions").upsert(chunk, { onConflict: "account_id,source_id" });
          if (error) throw error;
        }
        for (const t of data.added) if (!earliest || t.date < earliest) earliest = t.date;
        added += data.added.length;
        modified += data.modified.length;

        if (data.removed.length) {
          const ids = data.removed.map((r) => r.transaction_id);
          const { error } = await db.from("transactions").delete().in("source_id", ids).eq("source", "plaid");
          if (error) throw error;
          removed += data.removed.length;
        }

        cursor = data.next_cursor;
        hasMore = data.has_more;
      }
    } catch (e: unknown) {
      if (plaidCode(e) !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" || attempt >= 3) throw e;
      continue;
    }
    const { error } = await db.from("plaid_items").update({ transactions_cursor: cursor ?? null }).eq("id", item.id);
    if (error) throw error;
    return { added, modified, removed, earliest };
  }
}

async function upsertSecurities(db: AdminClient, securities: Security[]): Promise<Map<string, string>> {
  if (!securities.length) return new Map();
  const rows: TablesInsert<"securities">[] = securities.map((s) => ({
    plaid_security_id: s.security_id,
    ticker: s.ticker_symbol ?? null,
    name: s.name ?? null,
    type: s.type ?? null,
    cusip: s.cusip ?? null,
    isin: s.isin ?? null,
    is_cash_equivalent: !!s.is_cash_equivalent,
    close_price: s.close_price ?? null,
    close_price_as_of: s.close_price_as_of ?? null,
  }));
  const { data, error } = await db.from("securities").upsert(rows, { onConflict: "plaid_security_id" }).select("id, plaid_security_id");
  if (error) throw error;
  const map = new Map<string, string>();
  for (const r of data ?? []) if (r.plaid_security_id) map.set(r.plaid_security_id, r.id);
  return map;
}

async function syncInvestments(db: AdminClient, item: Item, accountMap: Map<string, string>): Promise<number> {
  const plaid = plaidClient();
  let holdings: Holding[] = [];
  let securities: Security[] = [];
  try {
    const { data } = await plaid.investmentsHoldingsGet({ access_token: item.access_token });
    holdings = data.holdings;
    securities = data.securities;
    for (const a of data.accounts) if (!accountMap.has(a.account_id)) {
      const m = await upsertAccounts(db, item, [a as unknown as AccountBase]);
      for (const [k, v] of m) accountMap.set(k, v);
    }
  } catch {
    return 0; // Item has no investment accounts or product not enabled.
  }
  const secMap = await upsertSecurities(db, securities);
  const today = isoDate();
  const rows: TablesInsert<"holdings">[] = holdings
    .filter((h) => accountMap.has(h.account_id) && secMap.has(h.security_id))
    .map((h) => ({
      account_id: accountMap.get(h.account_id)!,
      security_id: secMap.get(h.security_id)!,
      as_of: today,
      quantity: h.quantity,
      cost_basis: h.cost_basis ?? null,
      institution_price: h.institution_price ?? null,
      institution_value: h.institution_value ?? null,
      source: "plaid",
    }));
  if (rows.length) {
    const { error } = await db.from("holdings").upsert(rows, { onConflict: "account_id,security_id,as_of" });
    if (error) throw error;
  }

  // Investment transactions: pull 24 months on first sync, 30 days after.
  const start = item.last_synced_at ? daysAgo(30) : daysAgo(730);
  try {
    let offset = 0;
    const count = 500;
    let total = Infinity;
    while (offset < total) {
      const { data } = await plaid.investmentsTransactionsGet({
        access_token: item.access_token,
        start_date: start,
        end_date: today,
        options: { count, offset },
      });
      total = data.total_investment_transactions;
      const extraSec = await upsertSecurities(db, data.securities);
      for (const [k, v] of extraSec) secMap.set(k, v);
      const itRows: TablesInsert<"investment_transactions">[] = data.investment_transactions
        .filter((t: InvestmentTransaction) => accountMap.has(t.account_id))
        .map((t: InvestmentTransaction) => ({
          account_id: accountMap.get(t.account_id)!,
          security_id: t.security_id ? secMap.get(t.security_id) ?? null : null,
          source: "plaid",
          source_id: t.investment_transaction_id,
          date: t.date,
          type: t.type,
          subtype: t.subtype ?? null,
          name: t.name ?? null,
          quantity: t.quantity ?? null,
          price: t.price ?? null,
          fees: t.fees ?? null,
          amount: -Number(t.amount), // Plaid: positive = cash out of account.
          currency: t.iso_currency_code ?? "USD",
          raw: t as unknown as Json,
        }));
      if (itRows.length) {
        const { error } = await db.from("investment_transactions").upsert(itRows, { onConflict: "account_id,source_id" });
        if (error) throw error;
      }
      offset += data.investment_transactions.length;
      if (data.investment_transactions.length === 0) break;
    }
  } catch {
    // Non-fatal.
  }
  return rows.length;
}

async function syncLiabilities(db: AdminClient, item: Item, accountMap: Map<string, string>) {
  const plaid = plaidClient();
  try {
    const { data } = await plaid.liabilitiesGet({ access_token: item.access_token });
    const credit: CreditCardLiability[] = data.liabilities.credit ?? [];
    const today = isoDate();
    const rows: TablesInsert<"credit_statements">[] = credit
      .filter((c) => c.account_id && accountMap.has(c.account_id))
      .map((c) => ({
        account_id: accountMap.get(c.account_id!)!,
        as_of: today,
        last_statement_balance: c.last_statement_balance ?? null,
        last_statement_issue_date: c.last_statement_issue_date ?? null,
        next_payment_due_date: c.next_payment_due_date ?? null,
        minimum_payment_amount: c.minimum_payment_amount ?? null,
        last_payment_amount: c.last_payment_amount ?? null,
        last_payment_date: c.last_payment_date ?? null,
        is_overdue: c.is_overdue ?? null,
        purchase_apr: c.aprs?.find((a) => a.apr_type === "purchase_apr")?.apr_percentage ?? null,
        raw: c as unknown as Json,
      }));
    if (rows.length) await db.from("credit_statements").upsert(rows, { onConflict: "account_id,as_of" });
  } catch {
    // No liabilities on this item.
  }
}

/**
 * Takes a lock that is a cache row whose primary key lets only 1 insert win, waiting up to LOCK_WAIT_MS. A lock
 * left by a killed run is dropped once stale, and a caller that waited the whole window goes ahead anyway (false),
 * since every stage is idempotent. Returns whether this caller holds the lock and must delete the row after.
 */
async function takeLock(db: AdminClient, key: string, owner: string): Promise<boolean> {
  const until = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < until) {
    await db.from("analytics_cache").delete().eq("key", key)
        .lt("computed_at", new Date(Date.now() - LOCK_STALE_MS).toISOString());
    if (!(await db.from("analytics_cache").insert({ key, payload: { item: owner } })).error) return true;
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

/**
 * Warnings a webhook recorded that a successful sync does not settle: the owner still has to renew consent or add
 * the new accounts in update mode. Only that flow (`/api/plaid/repair`) or a LOGIN_REPAIRED webhook clears them.
 */
const STICKY_CODES = ["PENDING_EXPIRATION", "PENDING_DISCONNECT", "NEW_ACCOUNTS_AVAILABLE"];

/** Sync one Item end to end: accounts, transactions, investments, liabilities, transfers, categorization. */
export async function syncItem(
  db: AdminClient, stored: Item, trigger: "manual" | "cron" | "link" | "webhook" = "manual",
): Promise<SyncResult> {
  const item = { ...stored };
  const { data: run } = await db.from("sync_runs").insert({ plaid_item_id: item.id, trigger }).select("id").single();
  const result: SyncResult = { item_id: item.item_id, institution: item.institution_name, added: 0, modified: 0, removed: 0, holdings: 0, categorized: 0, transfers: 0, reimbursements: 0 };
  try {
    // The stored token is sealed; it is opened here, inside the try, so a key problem is recorded on the run.
    item.access_token = openToken(stored.access_token);
    const { data: acct } = await plaidClient().accountsGet({ access_token: item.access_token });
    const accountMap = await upsertAccounts(db, item, acct.accounts);
    // /accounts/get returns the same Item object as /item/get, so the consent date is refreshed for free.
    await db.from("plaid_items").update({ consent_expires_at: acct.item.consent_expiration_time ?? null })
        .eq("id", item.id);

    // 2 syncs of 1 Item (cron and a webhook) must not interleave pages, or the slower one could write back a row
    // the faster one removed and then store a cursor past that removal. They take turns, and the second one
    // starts from the cursor the first one saved.
    const itemLock = `sync_lock:${item.id}`;
    const ownsItem = await takeLock(db, itemLock, item.item_id);
    let tx: Awaited<ReturnType<typeof syncTransactions>>;
    try {
      const { data: fresh } = await db.from("plaid_items").select("transactions_cursor").eq("id", item.id).single();
      if (fresh) item.transactions_cursor = fresh.transactions_cursor;
      tx = await syncTransactions(db, item, accountMap);
    } finally {
      if (ownsItem) await db.from("analytics_cache").delete().eq("key", itemLock);
    }
    result.added = tx.added; result.modified = tx.modified; result.removed = tx.removed;

    result.holdings = await syncInvestments(db, item, accountMap);
    await syncLiabilities(db, item, accountMap);

    // A CSV backfill imported before these Plaid rows arrived would otherwise count twice.
    const warnings: string[] = [];
    for (const accountId of accountMap.values()) await reconcileOverlap(db, accountId, warnings);
    if (warnings.length) console.error("[sync] overlap reconciliation", warnings.join("; "));

    // The shared stages read every account, so banks linked back to back take turns here.
    const locked = await takeLock(db, LOCK_KEY, item.item_id);
    let cat: Awaited<ReturnType<typeof categorizePending>>;
    try {
      const since = tx.earliest ?? daysAgo(45);
      const tr = await detectTransfers(db, since);
      result.transfers = tr.paired;

      cat = await categorizePending(db);
      result.categorized = cat.categorized;

      const rb = await detectReimbursements(db, since);
      result.reimbursements = rb.suggested + rb.confirmed;
    } finally {
      if (locked) await db.from("analytics_cache").delete().eq("key", LOCK_KEY);
    }

    // The row is read again by the filter, so a warning a webhook stored during this sync is kept too.
    await db.from("plaid_items").update({ last_synced_at: new Date().toISOString() }).eq("id", item.id);
    await db.from("plaid_items").update({ status: "active", error_code: null, error_message: null }).eq("id", item.id)
        .or(`error_code.is.null,error_code.not.in.(${STICKY_CODES.join(",")})`);
    if (run) await db.from("sync_runs").update({ finished_at: new Date().toISOString(), status: "ok", added: tx.added, modified: tx.modified, removed: tx.removed, categorized: cat.categorized }).eq("id", run.id);
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_code?: string; error_message?: string } }; message?: string };
    const code = err.response?.data?.error_code ?? null;
    const msg = err.response?.data?.error_message ?? err.message ?? "Unknown error";
    result.error = code ? `${code}: ${msg}` : msg;
    await db.from("plaid_items").update({
      status: code === "ITEM_LOGIN_REQUIRED" ? "login_required" : "error",
      error_code: code, error_message: msg,
    }).eq("id", item.id);
    if (run) await db.from("sync_runs").update({ finished_at: new Date().toISOString(), status: "error", error: result.error }).eq("id", run.id);
  }
  return result;
}

export async function syncAllItems(db: AdminClient, trigger: "manual" | "cron" = "manual"): Promise<SyncResult[]> {
  const { data: items, error } = await db.from("plaid_items").select("*").neq("status", "removed");
  if (error) throw error;
  const out: SyncResult[] = [];
  for (const item of items ?? []) out.push(await syncItem(db, item, trigger));
  return out;
}

function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
