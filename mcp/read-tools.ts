/**
 * Read tools of the personal-finance MCP server. Each one loads rows through the Store and runs the same pure
 * analytics function the matching page runs (cash flow, recurring, net worth, investments, stocks, cards,
 * look-offs, reimbursements), with the page's own windows, so a number in chat equals the number on the page.
 * Amounts are signed numbers (negative = money left the account), dates are ISO strings, and descriptions have
 * long digit runs masked.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  breakdown, fiftyThirtyTwenty, largest, monthTotals, shiftMonth, trend, type CatLine,
} from "@/lib/analytics/cash-flow";
import { findLookOffs } from "@/lib/analytics/checks";
import { allocation, buildPositions, concentrated, isRoth, totals, type SecIn } from "@/lib/analytics/investments";
import {
  breakdown as nwBreakdown, buckets, changeSince, emergencyMonths, essentialMonthly, rebuildHistory, shiftDays,
} from "@/lib/analytics/net-worth";
import { addDays, detectRecurring, HISTORY_DAYS as RECURRING_DAYS } from "@/lib/analytics/recurring";
import { filledQty } from "@/lib/analytics/returns";
import { stockStats, type Closes } from "@/lib/analytics/stock";
import {
  buildRanks, cardStatus, parseProgram, rewardLeak, toPurchases, whichCard, type RewardCard,
} from "@/lib/analytics/rewards";
import { flattenCategories, primaryOf } from "@/lib/categories";
import { guessP2P, learnP2P, p2pOf, rankExpenses } from "@/lib/reimbursements/match";
import { aliasName, summarize, type PersonLine } from "@/lib/reimbursements/summary";
import { guarded, redact, reply, txnView, type Ctx } from "./shared";

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const TICKER = z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z][A-Z0-9.-]{0,9}$/, "a ticker like TOST"));
const BENCHMARK = "SPY";
const MONTH = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "YYYY-MM");
const READ = { readOnlyHint: true, openWorldHint: false } as const;
/** Days of history the Reimbursements and look-off views read, as on their pages. */
const HISTORY_DAYS = 400;
/** Days an unlinked repayment keeps asking for attention, as on the Reimbursements page. */
const UNMATCHED_DAYS = 90;

/** Rounds a category line and its children to the fields the chat needs. */
function catLine(l: CatLine): Record<string, unknown> {
  return {
    id: l.id, name: l.name, amount: l.amount, avg_prior_3: l.avg3, change_pct: l.pct, drift: l.flag, share: l.share,
    ...(l.kids.length ? { kids: l.kids.map(catLine) } : {}),
  };
}

/** Drops a person line's internal key, keeping what the chat needs. */
function personLine(p: PersonLine) {
  return { person: p.person, expected: p.expected, received: p.received, outstanding: p.outstanding };
}

