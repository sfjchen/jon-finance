import "server-only";

import type { AccountBase, Transaction as PlaidTransaction, Holding, Security, InvestmentTransaction, CreditCardLiability } from "plaid";
import { plaidClient } from "@/lib/plaid";
import type { AdminClient } from "@/lib/supabase/admin";
import { normalizeMerchant } from "@/lib/pipeline/normalize";
import { categorizePending, loadLearning, type Learning } from "@/lib/pipeline/categorize";
import { detectTransfers } from "@/lib/pipeline/transfers";
import { detectReimbursements } from "@/lib/pipeline/reimbursements";
import { walletLine } from "@/lib/reimbursements/match";
import { reconcileOverlap } from "@/lib/importers/run";
import { guessCardId } from "@/lib/analytics/rewards";
import { isoDate } from "@/lib/format";
import { openToken } from "@/lib/crypto";
import { randomUUID } from "node:crypto";
import type { Tables, TablesInsert, Enums, Json } from "@/types/database";

type Item = Tables<"plaid_items">;

/** Cache row that marks the shared stages (transfers, categories, reimbursements) as taken by 1 run. */
const LOCK_KEY = "pipeline_lock";
/** Older than the 300-second function limit, so only a lock left by a killed run is ever this old. */
const LOCK_STALE_MS = 6 * 60_000;
/** Waits for the shared stages and for the Item's transactions stage; together they leave time to work in 300 s. */
const LOCK_WAIT_MS = 90_000;
const ITEM_WAIT_MS = 30_000;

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
  // A card the owner set on the account wins over the guess.
  const [{ data: cards }, { data: set }] = await Promise.all([
    db.from("cards").select("id, name"),
    db.from("accounts").select("plaid_account_id, card_id").in("plaid_account_id", accounts.map((a) => a.account_id))
        .not("card_id", "is", null),
  ]);
  const setCard = new Map((set ?? []).map((r) => [r.plaid_account_id, r.card_id]));
  const naming = (a: AccountBase) => {
    if (!/^(credit card|checking|savings)$/i.test(a.name.trim())) return a.name;
    const cardId = setCard.get(a.account_id) ??
        (a.type === "credit" ? guessCardId(item.institution_name ?? "", a.name, a.official_name ?? null) : null);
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

/**
 * Pulls every change since the stored cursor and applies it once the update is complete. Following Plaid's rule,
 * the loop keeps the cursor it started from: when Plaid reports TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION, the
 * whole loop restarts from that cursor (at most 3 times). Pages are only collected in memory while paging, since a
 * row written from an abandoned pass (a pending charge that posts meanwhile) may never be named as removed by the
 * restarted pass. When `has_more` is false the rows are upserted on `(account_id, source_id)`, the removals deleted
 * and only then the cursor saved. A run cut off by the 300-second limit before that saves nothing and the next run
 * pulls the same changes again; 2 years of history is a few thousand rows, small enough to hold.
 */
async function syncTransactions(db: AdminClient, item: Item, accountMap: Map<string, string>) {
  const plaid = plaidClient();
  const wallet = /venmo|paypal|cash ?app/i.test(item.institution_name ?? "");
  const startCursor = item.transactions_cursor ?? undefined;

  for (let attempt = 1; ; attempt++) {
    let cursor = startCursor;
    const changed = new Map<string, PlaidTransaction>(), gone = new Set<string>();
    let added = 0, modified = 0, hasMore = true;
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
        for (const t of [...data.added, ...data.modified]) {
          changed.set(t.transaction_id, t);
          gone.delete(t.transaction_id);
        }
        for (const r of data.removed) {
          changed.delete(r.transaction_id);
          gone.add(r.transaction_id);
        }
        added += data.added.length;
        modified += data.modified.length;
        cursor = data.next_cursor;
        hasMore = data.has_more;
      }
    } catch (e: unknown) {
      const code = (e as { response?: { data?: { error_code?: string } } }).response?.data?.error_code;
      if (code !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" || attempt >= 3) throw e;
      continue;
    }

    const rows = [...changed.values()].filter((t) => accountMap.has(t.account_id));
    const upserts = rows.map((t) => toTxnRow(t, accountMap.get(t.account_id)!, wallet));
    for (let i = 0; i < upserts.length; i += 200) {
      const { error } = await db.from("transactions").upsert(upserts.slice(i, i + 200),
        { onConflict: "account_id,source_id" });
      if (error) throw error;
    }
    // Chunks of 100 ids keep the delete's URL short.
    const ids = [...gone];
    for (let i = 0; i < ids.length; i += 100) {
      const { error } = await db.from("transactions").delete().in("source_id", ids.slice(i, i + 100))
          .eq("source", "plaid");
      if (error) throw error;
    }
    const { error } = await db.from("plaid_items").update({ transactions_cursor: cursor ?? null }).eq("id", item.id);
    if (error) throw error;
    const earliest = rows.reduce<string | null>((m, t) => (!m || t.date < m ? t.date : m), null);
    return { added, modified, removed: ids.length, earliest };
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
 * Runs `fn` while holding a lock: a cache row whose primary key lets only 1 insert win, tagged with a token for
 * this run so that only this run deletes it. A lock left by a killed run is dropped once stale. Returns null
 * without running `fn` when the lock stayed taken for `waitMs`, so 2 runs never work under 1 lock at once.
 */
async function withLock<T>(db: AdminClient, key: string, waitMs: number, fn: () => Promise<T>): Promise<T | null> {
  const run = randomUUID(), until = Date.now() + waitMs;
  for (;;) {
    await db.from("analytics_cache").delete().eq("key", key)
        .lt("computed_at", new Date(Date.now() - LOCK_STALE_MS).toISOString());
    if (!(await db.from("analytics_cache").insert({ key, payload: { run } })).error) break;
    if (Date.now() >= until) return null;
    await new Promise((r) => setTimeout(r, 3000));
  }
  try {
    return await fn();
  } finally {
    await db.from("analytics_cache").delete().eq("key", key).eq("payload->>run", run);
  }
}

/**
 * Runs `fn` under the lock of the shared stages (transfers, categories, reimbursements), which read every
 * account. Syncs, `?recategorize=1` and the Reimbursements "Scan" button take turns. Returns null when busy.
 */
export function withPipelineLock<T>(db: AdminClient, fn: () => Promise<T>): Promise<T | null> {
  return withLock(db, LOCK_KEY, LOCK_WAIT_MS, fn);
}

/**
 * Warnings a webhook recorded that a successful sync does not settle: the owner still has to renew consent or add
 * the new accounts in update mode. Only that flow (`/api/plaid/repair`) or a LOGIN_REPAIRED webhook clears them.
 */
const STICKY_CODES = ["PENDING_EXPIRATION", "PENDING_DISCONNECT", "NEW_ACCOUNTS_AVAILABLE"];

/** Marks runs still "running" after the stale window as timed out: the function limit killed them. */
export async function closeStaleRuns(db: AdminClient): Promise<void> {
  await db.from("sync_runs").update({ status: "error", error: "timed out", finished_at: new Date().toISOString() })
      .eq("status", "running").lt("started_at", new Date(Date.now() - LOCK_STALE_MS).toISOString());
}

/**
 * Syncs 1 Item end to end: accounts, transactions, investments, liabilities, transfers, categorization. A caller
 * that answers before the sync (link, webhook) passes the `sync_runs` id it already inserted as `runId`, so the
 * Accounts page shows the run as soon as it reloads. `shared` carries the categorizer's learning across the Items
 * of 1 run: the first categorize step loads it, and later ones reuse it. Without it, this Item loads its own.
 */
export async function syncItem(
  db: AdminClient, stored: Item, trigger: "manual" | "cron" | "link" | "webhook" = "manual", runId?: string,
  shared?: { learning?: Learning },
): Promise<SyncResult> {
  const item = { ...stored };
  await closeStaleRuns(db);
  const run = runId ? { id: runId } :
    (await db.from("sync_runs").insert({ plaid_item_id: item.id, trigger }).select("id").single()).data;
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
    // starts from the cursor the first one saved. One still busy after the wait is skipped; changes it misses
    // arrive with the next webhook or the daily cron.
    const notes: string[] = [];
    let tx = await withLock(db, `sync_lock:${item.id}`, ITEM_WAIT_MS, async () => {
      const { data: fresh } = await db.from("plaid_items").select("transactions_cursor").eq("id", item.id).single();
      if (fresh) item.transactions_cursor = fresh.transactions_cursor;
      return syncTransactions(db, item, accountMap);
    });
    if (!tx) {
      notes.push("transactions skipped: another sync of this bank was running");
      tx = { added: 0, modified: 0, removed: 0, earliest: null };
    }
    result.added = tx.added; result.modified = tx.modified; result.removed = tx.removed;

    result.holdings = await syncInvestments(db, item, accountMap);
    await syncLiabilities(db, item, accountMap);

    // A CSV backfill imported before these Plaid rows arrived would otherwise count twice.
    const warnings: string[] = [];
    for (const accountId of accountMap.values()) await reconcileOverlap(db, accountId, warnings);
    if (warnings.length) console.error("[sync] overlap reconciliation", warnings.join("; "));

    // Banks linked back to back take turns here. A run that waited the whole window skips these stages; the
    // next sync catches up, since categorization takes every uncategorized row.
    const ran = await withPipelineLock(db, async () => {
      const since = tx.earliest ?? daysAgo(45);
      const tr = await detectTransfers(db, since);
      result.transfers = tr.paired;
      if (shared) shared.learning ??= await loadLearning(db);
      const cat = await categorizePending(db, { learning: shared?.learning });
      result.categorized = cat.categorized;
      const rb = await detectReimbursements(db, since);
      result.reimbursements = rb.suggested + rb.confirmed;
      return true;
    });
    if (!ran) notes.push("transfers, categories and reimbursements skipped: another sync held the lock");

    // The error is cleared only while the row still holds the code this sync started with, so an error or warning
    // a webhook stored meanwhile stays; a sticky warning is never cleared here.
    await db.from("plaid_items").update({ last_synced_at: new Date().toISOString() }).eq("id", item.id);
    if (!STICKY_CODES.includes(stored.error_code ?? "")) {
      const clear = db.from("plaid_items").update({ status: "active", error_code: null, error_message: null })
          .eq("id", item.id);
      await (stored.error_code ? clear.eq("error_code", stored.error_code) : clear.is("error_code", null));
    }
    if (run) {
      await db.from("sync_runs").update({ finished_at: new Date().toISOString(), status: "ok", added: tx.added,
        modified: tx.modified, removed: tx.removed, categorized: result.categorized, error: notes.join("; ") || null })
          .eq("id", run.id);
    }
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_code?: string; error_message?: string } }; message?: string };
    const code = err.response?.data?.error_code ?? null;
    const msg = err.response?.data?.error_message ?? err.message ?? "Unknown error";
    result.error = code ? `${code}: ${msg}` : msg;
    // A sign-in error always shows. Any other failure leaves a sticky warning, or an error a webhook stored during
    // this sync, in place; the run keeps its own error either way.
    const mark = db.from("plaid_items").update({
      status: code === "ITEM_LOGIN_REQUIRED" ? "login_required" : "error",
      error_code: code, error_message: msg,
    }).eq("id", item.id);
    if (code === "ITEM_LOGIN_REQUIRED") await mark;
    else if (!STICKY_CODES.includes(stored.error_code ?? "")) {
      await (stored.error_code ? mark.eq("error_code", stored.error_code) : mark.is("error_code", null));
    }
    if (run) await db.from("sync_runs").update({ finished_at: new Date().toISOString(), status: "error", error: result.error }).eq("id", run.id);
  }
  return result;
}

/** Syncs every Item that is not removed, 1 after another, loading the categorizer's learning once for all. */
export async function syncAllItems(db: AdminClient, trigger: "manual" | "cron" = "manual"): Promise<SyncResult[]> {
  const { data: items, error } = await db.from("plaid_items").select("*").neq("status", "removed");
  if (error) throw error;
  const out: SyncResult[] = [], shared: { learning?: Learning } = {};
  for (const item of items ?? []) out.push(await syncItem(db, item, trigger, undefined, shared));
  return out;
}

function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
