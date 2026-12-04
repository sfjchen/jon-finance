/**
 * MCP server tests on fixture rows, with no network and no real data: builds the server over an in-memory
 * Store, connects an SDK client through an in-memory transport, lists the tools and prompts, calls every read
 * tool, and checks the write guards (no overwrite of the owner's rows without `force`, dry runs change nothing,
 * repeat calls are no-ops, the audit log gets one line per change and no names or descriptions), and maps a
 * row the Supabase store loads through a fake client.
 * Usage: npx tsx scripts/test-mcp.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { LedgerRow } from "../src/lib/analytics/ledger";
import { breakdown, monthTotals } from "../src/lib/analytics/cash-flow";
import { addDays } from "../src/lib/analytics/recurring";
import type { Closes, Note } from "../src/lib/analytics/stock";
import { categoryById, primaryOf } from "../src/lib/categories";
import type { LinkRow } from "../src/lib/reimbursements/summary";
import { CHAT } from "../src/lib/reimbursements/match";
import { buildServer } from "../mcp/app";
import { EXPECT_KEYS, supabaseStore, type AccountRow, type Store, type TxnRow } from "../mcp/store";

const TODAY = "2026-11-30";
const dir = mkdtempSync(join(tmpdir(), "jf-mcp-"));
const auditPath = join(dir, "logs", "audit.log");

const ACCTS: AccountRow[] = [
  { id: "a-chk", name: "Checking", institution_name: "Bank", kind: "depository", subtype: "checking", mask: "1234",
    current_balance: 5000, available_balance: 4900, credit_limit: null, balance_as_of: TODAY, card_id: null,
    include_in_net_worth: true, is_active: true },
  { id: "a-card", name: "Card", institution_name: "Bank", kind: "credit", subtype: "credit card", mask: "9876",
    current_balance: 600, available_balance: null, credit_limit: 2000, balance_as_of: TODAY, card_id: null,
    include_in_net_worth: true, is_active: true },
  { id: "a-venmo", name: "Venmo", institution_name: "Venmo", kind: "depository", subtype: null, mask: null,
    current_balance: 80, available_balance: null, credit_limit: null, balance_as_of: TODAY, card_id: null,
    include_in_net_worth: true, is_active: true },
  { id: "a-brk", name: "Roth IRA", institution_name: "Broker", kind: "investment", subtype: "roth", mask: "5555",
    current_balance: 1000, available_balance: null, credit_limit: null, balance_as_of: TODAY, card_id: null,
    include_in_net_worth: true, is_active: true },
];

let seq = 0;

/** Builds one live transaction on `acct` with the fields a test cares about. */
function txn(acct: AccountRow, date: string, amount: number, desc: string, more: Partial<TxnRow> = {}): TxnRow {
  seq += 1;
  return {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`, account_id: acct.id,
    account: `${acct.institution_name} · ${acct.name}`, institution: acct.institution_name, account_kind: acct.kind,
    posted_date: date, authorized_date: null, amount, raw_description: desc, merchant_raw: null,
    merchant_norm: desc.toUpperCase(), category_id: null, category_source: "none", category_confidence: null,
    needs_review: false, plaid_pfc_primary: null, is_transfer: false, raw: {}, ...more,
  };
}

const [chk, card, venmo] = ACCTS as [AccountRow, AccountRow, AccountRow];
const TX = {
  dinner: txn(card, "2026-11-20", -120, "NOPA RESTAURANT", { category_id: "FOOD_AND_DRINK_RESTAURANT" }),
  payback: txn(venmo, "2026-11-21", 40, 'Alex Kim "nopa dinner"'),
  rent: txn(venmo, "2026-11-01", -800, 'Sam Lee "november"', { needs_review: true }),
  owner: txn(chk, "2026-11-05", -30, "CORNER STORE", {
    category_id: "FOOD_AND_DRINK_GROCERIES", category_source: "user",
  }),
  ref: txn(chk, "2026-11-06", -15, "ONLINE PMT REF 1234 5678 9012 ON 2026-11-06", { category_id: "GENERAL_SERVICES" }),
  pay: txn(chk, "2026-11-25", 2500, "PAYROLL", { category_id: "INCOME_WAGES", category_source: "plaid" }),
  old: txn(card, "2026-10-12", -45, "NOPA RESTAURANT", { category_id: "FOOD_AND_DRINK_RESTAURANT" }),
};
const txns: TxnRow[] = Object.values(TX);
const links: LinkRow[] = [
  { id: "10000000-0000-4000-8000-000000000001", expense_id: TX.dinner.id, repayment_id: TX.payback.id, amount: 40,
    status: "suggested", source: "auto", score: 0.8, reasons: ["memo names merchant"] },
  { id: "10000000-0000-4000-8000-000000000002", expense_id: TX.old.id, repayment_id: TX.payback.id, amount: 40,
    status: "rejected", source: "user", score: 0.5, reasons: [] },
];
/** Transaction id to its transfer_group_id, the column TxnRow does not carry. */
const groups = new Map<string, string>();
const aliases = new Map<string, string>();
const writes: string[] = [];
/** Runs once inside the next `updateTxn`, before it checks the row: an edit made on the page meanwhile. */
let race: (() => void) | undefined;

/** Derives the `v_ledger` row of a live transaction, as the view does (no transfers, net after confirmed links). */
function ledgerRow(t: TxnRow): LedgerRow {
  const cat = categoryById(t.category_id), prim = primaryOf(t.category_id);
  const acct = ACCTS.find((a) => a.id === t.account_id)!;
  const sum = (side: "expense_id" | "repayment_id") => links
    .filter((l) => l.status === "confirmed" && l[side] === t.id).reduce((s, l) => s + l.amount, 0);
  const repaid = sum("expense_id"), applied = sum("repayment_id");
  return {
    id: t.id, posted_date: t.posted_date, amount: t.amount, net: t.amount + repaid - applied,
    merchant_norm: t.merchant_norm,
    merchant_raw: t.merchant_raw, raw_description: t.raw_description, category_id: t.category_id,
    category_name: cat?.name ?? null, category_primary: prim?.id ?? null, category_primary_name: prim?.name ?? null,
    category_kind: cat?.kind ?? null, category_bucket: cat?.bucket ?? null, category_color: null, account_id: acct.id,
    account_name: acct.name, account_kind: acct.kind, institution_name: acct.institution_name, card_id: null,
  };
}

const notes: Note[] = [
  { id: "n1", ticker: "TOST", stance: "long", title: "Thesis", body: "Restaurant OS", source: null, as_of: TODAY },
  { id: "n2", ticker: null, stance: null, title: "Rules", body: "No single name over 10%", source: null, as_of: TODAY },
];
/** 60 daily fixture closes from 2026-10-01, rising `step` a day. */
const closes = (base: number, step: number): Closes =>
  Array.from({ length: 60 }, (_, i): [string, number] => [addDays("2026-10-01", i), base + step * i]);

const store: Store = {
  accounts: async () => ACCTS,
  ledger: async (since) => txns.filter((t) => !t.is_transfer && t.posted_date >= since).map(ledgerRow),
  txns: async (since) => txns.filter((t) => t.posted_date >= since).map((t) => ({ ...t })),
  txnsById: async (ids) => txns.filter((t) => ids.includes(t.id)).map((t) => ({ ...t })),
  links: async () => links.map((l) => ({ ...l, reasons: [...l.reasons] })),
  shared: async () => [],
  aliases: async () => new Map(aliases),
  cancels: async () => new Map(),
  snapshots: async () => [],
  flows: async () => [],
  netWorthDaily: async () => [
    { as_of: "2026-10-01", assets: 5500, liabilities: 500, net: 5000 },
    { as_of: "2026-11-29", assets: 6080, liabilities: 600, net: 5480 },
  ],
  statements: async () => [{
    account_id: card.id, as_of: TODAY, last_statement_balance: 500, last_statement_issue_date: "2026-11-10",
    next_payment_due_date: "2026-12-04", minimum_payment_amount: 35, last_payment_amount: null, last_payment_date: null,
    is_overdue: false,
  }],
  cards: async () => [],
  holdings: async () => [{
    account_id: "a-brk", security_id: "s1", as_of: TODAY, quantity: 2, cost_basis: 800, institution_price: 500,
    institution_value: 1000,
  }],
  securities: async () => [{
    id: "s1", ticker: "VTI", name: "Total Market", type: "etf", asset_class: "equity", close_price: 500,
    is_cash_equivalent: false,
  }],
  investmentTxns: async () => [],
  updateTxn: async (id, patch, expect) => {
    const t = txns.find((x) => x.id === id)!;
    race?.(); race = undefined;
    // The real store filters on these 3 columns alone; any other key would reach PostgREST as a bad filter.
    const extra = Object.keys(expect).filter((k) => !(EXPECT_KEYS as readonly string[]).includes(k));
    assert.deepEqual(extra, [], "updateTxn gets only the columns it checks");
    if (EXPECT_KEYS.some((k) => expect[k] !== undefined && t[k] !== expect[k])) {
      return false;
    }
    writes.push(`txn ${id}`);
    Object.assign(t, patch);
    return true;
  },
  clearTransfer: async (id) => {
    writes.push(`clear ${id}`);
    const legs = txns.filter((t) => t.id === id || (groups.has(id) && groups.get(t.id) === groups.get(id)));
    for (const t of legs) {
      Object.assign(t, { is_transfer: false, category_source: "user", needs_review: true });
      groups.delete(t.id);
    }
    return legs.map((t) => t.id);
  },
  updateLink: async (id, patch) => {
    writes.push(`link ${id}`);
    Object.assign(links.find((l) => l.id === id)!, patch);
  },
  upsertLink: async (l) => {
    writes.push(`upsert ${l.expense_id}`);
    const old = links.find((x) => x.expense_id === l.expense_id && x.repayment_id === l.repayment_id);
    if (old) Object.assign(old, l);
    else links.push({ ...l, id: `link-${links.length}`, score: null });
  },
  upsertAlias: async (k, name) => {
    writes.push(`alias ${k}`);
    aliases.set(k, name);
  },
  notes: async () => notes.map((n) => ({ ...n })),
  closes: async (tickers) => new Map(tickers.map((t) => [t, t === "SPY" ? closes(400, 0) : closes(100, 1)])),
  upsertNote: async (n) => {
    writes.push(`note ${n.ticker}`);
    const old = notes.find((x) => x.ticker === n.ticker && x.title === n.title);
    if (old) Object.assign(old, n);
    else notes.push({ ...n, id: `n${notes.length + 1}` });
  },
};

/** Returns the audit log lines written so far. */
function auditLines(): string[] {
  return existsSync(auditPath) ? readFileSync(auditPath, "utf8").trim().split("\n").filter(Boolean) : [];
}

/**
 * Fakes the Supabase client for 1 query: every filter returns the query, and awaiting it answers with `row` as
 * PostgREST would, keeping only the raw fields whose alias the select list names.
 */
function fakeDb(row: Record<string, unknown>): Parameters<typeof supabaseStore>[0] {
  let cols = "";
  const q: Record<string, unknown> = {};
  for (const m of ["from", "eq", "is", "in", "gte", "order", "range"]) q[m] = () => q;
  q.select = (c: string) => { cols = c; return q; };
  q.then = (done: (v: unknown) => void) => done({ error: null, data: [Object.fromEntries(Object.entries(row)
      .filter(([k]) => !["note", "type", "original_description", "counterparties"].includes(k) ||
        cols.includes(`${k}:raw->`)))] });
  return q as unknown as Parameters<typeof supabaseStore>[0];
}

/** Connects a client to a server built on the fixture Store and runs every check in order. */
async function main(): Promise<void> {
  const server = buildServer({
    store, today: () => TODAY, auditPath, siteUrl: "https://app.test",
    market: { quote: async () => null, filings: async () => ({ cik: null, filings: [] }) },
  });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  /** Calls a tool and returns its parsed JSON reply, asserting it succeeded unless `fail` is set. */
  const call = async (name: string, args: Record<string, unknown> = {}, fail = false) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    assert.equal(Boolean(res.isError), fail, `${name}: ${text}`);
    return (fail ? { error: text } : JSON.parse(text)) as Record<string, unknown>;
  };

  // Tools and prompts
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "accounts", "cards", "cash_flow", "categories", "investments", "link_repayment", "look_offs", "mark_transfer",
    "net_worth", "recurring", "reimbursements", "rename_person", "review_link", "review_queue", "save_note",
    "search_transactions", "set_category", "stock",
  ]);
  for (const t of tools) assert.ok(t.description && t.description.length > 40, `${t.name} has a description`);
  const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
  assert.deepEqual(prompts, ["monthly-checkin", "review-payments"]);
  const pr = await client.getPrompt({ name: "monthly-checkin", arguments: { month: "2026-11" } });
  assert.match((pr.messages[0]!.content as { text: string }).text, /cash_flow with month "2026-11"/);
  await client.getPrompt({ name: "review-payments", arguments: {} });

  // Read tools
  const acc = await call("accounts");
  assert.equal((acc.accounts as unknown[]).length, 4);
  assert.equal((acc.totals as { net: number }).net, 5480);
  assert.equal((acc.accounts as Array<{ mask: string | null }>)[0]!.mask, "••1234");

  const all = await call("search_transactions", { limit: 2 });
  assert.equal(all.count, txns.length);
  assert.equal((all.rows as unknown[]).length, 2);
  const refRow = await call("search_transactions", { text: "online pmt" });
  const desc = (refRow.rows as Array<{ description: string }>)[0]!.description;
  assert.equal(desc, "ONLINE PMT REF ••9012 ON 2026-11-06");
  const byPerson = await call("search_transactions", { person: "alex" });
  assert.equal(byPerson.count, 1);
  assert.equal((byPerson.rows as Array<{ memo: string }>)[0]!.memo, "nopa dinner");
  const food = await call("search_transactions", {
    category: "FOOD_AND_DRINK", direction: "out", min_amount: 50,
  });
  assert.equal(food.count, 1);
  assert.equal((await call("search_transactions", { category: "none" })).count, 2);

  const cf = await call("cash_flow", { month: "2026-11", months: 3 });
  const ledger = await store.ledger("2025-01-01");
  assert.equal(cf.spending, monthTotals(ledger, "2026-11").spending);
  assert.equal((cf.categories as unknown[]).length, breakdown(ledger, "2026-11").lines.length);
  assert.equal((cf.trend as unknown[]).length, 3);

  for (const name of ["recurring", "look_offs", "investments", "cards", "categories"]) await call(name);
  const nw = await call("net_worth", { history: "monthly" });
  assert.equal(nw.net, 5480);
  assert.equal(nw.change_30d, 480);
  const inv = await call("investments");
  const roth = (inv.tabs as Array<{ tab: string; totals: { gain: number } }>).find((t) => t.tab === "roth")!;
  assert.equal(roth.totals.gain, 200);
  const wl = await call("stock");
  assert.deepEqual((wl.watchlist as Array<{ ticker: string }>).map((w) => w.ticker), ["TOST"]);
  assert.equal((wl.portfolio_notes as unknown[]).length, 1);
  const vti = await call("stock", { ticker: "vti" });
  assert.equal((vti.position as { quantity: number }).quantity, 2);
  assert.equal(vti.price, 159, "last stored close without a live quote");
  assert.ok((vti.returns as { m1: number }).m1 > 0);
  await call("stock", { ticker: "ZZZZ" }, true);
  const cards = await call("cards");
  assert.equal((cards.cards as Array<{ due_soon_unpaid: boolean }>)[0]!.due_soon_unpaid, true);

  const queue = await call("review_queue", { queue: "payments" });
  assert.equal(queue.count, 2);
  const people = (queue.rows as Array<{ p2p: { person: string } | null }>).map((r) => r.p2p?.person);
  assert.deepEqual(people, ["Alex Kim", "Sam Lee"]);
  const lq = await call("review_queue", { queue: "links" });
  assert.equal(lq.suggested_count, 1);
  const sug = (lq.suggested as Array<{ link_id: string; purchase: { id: string } }>)[0]!;
  assert.equal(sug.purchase.id, TX.dinner.id);
  assert.equal((await call("reimbursements", { status: "all" })).purchase_count, 0);

  // Write guards
  const owner = await call("set_category", {
    items: [{ id: TX.owner.id, category_id: "GENERAL_MERCHANDISE", confidence: 0.9 }], reason: "test",
  });
  assert.equal((owner.results as Array<{ status: string }>)[0]!.status, "skipped");
  assert.equal(TX.owner.category_id, "FOOD_AND_DRINK_GROCERIES");

  const batch = await call("set_category", {
    items: [
      { id: TX.rent.id, category_id: "RENT_AND_UTILITIES_RENT", confidence: 0.8 },
      { id: TX.payback.id, category_id: "TRANSFER_IN_OTHER_TRANSFER_IN", confidence: 0.8 },
    ],
    reason: "memo says november rent",
  });
  assert.equal(batch.dry_run, true);
  assert.equal(batch.changed, 2);
  assert.equal(TX.rent.category_id, null);
  assert.equal(writes.length, 0);
  assert.equal(auditLines().length, 0);

  await call("set_category", {
    items: [{ id: TX.owner.id, category_id: "X_NOT_REAL", confidence: 1 }], reason: "bad id",
  }, true);

  const one = {
    items: [{ id: TX.rent.id, category_id: "RENT_AND_UTILITIES_RENT", confidence: 0.8 }], reason: "monthly rent",
  };
  const set = await call("set_category", one);
  assert.equal(set.dry_run, false);
  assert.deepEqual((set.results as Array<{ after: unknown }>)[0]!.after, {
    category_id: "RENT_AND_UTILITIES_RENT", category_source: "llm", category_confidence: 0.8, needs_review: false,
  });
  assert.equal(TX.rent.category_source, "llm");
  assert.equal(TX.rent.needs_review, false);
  assert.equal((await call("set_category", one)).changed, 0);
  // The owner delegating a row records it as their choice, which a forced recategorize never rewrites.
  const mine = await call("set_category", { ...one, owner_decided: true });
  assert.equal(mine.changed, 1);
  assert.equal(TX.rent.category_source, "user");
  assert.equal(TX.rent.category_confidence, 1);
  await call("set_category", { ...one, items: [{ ...one.items[0]!, confidence: 0.8 }] });
  assert.equal(TX.rent.category_source, "user");
  TX.rent.category_source = "llm"; TX.rent.category_confidence = 0.8;
  const forced = await call("set_category", {
    items: [{ id: TX.owner.id, category_id: "GENERAL_MERCHANDISE", confidence: 0.9 }], reason: "owner said so",
    force: true,
  });
  assert.equal(forced.changed, 1);

  // The owner files the row on the page between the tool's read and its write: the owner's choice stands.
  race = () => { TX.rent.category_source = "user"; };
  const raced = await call("set_category", { ...one, items: [{ ...one.items[0]!, category_id: "GENERAL_SERVICES" }] });
  assert.equal((raced.results as Array<{ status: string }>)[0]!.status, "skipped");
  assert.equal(TX.rent.category_id, "RENT_AND_UTILITIES_RENT");
  TX.rent.category_source = "llm";

  const move = { id: TX.ref.id, is_transfer: true, reason: "own account" };
  assert.equal((await call("mark_transfer", { ...move, dry_run: true })).changed, 1);
  assert.equal(TX.ref.is_transfer, false);
  await call("mark_transfer", move);
  assert.equal(TX.ref.is_transfer, true);
  assert.equal(TX.ref.category_source, "transfer");
  assert.equal((await call("mark_transfer", move)).changed, 0);
  const unmark = await call("mark_transfer", { ...move, is_transfer: false });
  assert.equal((unmark.results as Array<{ status: string }>)[0]!.status, "skipped");
  const onTransfer = await call("set_category", {
    items: [{ id: TX.ref.id, category_id: "GENERAL_MERCHANDISE", confidence: 0.9 }], reason: "not a transfer",
  });
  assert.equal(onTransfer.changed, 0);
  assert.equal(TX.ref.is_transfer, true);

  const confirm = { link_id: sug.link_id, decision: "confirm", owner_decided: false, reason: "memo names it" };
  const rev = await call("review_link", confirm);
  assert.equal(rev.changed, 1);
  assert.equal(links[0]!.status, "confirmed");
  assert.equal(links[0]!.source, "auto");
  assert.deepEqual(links[0]!.reasons, ["memo names merchant", CHAT], "the matcher's evidence plus the chat mark");
  assert.equal((await call("review_link", { ...confirm, reason: "again" })).changed, 0);
  const userLink = await call("review_link", {
    link_id: links[1]!.id, decision: "confirm", owner_decided: false, reason: "looks right",
  });
  assert.equal((userLink.results as Array<{ status: string }>)[0]!.status, "skipped");
  assert.equal(links[1]!.status, "rejected");

  const owed = await call("reimbursements");
  assert.equal((owed.totals as { received: number }).received, 40);

  await call("link_repayment", {
    repayment_id: TX.payback.id, expense_id: TX.old.id, amount: 45, owner_decided: true, reason: "too much",
  }, true);
  const before = writes.length;
  await call("link_repayment", {
    repayment_id: TX.payback.id, expense_id: TX.dinner.id, amount: 1, owner_decided: false, reason: "dry",
    dry_run: true,
  });
  assert.equal(writes.length, before);

  // Forcing past the owner's decision without owner_decided records the model's call as 'auto'.
  await call("review_link", {
    link_id: links[1]!.id, decision: "confirm", owner_decided: false, reason: "forced", force: true,
  });
  assert.equal(links[1]!.source, "auto");

  const named = await call("rename_person", { person: "Kim Alex", name: "Alex K", reason: "same person" });
  assert.equal(named.changed, 1);
  assert.equal(aliases.get("ALEX KIM"), "Alex K");
  const rename = { person: "alex kim", name: "Alex K", reason: "same person" };
  assert.equal((await call("rename_person", rename)).changed, 0);
  assert.equal((await call("search_transactions", { person: "alex k" })).count, 1);

  // Stock notes: stance pairing, dry run, replace by ticker and title, watchlist join
  await call("save_note", { ticker: "NBIS", stance: null, title: "Why", reason: "owner asked" }, true);
  const draft = { ticker: "nbis", stance: "watch", title: "Why", body: "GPU cloud", reason: "owner asked" };
  assert.equal((await call("save_note", { ...draft, dry_run: true })).changed, 1);
  assert.equal(notes.length, 2);
  assert.equal((await call("save_note", draft)).changed, 1);
  assert.equal((await call("save_note", draft)).changed, 0);
  assert.equal(notes.find((n) => n.ticker === "NBIS")?.source, "chat");
  assert.equal(((await call("stock")).watchlist as unknown[]).length, 2);
  const mineNote = { ticker: "TOST", stance: "long", title: "Thesis", body: "x", reason: "owner asked" };
  assert.equal(((await call("save_note", mineNote)).results as Array<{ status: string }>)[0]!.status, "skipped");
  assert.equal(notes[0]!.body, "Restaurant OS");

  // Audit log: one line per real change, no names, descriptions or memos
  const lines = auditLines();
  assert.equal(lines.length, 8);
  assert.equal(writes.length, 8);
  for (const l of lines) {
    const e = JSON.parse(l) as { ts: string; tool: string; id: string; reason: string };
    assert.ok(e.ts && e.tool && e.id && e.reason);
    assert.doesNotMatch(l, /Alex|Sam Lee|NOPA|november|CORNER|PAYROLL|GPU/i);
  }

  // The Supabase store: a Venmo row synced before raw_description kept the quoted line has its person and memo
  // only in Plaid's original description. The tools see them, with the memo's long digit run masked.
  const odRow = {
    id: "00000000-0000-4000-8000-000000000099", account_id: venmo.id, posted_date: "2026-11-27",
    authorized_date: null, amount: "-60", raw_description: "VENMO PAYMENT", merchant_raw: null,
    merchant_norm: "VENMO PAYMENT", category_id: null, category_source: "none", category_confidence: null,
    needs_review: true, plaid_pfc_primary: "TRANSFER_OUT", is_transfer: false, note: null, type: null,
    original_description: 'Jo Park "ski 123456789 deposit"', counterparties: null,
    accounts: { institution_name: "Venmo", kind: "depository", name: "Venmo", mask: null },
  };
  const [stored] = await supabaseStore(fakeDb(odRow)).txnsById([odRow.id]);
  txns.push(stored!);
  const jo = await call("search_transactions", { person: "jo park" });
  assert.equal(jo.count, 1, "the person comes from the original description");
  assert.equal((jo.rows as Array<{ memo: string }>)[0]!.memo, "ski ••6789 deposit");
  assert.doesNotMatch(JSON.stringify(jo), /123456789/);

  // Clearing a paired transfer, forced, clears both legs and files them as the owner's, so pairing skips them.
  const leg = txn(card, "2026-11-06", 15, "PAYMENT THANK YOU", { is_transfer: true, category_source: "transfer" });
  txns.push(leg);
  groups.set(TX.ref.id, "g1").set(leg.id, "g1");
  const clear = { ...move, is_transfer: false, reason: "not a transfer", force: true };
  assert.equal((await call("mark_transfer", { ...clear, dry_run: true })).changed, 1);
  assert.equal(leg.is_transfer, true, "a dry run clears nothing");
  const cleared = await call("mark_transfer", clear);
  const [out] = cleared.results as Array<{ status: string; after: Record<string, unknown> }>;
  assert.equal(out!.status, "updated");
  assert.deepEqual(new Set(out!.after.cleared as string[]), new Set([TX.ref.id, leg.id]));
  for (const t of [TX.ref, leg]) {
    assert.equal(t.is_transfer, false);
    assert.equal(t.category_source, "user", "pairing skips the owner's rows");
    assert.equal(t.needs_review, true);
    assert.ok(!groups.has(t.id), "the group is cleared");
  }
  assert.match(auditLines().at(-1)!, new RegExp(`"cleared":\\[.*${leg.id}`));
  assert.equal((await call("mark_transfer", clear)).changed, 0);

  // A cleared transfer still waits for review, so filing it needs no force; once filed by the owner it does.
  const file = { items: [{ id: leg.id, category_id: "GENERAL_MERCHANDISE", confidence: 0.8 }], reason: "a refund" };
  assert.equal((await call("set_category", file)).changed, 1);
  assert.equal(leg.category_source, "llm");
  assert.equal(leg.needs_review, false);
  Object.assign(leg, { category_source: "user" });
  const again = await call("set_category", { ...file, items: [{ ...file.items[0]!, category_id: "TRAVEL" }] });
  assert.equal((again.results as Array<{ status: string }>)[0]!.status, "skipped");

  await client.close();
  rmSync(dir, { recursive: true, force: true });
  console.log("mcp ok");
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