/** Registers the 12 read tools on `server`. */
export function registerReadTools(server: McpServer, ctx: Ctx): void {
  const { store } = ctx;

  server.registerTool("accounts", {
    title: "Accounts and balances",
    description: "Lists linked accounts with balance, available balance, credit limit and balance date, plus totals " +
      "(cash, invested, owed, net worth over accounts counted in net worth). Credit and loan balances are positive " +
      "amounts owed. Only the last 4 digits of an account number are shown.",
    inputSchema: { include_inactive: z.boolean().default(false).describe("Also list closed or hidden accounts") },
    annotations: READ,
  }, ({ include_inactive }) => guarded(async () => {
    const rows = (await store.accounts()).filter((a) => include_inactive || a.is_active);
    return reply({
      accounts: rows.map((a) => ({
        id: a.id, name: a.name, institution: a.institution_name, kind: a.kind, subtype: a.subtype,
        mask: a.mask ? `••${a.mask}` : null, balance: a.current_balance, available: a.available_balance,
        credit_limit: a.credit_limit, as_of: a.balance_as_of, in_net_worth: a.include_in_net_worth, active: a.is_active,
      })),
      totals: buckets(rows.filter((a) => a.is_active && a.include_in_net_worth)),
    });
  }));

  server.registerTool("search_transactions", {
    title: "Search transactions",
    description: "Finds posted transactions, newest first, with every filter combined (AND). `text` matches the " +
      "merchant, description and payment memo; `person` matches the counterparty of a Venmo/Zelle/PayPal payment. " +
      "`amount` is signed (negative = money out); `net` is the amount after confirmed reimbursements and is what " +
      "the pages sum (null for transfers). Returns `count` (all matches) and up to `limit` rows.",
    inputSchema: {
      from: DATE.optional().describe("First posted date, inclusive"),
      to: DATE.optional().describe("Last posted date, inclusive"),
      text: z.string().min(2).max(80).optional(),
      category: z.string().max(80).optional()
        .describe("Category id (a primary id covers its children), or 'none' for uncategorized"),
      account_id: z.string().uuid().optional(),
      person: z.string().min(2).max(80).optional(),
      min_amount: z.number().nonnegative().optional().describe("Smallest absolute amount"),
      max_amount: z.number().nonnegative().optional().describe("Largest absolute amount"),
      direction: z.enum(["in", "out"]).optional(),
      needs_review: z.boolean().optional(),
      include_transfers: z.boolean().default(true),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: READ,
  }, (a) => guarded(async () => {
    const since = a.from ?? "1900-01-01";
    const [txns, ledger, aliases] = await Promise.all([store.txns(since), store.ledger(since), store.aliases()]);
    const net = new Map(ledger.map((r) => [r.id, r.net]));
    const text = a.text?.toLowerCase(), who = a.person?.toLowerCase();
    const hits = txns.filter((t) => {
      const abs = Math.abs(t.amount);
      if ((a.to && t.posted_date > a.to) || (a.account_id && t.account_id !== a.account_id)) return false;
      if ((a.min_amount !== undefined && abs < a.min_amount) || (a.max_amount !== undefined && abs > a.max_amount)) {
        return false;
      }
      if ((a.direction === "in" && t.amount <= 0) || (a.direction === "out" && t.amount >= 0)) return false;
      if (a.needs_review !== undefined && t.needs_review !== a.needs_review) return false;
      if (!a.include_transfers && t.is_transfer) return false;
      if (a.category === "none" ? t.category_id !== null :
        a.category && t.category_id !== a.category && primaryOf(t.category_id)?.id !== a.category) return false;
      const p = text || who ? p2pOf(t) : null;
      if (text && ![t.merchant_norm, t.merchant_raw, t.raw_description, p?.memo]
        .some((s) => s?.toLowerCase().includes(text))) return false;
      if (who && !(p && [p.person, aliasName(p.person, aliases)].some((s) => s?.toLowerCase().includes(who)))) {
        return false;
      }
      return true;
    }).sort((x, y) => y.posted_date.localeCompare(x.posted_date) || y.id.localeCompare(x.id));
    return reply({
      count: hits.length,
      rows: hits.slice(0, a.limit).map((t) => {
        const p = p2pOf(t);
        return {
          ...txnView(t), net: net.get(t.id) ?? null, category_source: t.category_source,
          confidence: t.category_confidence, needs_review: t.needs_review, is_transfer: t.is_transfer,
          ...(p ? { person: aliasName(p.person, aliases), memo: redact(p.memo) } : {}),
        };
      }),
    });
  }));

  server.registerTool("cash_flow", {
    title: "Monthly cash flow",
    description: "One month's income, spending, net and savings rate; spending by category with the change against " +
      "the 3 months before (drift = more than 25% and $25 off); the 50/30/20 split; the 8 largest purchases; and " +
      "a trend of income and spending for the last `months` months (12 like the page). Same numbers as the " +
      "Cash flow page. Without " +
      "`month` it picks the current month, or last month when nothing has posted yet.",
    inputSchema: {
      month: MONTH.optional(),
      months: z.number().int().min(1).max(24).default(12).describe("Trend length, ending at `month`"),
    },
    annotations: READ,
  }, ({ month, months }) => guarded(async () => {
    const now = ctx.today().slice(0, 7);
    const rows = await store.ledger(`${shiftMonth(month ?? now, -Math.max(13, months))}-01`);
    const m = month ?? (rows.some((r) => r.posted_date.startsWith(now)) ? now : shiftMonth(now, -1));
    const { lines, total } = breakdown(rows, m);
    const split = fiftyThirtyTwenty(rows, m);
    return reply({
      month: m, ...monthTotals(rows, m), categories: lines.map(catLine), spending_by_category_total: total,
      fifty_thirty_twenty: { buckets: split.buckets, unbucketed: split.other },
      largest: largest(rows, m).map((r) => ({
        id: r.id, date: r.posted_date, merchant: redact(r.merchant_norm), net: r.net, category: r.category_name,
      })),
      trend: trend(rows, m, months).months.map((x) => ({
        month: x.month, income: x.income, spending: x.spending, net: x.income - x.spending,
      })),
      url: `${ctx.siteUrl}/cash-flow?month=${m}`,
    });
  }));

  server.registerTool("recurring", {
    title: "Recurring charges",
    description: "Subscriptions and bills detected from 2 years of charges: cadence, typical and last amount, next " +
      "expected date, monthly cost, price increases (creep) and the ones due in the next 14 days. A series the " +
      "owner marked cancelled is stopped, unless it charged after the cancel date (charged_after_cancel). Same " +
      "as the Recurring page.",
    inputSchema: { include_stopped: z.boolean().default(false).describe("Also list series that stopped charging") },
    annotations: READ,
  }, ({ include_stopped }) => guarded(async () => {
    const today = ctx.today();
    const [rows, cancels] = await Promise.all([store.ledger(addDays(today, -RECURRING_DAYS)), store.cancels()]);
    const all = detectRecurring(rows, today, cancels);
    const view = (s: (typeof all)[number]) => ({
      merchant: redact(s.merchant), cadence: s.cadence, typical: s.typical, last_amount: s.lastAmount,
      last_date: s.lastDate, next: s.next, monthly: s.monthly, price_increase: s.creep, prior_typical: s.prior,
      subscription: s.sub, category: s.categoryName, charges: s.count, cancelled_on: s.cancelledOn,
      cancelled_month_only: s.cancelApprox, charged_after_cancel: s.chargedAfterCancel,
    });
    const active = all.filter((s) => !s.stopped);
    return reply({
      monthly_total: active.reduce((t, s) => t + s.monthly, 0),
      active: active.map(view),
      upcoming_14_days: active.filter((s) => s.next >= today && s.next <= addDays(today, 14))
        .sort((a, b) => a.next.localeCompare(b.next))
        .map((s) => ({ merchant: redact(s.merchant), next: s.next, amount: s.lastAmount })),
      price_increases: active.filter((s) => s.creep).map((s) => redact(s.merchant)),
      ...(include_stopped ? { stopped: all.filter((s) => s.stopped).map(view) } : {}),
      url: `${ctx.siteUrl}/recurring`,
    });
  }));

  server.registerTool("net_worth", {
    title: "Net worth",
    description: "Current net worth split into cash, invested, other and owed; change over 30 and 365 days; " +
      "months of essential spending the cash covers; each account's balance and share; and history: daily " +
      "snapshots (real true), and before the first sync cash minus card debt rebuilt from transactions (real " +
      "false), as on the Net worth chart. Same as the Net worth page.",
    inputSchema: {
      history: z.enum(["none", "monthly", "daily_90"]).default("monthly")
        .describe("monthly = last point of each month (up to 24), daily_90 = last 90 points"),
    },
    annotations: READ,
  }, ({ history }) => guarded(async () => {
    const today = ctx.today();
    const [accts, series, ledger] = await Promise.all([
      store.accounts(), store.netWorthDaily(), store.ledger(shiftDays(today, -125)),
    ]);
    const [snaps, flows] = history === "none" ? [[], []] : await Promise.all([store.snapshots(), store.flows()]);
    const nw = accts.filter((a) => a.is_active && a.include_in_net_worth);
    const b = buckets(nw), ess = essentialMonthly(ledger, today);
    const rebuilt = history === "none" ? [] : rebuildHistory(
      nw.map((a) => ({
        kind: a.kind, current_balance: a.current_balance, snaps: snaps.filter((x) => x.account_id === a.id),
        flows: flows.filter((f) => f.account_id === a.id),
      })),
      today, series[0]?.as_of ?? shiftDays(today, 1),
    );
    const chart = [...rebuilt, ...series.map((p) => ({ ...p, real: true }))];
    const monthEnds = [...new Map(chart.map((p) => [p.as_of.slice(0, 7), p])).values()].slice(-24);
    return reply({
      as_of: today, ...b, change_30d: changeSince(series, b.net, today, 30),
      change_365d: changeSince(series, b.net, today, 365),
      essential_monthly: ess.avg, emergency_months: emergencyMonths(b.cash, ess.avg),
      accounts: nwBreakdown(nw).map((r) => ({
        id: r.id, name: r.name, institution: r.institution, kind: r.kind, balance: r.balance, debt: r.debt,
        share: r.share,
      })),
      history: history === "none" ? [] : history === "monthly" ? monthEnds : chart.slice(-90),
      url: `${ctx.siteUrl}/net-worth`,
    });
  }));

  server.registerTool("investments", {
    title: "Investments",
    description: "Holdings from each investment account's latest snapshot, split into taxable and Roth like the " +
      "Investments page: positions with value, cost and unrealized gain, totals, allocation by asset class, " +
      "positions over 10% of the portfolio, and the 15 newest investment transactions.",
    inputSchema: {},
    annotations: READ,
  }, () => guarded(async () => {
    const accts = (await store.accounts()).filter((a) => a.kind === "investment" && a.is_active);
    const [held, secRows] = await Promise.all([store.holdings(accts.map((a) => a.id)), store.securities()]);
    const secs = new Map(secRows.map((s): [string, SecIn] => [s.id, s]));
    const tabs = await Promise.all([false, true].map(async (roth) => {
      const mine = accts.filter((a) => isRoth(a) === roth), ids = mine.map((a) => a.id);
      const pos = buildPositions(held.filter((h) => ids.includes(h.account_id)), secs);
      const tx = await store.investmentTxns(ids, 15);
      return {
        tab: roth ? "roth" : "taxable",
        accounts: mine.map((a) => ({ id: a.id, name: a.name, balance: a.current_balance })),
        totals: totals(pos), allocation: allocation(pos),
        concentrated: concentrated(pos).map((p) => p.ticker),
        positions: pos.map((p) => ({
          ticker: p.ticker, name: p.name, asset_class: p.assetClass, cash: p.cash, quantity: p.quantity, price: p.price,
          value: p.value, cost: p.cost, gain: p.gain, share: p.share,
        })),
        recent: tx.map((x) => ({
          date: x.date, type: x.type, security: secs.get(x.security_id ?? "")?.ticker ?? x.name,
          quantity: filledQty(x), price: x.price, amount: x.amount,
        })),
      };
    }));
    return reply({ tabs, url: `${ctx.siteUrl}/investments` });
  }));

  server.registerTool("stock", {
    title: "Stock",
    description: "With a ticker: live price and day change, my position across accounts (shares, value, cost, " +
      "gain), 1D/1M/YTD/1Y returns against SPY, 52-week range, drawdowns, volatility, beta, my buys and sells, my " +
      "notes on it, and recent SEC filings, as on its stock page. Without one: the watchlist (tickers with notes " +
      "that I do not hold, with stance and latest note) and my portfolio-wide notes. Read only: nothing here " +
      "trades or places orders.",
    inputSchema: { ticker: TICKER.optional().describe("e.g. TOST; omit for the watchlist and portfolio notes") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ ticker }) => guarded(async () => {
    const [accts, secRows, notes] = await Promise.all([store.accounts(), store.securities(), store.notes()]);
    const inv = accts.filter((a) => a.kind === "investment" && a.is_active);
    const held = await store.holdings(inv.map((a) => a.id));
    const secs = new Map(secRows.map((s): [string, SecIn] => [s.id, s]));
    const pos = buildPositions(held, secs).filter((p) => p.quantity !== 0);
    if (!ticker) {
      const heldT = new Set(pos.map((p) => p.ticker));
      const latest = new Map<string, (typeof notes)[number]>();
      for (const n of notes) if (n.ticker && !heldT.has(n.ticker) && !latest.has(n.ticker)) latest.set(n.ticker, n);
      return reply({
        watchlist: [...latest.values()].map((n) => ({
          ticker: n.ticker, stance: n.stance, note: n.title, as_of: n.as_of,
          url: `${ctx.siteUrl}/investments/${n.ticker}`,
        })),
        portfolio_notes: notes.filter((n) => !n.ticker).map((n) => ({ title: n.title, body: n.body, as_of: n.as_of })),
        held: pos.map((p) => p.ticker).filter(Boolean),
        url: `${ctx.siteUrl}/investments`,
      });
    }
    const today = ctx.today();
    const [quote, bQuote, sec, stored] = await Promise.all([
      ctx.market.quote(ticker), ctx.market.quote(BENCHMARK), ctx.market.filings(ticker),
      store.closes([ticker, BENCHMARK], addDays(today, -400)),
    ]);
    /** Appends the live price to stored closes when it is from a later day. */
    const withLive = (c: Closes, q: typeof quote): Closes => {
      const day = q?.time ? new Date(q.time * 1000).toISOString().slice(0, 10) : null;
      return q && day && day > (c.at(-1)?.[0] ?? "") ? [...c, [day, q.price]] : c;
    };
    const st = stockStats(withLive(stored.get(ticker) ?? [], quote), withLive(stored.get(BENCHMARK) ?? [], bQuote));
    const ids = new Set(secRows.filter((s) => s.ticker === ticker).map((s) => s.id));
    const mine = notes.filter((n) => n.ticker === ticker);
    if (!quote && ids.size === 0 && mine.length === 0) throw new Error(`No quote, holding or note for ${ticker}`);
    const p = pos.find((x) => ids.has(x.security_id)) ?? null;
    const trades = (await store.investmentTxns(inv.map((a) => a.id), 1000))
      .filter((x) => x.security_id && ids.has(x.security_id) && (x.type === "buy" || x.type === "sell"));
    return reply({
      ticker, name: quote?.name ?? p?.name ?? null,
      price: quote?.price ?? st.last?.close ?? null, prev_close: quote?.prevClose ?? null,
      position: p && {
        quantity: p.quantity, price: p.price, value: p.value, cost: p.cost, gain: p.gain, share_of_portfolio: p.share,
        accounts: held.filter((h) => ids.has(h.security_id) && h.quantity !== 0)
          .map((h) => ({ account: inv.find((a) => a.id === h.account_id)?.name, quantity: h.quantity })),
      },
      returns: st.ret, benchmark: BENCHMARK, benchmark_returns: st.bench,
      range_52w: { high: quote?.hi52 ?? st.hi52, low: quote?.lo52 ?? st.lo52 },
      max_drawdown: st.maxDD, current_drawdown: st.curDD, volatility: st.vol, beta: st.beta, correlation: st.corr,
      trades: trades.map((x) => ({
        date: x.date, side: x.type, quantity: filledQty(x), price: x.price, amount: x.amount,
      })),
      notes: mine.map((n) => ({ stance: n.stance, title: n.title, body: n.body, as_of: n.as_of, source: n.source })),
      filings: sec.filings,
      url: `${ctx.siteUrl}/investments/${ticker}`,
    });
  }));

  server.registerTool("cards", {
    title: "Credit cards",
    description: "Each active credit card's balance, limit, utilization (flag over 30%), statement balance, due date " +
      "and days left (flag when 7 or fewer and unpaid); the best card per spending category from 90 days of " +
      "purchases; and reward leak (rewards missed by not using the best card), worst merchants first. Same as " +
      "the Cards page.",
    inputSchema: {},
    annotations: READ,
  }, () => guarded(async () => {
    const today = ctx.today();
    const [accts, cardRows, stmts, ledger] = await Promise.all([
      store.accounts(), store.cards(), store.statements(), store.ledger(shiftDays(today, -90)),
    ]);
    const latest = new Map<string, (typeof stmts)[number]>();
    for (const s of stmts) if (!latest.has(s.account_id)) latest.set(s.account_id, s);
    const limits = new Map(cardRows.map((c) => [c.id, c.credit_limit]));
    const cards: RewardCard[] = [];
    for (const c of cardRows) {
      const program = parseProgram(c.reward_program);
      if (program) cards.push({ id: c.id, name: c.name, program });
    }
    const names = new Map(cards.map((c) => [c.id, c.name]));
    const purchases = toPurchases(ledger), ranks = buildRanks(cards, purchases);
    const leak = rewardLeak(purchases, cards, ranks);
    return reply({
      cards: accts.filter((a) => a.kind === "credit" && a.is_active).map((a) => {
        const st = cardStatus(
          {
            current_balance: a.current_balance, credit_limit: a.credit_limit,
            card_limit: limits.get(a.card_id ?? "") ?? null,
          },
          latest.get(a.id) ?? null, today,
        );
        return {
          id: a.id, name: a.name, institution: a.institution_name, mask: a.mask ? `••${a.mask}` : null,
          reward_card: names.get(a.card_id ?? "") ?? null, balance: st.balance, limit: st.limit, utilization: st.util,
          high_utilization: st.utilFlag, statement_balance: st.statement, due: st.due, due_in_days: st.dueIn,
          due_soon_unpaid: st.dueFlag, minimum_payment: st.minPayment,
        };
      }),
      best_card_by_category: whichCard(purchases, cards, ranks).map((r) => ({
        category: r.label, spend_90d: r.spend, best: names.get(r.best) ?? r.best,
        rates: Object.fromEntries(Object.entries(r.rates).map(([id, rate]) => [names.get(id) ?? id, rate])),
      })),
      reward_leak_90d: {
        earned: leak.earned, best_possible: leak.best, missed: leak.leak,
        merchants: leak.merchants.slice(0, 10).map((m) => ({ ...m, merchant: redact(m.merchant) })),
      },
      url: `${ctx.siteUrl}/cards`,
    });
  }));

  server.registerTool("look_offs", {
    title: "Anything look off?",
    description: "The home page's findings for the last 45 days: possible duplicate charges, fees, price increases, " +
      "unusually large charges and categories running hot, biggest dollar amount first, each with a link to its rows.",
    inputSchema: {},
    annotations: READ,
  }, () => guarded(async () => {
    const today = ctx.today();
    const found = findLookOffs(await store.ledger(addDays(today, -HISTORY_DAYS)), today);
    return reply({
      findings: found.map((f) => ({
        kind: f.kind, title: redact(f.title), detail: redact(f.detail), amount: f.amount,
        url: `${ctx.siteUrl}${f.href}`,
      })),
    });
  }));

  server.registerTool("reimbursements", {
    title: "Reimbursements owed",
    description: "What friends still owe for shared purchases (400 days, confirmed links only): totals, per person " +
      "(expected, received, outstanding) and per purchase with who paid what, plus how many repayments from the " +
      "last 90 days are not linked yet. Same as the Reimbursements page.",
    inputSchema: {
      status: z.enum(["open", "all"]).default("open").describe("open = purchases with money still owed"),
      limit: z.number().int().min(1).max(200).default(30),
    },
    annotations: READ,
  }, ({ status, limit }) => guarded(async () => {
    const today = ctx.today();
    const [txns, links, shared, aliases] = await Promise.all([
      store.txns(addDays(today, -HISTORY_DAYS)), store.links(), store.shared(), store.aliases(),
    ]);
    const s = summarize(txns, links, shared, aliases);
    const list = s.expenses.filter((e) => status === "all" || e.status === "open");
    return reply({
      totals: s.totals,
      people: s.people.map(personLine),
      purchase_count: list.length,
      purchases: list.slice(0, limit).map((e) => ({
        purchase: txnView(e.expense), expected: e.expected, expected_by: e.expectedBy, received: e.received,
        outstanding: e.outstanding, status: e.status, even_split_hint: e.splitHint,
        people: e.people.map(personLine),
        repayments: e.links.map((l) => ({
          link_id: l.id, repayment_id: l.repayment_id, person: l.person, date: l.repayment.posted_date,
          amount: l.amount, memo: redact(l.memo),
        })),
      })),
      unlinked_repayments_90d: s.unmatched
        .filter((u) => u.repayment.posted_date >= addDays(today, -UNMATCHED_DAYS)).length,
      url: `${ctx.siteUrl}/reimbursements`,
    });
  }));

  server.registerTool("review_queue", {
    title: "Review queues",
    description: "The 2 queues the owner clears. `payments`: posted non-transfer rows that are uncategorized or " +
      "flagged for review, newest first, with the payment's person and memo and the matcher's guess from the " +
      "owner's past choices. `links`: suggested repayment-to-purchase links with score, reasons and the next best " +
      "purchases, plus repayments from the last 90 days not linked to anything, with their candidates.",
    inputSchema: {
      queue: z.enum(["payments", "links"]),
      only_p2p: z.boolean().default(false).describe("payments: only Venmo/Zelle/PayPal/Cash App payments"),
      limit: z.number().int().min(1).max(200).default(25),
    },
    annotations: READ,
  }, ({ queue, only_p2p, limit }) => guarded(async () => {
    const today = ctx.today();
    if (queue === "payments") {
      const [txns, aliases] = await Promise.all([store.txns(addDays(today, -730)), store.aliases()]);
      const learned = learnP2P(txns);
      const open = txns.filter((t) => !t.is_transfer && (t.needs_review || !t.category_id))
        .map((t) => ({ t, p: p2pOf(t) })).filter(({ p }) => !only_p2p || p)
        .sort((a, b) => b.t.posted_date.localeCompare(a.t.posted_date));
      return reply({
        count: open.length, p2p_count: open.filter(({ p }) => p).length,
        rows: open.slice(0, limit).map(({ t, p }) => ({
          ...txnView(t), category_source: t.category_source, confidence: t.category_confidence,
          needs_review: t.needs_review,
          p2p: p ? { rail: p.rail, person: aliasName(p.person, aliases), memo: redact(p.memo) } : null,
          guess: p && t.amount < 0 ? guessP2P(p, learned) : null,
        })),
      });
    }
    const [txns, links, shared, aliases] = await Promise.all([
      store.txns(addDays(today, -HISTORY_DAYS)), store.links(), store.shared(), store.aliases(),
    ]);
    const s = summarize(txns, links, shared, aliases), byId = new Map(txns.map((t) => [t.id, t]));
    const candidate = (c: { expense_id: string; score: number; reasons: string[] }) =>
      ({ ...txnView(byId.get(c.expense_id)!), score: c.score, reasons: c.reasons });
    const unlinked = s.unmatched.filter((u) => u.repayment.posted_date >= addDays(today, -UNMATCHED_DAYS));
    return reply({
      suggested_count: s.review.length,
      suggested: s.review.slice(0, limit).map((v) => ({
        link_id: v.id, score: v.score, reasons: v.reasons, amount: v.amount, person: v.person, memo: redact(v.memo),
        repayment: txnView(v.repayment), purchase: txnView(v.expense),
        alternatives: rankExpenses(v.repayment, txns).filter((c) => c.expense_id !== v.expense_id).slice(0, 3)
          .map(candidate),
      })),
      unlinked_count: unlinked.length,
      unlinked: unlinked.slice(0, limit).map((u) => ({
        repayment: txnView(u.repayment), remaining: u.remaining, person: u.person, memo: redact(u.memo),
        candidates: u.candidates.slice(0, 3).map(candidate),
      })),
    });
  }));

  server.registerTool("categories", {
    title: "Categories",
    description: "The category ids `set_category` accepts (Plaid personal finance codes), with name, parent, kind " +
      "(income, expense, transfer, investment) and 50/30/20 bucket.",
    inputSchema: { kind: z.enum(["income", "expense", "transfer", "investment"]).optional() },
    annotations: READ,
  }, ({ kind }) => guarded(async () => reply({
    categories: flattenCategories().filter((c) => !kind || c.kind === kind)
      .map((c) => ({ id: c.id, name: c.name, parent: c.parent_id, kind: c.kind, bucket: c.bucket })),
  })));
}
