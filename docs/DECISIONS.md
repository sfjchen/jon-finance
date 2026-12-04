# Decision Log

Decisions made with Jon on 2026-10-04 after the research in `docs/research/`. Each entry: decision, alternatives, rationale. Change a decision by adding a new dated entry, not by editing history.

## D1. Purpose and scope
**Decision:** Read-only personal finance insights. No money movement, no order placement, no bill pay. Ever.
**Rationale:** Jon wants understanding and recommendations, not active management. Keeps the threat model small: a compromised app can only read.

## D2. Ingestion: Plaid Trial + manual Fidelity CSV + one-time history backfill
**Decision:** Plaid Trial plan (free, 10 Items, real production data) for Wells Fargo, Chase (both cards share one Item), U.S. Bank, Discover, Robinhood, Venmo (payments + Venmo Credit Card via the same Item), PayPal. **Fidelity Roth IRA via monthly manual CSV** (Activity + Positions). One-time CSV backfill of all available history from every institution.
**Alternatives rejected:** SimpleFIN ($15/yr) fails the "covers everything" test (no Venmo/PayPal; Fidelity feed flaky, CUSIPs not tickers). Unofficial scrapers (robin_stocks) require storing passwords and break. Teller has no brokerage.
**Rationale:** Plaid Trial covers 7 of 8 institutions for $0 with OAuth (no stored passwords). Fidelity gates Plaid access to paid Growth tier via Akoya.
**Item budget:** 7 Items used of 10. Deleting Items does not free slots, so link carefully.
**Open risk:** Discover is migrating to Capital One through 2027; expect to relink once.

## D3. Stack: TypeScript everywhere on Vercel + Supabase
**Decision:** Next.js 16 App Router (TypeScript strict, Tailwind v4) on Vercel Hobby. Supabase Free (new dedicated project `personal-finance`, ref `wnwwqpfooftxzxmsjkhn`, us-west-1). Vercel Cron triggers sync and keepalive. shadcn/ui + Recharts v3 + TanStack Table + Geist.
**Alternatives rejected:** Python pipeline (two codebases, needs a machine for cron), Streamlit (UI ceiling too low for the "copy the best apps" goal).
**Rationale:** Matches `jon-fun` conventions, one deploy, no laptop required for syncs.

## D4. LLM: Gemini, on demand only
**Decision:** Gemini (`gemini-3.8-flash`, the `jon-fun` key in my Gemini Project 2) for transaction categorization of unresolved merchants and for on-demand narrative insights. **No scheduled narratives.**
**Alternatives rejected:** Claude API (new account, new cost), local models (slow, needs Mac running).
**Rationale:** $0 budget; Jon uses the app sparsely so narratives are generated when a page is opened, not on a timer. Categorization is rule-first with the LLM as fallback, cached per merchant.

## D5. Auth: Supabase Auth, single allowlisted email
**Decision:** Supabase Auth magic link / Google, with a server-side allowlist of exactly one email. Every table has RLS; app reads go through the user session, pipeline writes go through the service role in server-only code.
**Alternatives rejected:** Vercel password protection (Pro only), network-only (loses phone access).

## D6. Budget: $0 infrastructure
**Decision:** Free tiers only: Vercel Hobby, Supabase Free, Plaid Trial, Gemini free tier. A daily keepalive cron prevents Supabase's 7-day idle pause.
**Known limits:** Vercel Hobby crons run at most once per day with loose timing; functions time out at 60 s by default (300 s with `maxDuration`). Supabase Free: 500 MB DB, 2 active projects per org (a third was accepted on 2026-10-04; verify billing).

## D7. Delivery: in-app only
**Decision:** No email digests, no push. Reports render as pages with history.

## D8. Hosting names
**Decision:** GitHub `sfjchen/personal-finance` (private). Vercel project `personal-finance`. Domain `finance.sfjc.dev`.

## D9. UI direction
**Decision:** Follow `docs/research/04-ui-design-research.md` "Design decisions" 1 to 15: 240 px sidebar + ⌘K, net-worth hero home, Recharts via shadcn, neutral palette with one indigo accent, Paul Tol muted category colors, Geist + tabular numerals, Stripe/Linear density, Taxable | Roth tabs, which-card matrix with reward-leak KPI, one narrative card with deep links.

## D10. Card reward models
**Decision:** Venmo CC modeled as the pre-Sep-25-2026 auto-top-category program (3% / 2% / 1%). Discover modeled past first year (no Cashback Match). Smartly modeled as flat 2%. Prime Visa 5/2/1, CFU 5/3/1.5. Re-verify quarterly.

## D11. Personal-situation parameters
**Decision:** Post-grad model ships with 2 to 3 editable salary/city scenarios (Jon is still recruiting). Income today is internship-style and intermittent. Holdings are a mix of index funds and individual stocks, so the investment module includes lot-level cost basis, wash-sale scanning across accounts, and concentration flags.

## D12. This session's milestone
**Decision:** Plan + working vertical slice: repo deployed, schema migrated, auth, Plaid sandbox link end to end into a transactions page with rule + LLM categorization, home page with real KPIs from synced data.

## D13. Reimbursement tracking (2026-12-01)
**Decision:** Repayments from people (Venmo, Zelle) are linked to the purchase they pay back in `reimbursement_links`. A confirmed link nets the repayment against the purchase in the purchase's month and category (`v_ledger.net_amount`), and the applied part of the repayment is not income. The matcher proposes links; it confirms one by itself only when the Venmo memo names the merchant, the amount is the full price or a share of it, and no other purchase scores close. Everything else waits for a click on `/reimbursements`. Money still owed comes only from what I enter (a total or per-person shares); the app suggests "split N ways" when 2+ people paid the same share but never invents a balance.
**Also changed:** the blanket rule that filed every Zelle line as a transfer is gone. Zelle and Venmo payments to people are real spending, categorized from the memo or in the review queue, and person-to-person rows no longer reach Gemini (a friend's name is not a merchant). Monthly spending is signed, so merchant refunds reduce it.
**Alternatives rejected:** recategorizing the repayment into the purchase's category by hand (Monarch, Copilot, Tiller: nets in the wrong month, no owed tracking); a Reimbursements holding category (YNAB: no per-person balance); auto-confirming on amount and date alone (a round $20 fits half of any $40 purchase); inferring what is owed from one repayment (a $10 payment on a $60 bill would invent $50 of debt).
**Open risk:** thresholds are tuned on fixtures, since no real Venmo or Zelle rows are imported yet. Re-check after the first real import, especially how Plaid labels Venmo rows.

## D14. What to take from Personal Finance in Claude (2026-12-01)
**Context:** Anthropic's beta (2026-11-05) links banks through Plaid and answers questions in chat. It has no Venmo or Zelle detail, no CSV history, no editable categories or rules and no reimbursement tracking, so this app keeps its place for those. Its good ideas are cheap to copy.
**Decision:** (1) Every aggregated number links to the transactions behind it (`/transactions?month=&category=&merchant=`). (2) A standing "Anything look off?" check on the home page: possible duplicate charges, bank fees, recurring price increases, unusually large charges, categories running ahead of pace. (3) The monthly summary is written only when I press the button, from rounded category and merchant facts, never from person-to-person rows. (4) Chat over the ledger stays the phase 6 read-only MCP server.
**Rejected:** a chat box inside the app (Claude plus the MCP server does it better), scheduled narratives (D4, D7).

## D15. Going live with real accounts (2026-12-01)
**Decision:** Sandbox rows are deleted before production Items are linked (`npm run purge:sandbox`), because sandbox access tokens fail against Plaid production and fake rows would mix into real totals. Link an institution through Plaid first, then import its CSV backfill into that Plaid account; overlap reconciliation now also runs after every sync, not only on import. Plaid Link resumes after a full-page bank OAuth redirect.
**Types:** `src/types/database.ts` is generator output again (Supabase CLI 3.1.0 format). Newer CLIs type a not-null `jsonb` column as `NonNullable<Json>`, so writes to those columns cast to that.

## D16. Daily prices for performance (2026-12-02)
**Decision:** Closes come from Yahoo Finance's keyless chart endpoint, ticker only, once a day, missing dates only. I store `close` (split-adjusted, not dividend-adjusted), since dividends already count through the transactions and `adjclose` would count them twice. A split inside the new dates refetches the full history. Plaid split rows rescale earlier share counts. The benchmark uses the same closes, so it is a price return and trails a total return by its dividend yield.
**Rejected:** Stooq CSV (now serves a JavaScript bot check to servers), `adjclose` (double counts dividends).

## D17. Chat through a local MCP server (2026-12-02)
**Decision:** Chat with the ledger runs through `mcp/server.ts`, a stdio MCP server that Claude Code (`.mcp.json`) and kandev spawn locally, so it uses my Claude subscriptions and no API key. It reads the service-role key from Keychain (`loadEnv`) and opens no port. Read tools call the pages' pure analytics with the pages' windows, so chat numbers match the pages. Unlike the read-only plan in D14, 5 write tools may change review data only (category, review and transfer flags, repayment links, person names), never delete, never touch `plaid_items` or Plaid, and log every change to `~/dev/logs/personal-finance-mcp.log`. A model's category is `llm` (matcher weight 1) and a link stays `auto` unless I decided it in the chat.
**Also changed:** `pageAll`, `loadMatchTxns` and `loadLinks` moved to `src/lib/load.ts`, and `loadLedger` dropped `server-only`, so tsx can load the same rows the pages do.
**Rejected:** a hosted HTTP endpoint for claude.ai web and mobile (needs OAuth and a public surface for the service role; possible later step in `docs/MCP.md`), a chat box in the app (D14), an Anthropic API key (pay per token).

## D18. Webhooks, sync cursor, reconnect and backups (2026-12-02)
**Decision:** Plaid webhooks push updates between the daily crons. Verification uses `node:crypto` alone (JWK import, ES256 with `ieee-p1363` signatures), so no JWT library was added. A webhook sync runs after the 200 with `after()`, without deduping against a running sync: every stage is idempotent and the lock serializes the shared ones. Warnings from `PENDING_EXPIRATION`, `PENDING_DISCONNECT` and `NEW_ACCOUNTS_AVAILABLE` survive successful syncs until the owner finishes Fix or Plaid sends `LOGIN_REPAIRED`. The transactions cursor is committed once per completed loop, per Plaid's rule, and pages are held in memory until then, since rows written from an abandoned pass may never be named as removed after a restart. Linking never removes an Item (Trial slots are not freed): the sealed token is stored right after the exchange, and a login that shares an account with a linked one at the same bank is kept as `removed` with a pointer to Fix.
**Backups:** Supabase Free has none, so a LaunchAgent writes a gzip JSON copy of every table to `~/dev/backups` daily, never uploaded. Tokens in it are sealed. The table list comes from the migrations, so new tables are included without edits.
**Rejected:** a JWT dependency (`jose`) for 1 verify call; `pg_dump` (needs the DB password on disk and a matching Postgres client); per-page cursor commits (Plaid restarts need the starting cursor).

## D19. Review workspace that learns from decisions (2026-12-02)
**Decision:** Payments to people and repayment links are cleared on 1 Review tab, grouped by person or outing, each with plain-word evidence and the rows behind it. Every click is stored the way the engine reads it (`category_source = 'user'`, link `source = 'user'`), and the engine counts those decisions per evidence kind: a kind with 10+ decisions and 90%+ yes files or confirms on its own, others keep the fixed bars (0.6 to file a category, 0.75 plus proof to confirm a link). No new tables.
**Signals kept** (measured on my data against date-shifted nulls): outings (payments within 3 days sharing a person or memo word), washes (same person, exact amount back within 7 days), memo-to-merchant fuzzy match, the owner's past choices per memo word (2+ decisions to file). Group paybacks (2+ people paying after a $40+ purchase) count only when every memo agrees with the purchase category, since without that rule real groups matched no more often than coincidence.
**Dropped:** recurring series and weekday patterns (no signal); links to payments I sent to someone else, unless a $200+ bill that 2+ people paid the same share of.
**Weak evidence never confirms:** equal shares need a memo that fits, a wash needs memos that agree, a memo pointing elsewhere blocks every proof, and a payment I sent to someone else ties to money back from another person only through a specific shared word (not a meal). A track record per evidence kind confirms only links with a memo tie or a wash of their own. On my data 5 of 24 auto-confirmed links go back to suggestions.
**Bulk accepts count once:** a 1-click accept of many rows is stored with category confidence 0.99 or a `bulk accept` link reason, and calibration skips it. Outing and usual-person guesses never file, since a person's other payments inflate their record, and a memo word files only after 1+ one-at-a-time owner choice.
**Totals:** a suggested category counts in spending until I sort the row; a row with no guess counts nowhere until sorted. The categorizer no longer rewrites rows whose category would not change.
**Family:** a per-person switch (2+ name words) writes a priority-15 `category_rules` row on the description that files their payments as transfers, and removes only that exact rule when switched off, never one written by hand.
**Open:** a read-only calendar lookup would name the outing for about 44 open payments with no suggestion; not built, since it needs a connector and sends event times out of the app.

## D20. Stocks: per-ticker pages, notes and a watchlist (2026-12-02)
**Decision:** Every ticker gets a page at `/investments/<TICKER>`: live price (Yahoo chart metadata, 5-minute cache), my position and gain across accounts, a chart against SPY with my buys and sells, risk and return stats from stored closes (`analytics/stock.ts`), my notes, and recent SEC filings from EDGAR's keyless JSON (day cache). Notes live in `stock_notes`: a ticker note has a stance (long, short, watch, hold), a note without a ticker is portfolio-wide context. A ticker with notes and no holding is on the watchlist and gets daily closes like a holding. Theses and context from past Claude chats and pitch files were distilled into `data/stock-notes.json` (gitignored) and load with `npm run import:notes`. Investments gains an All tab next to Taxable and Roth. The MCP server gets a `stock` read tool (same stats as the page) and a `save_note` write tool, which extends D17's write surface to my own notes and nothing else.
**Rejected:** Finnhub, FMP and Alpha Vantage (keys, and 25 to 250 calls a day on free tiers); Yahoo quoteSummary for fundamentals (needs a cookie and crumb pair, fragile on serverless); news feeds and ratings (noise next to my own thesis); order or trade features of any kind (read-only forever).


## D21. Audit fixes: the owner's decisions outlive the rows they sit on (2026-12-03)
**Decision:** A full audit (Codex and a Fable advisor, reconciled) changed 5 things. (1) When a pending charge posts, the owner's category, note, exclusion, repayment links and shared-expense settings move to the posted row before Plaid's removal deletes the pending one. (2) The browser roles lose DELETE on ledger tables and TRUNCATE everywhere; no page needs them. (3) CSV overlap needs a shared description word (every Plaid row carries the bank's own line as `original_description`), so 2 different $20 charges stay counted; brokerage CSV ids no longer depend on a row's position in the file (no brokerage CSV rows were stored yet, so nothing needed rekeying). (4) Transfer pairing, categorization and the merchant cache read every page (PostgREST returns 1,000 rows a request), 2 payments between people never pair, and a Gemini failure caches nothing. (5) Investment transactions resume from the newest stored row, and a link a model decided in chat is never rebuilt by the matcher.
**Rejected:** tombstoning every Plaid removal (a reversed charge really is gone; only replaced pending rows carry decisions); amount-and-date overlap matching without a description check (it hid a different charge of the same amount). A confirmed link that no longer fits a posted amount becomes a suggestion rather than blocking the sync.

## D22. Page speed: functions next to the database, local JWT checks, RLS initPlans (2026-12-04)
**Decision:** Vercel functions run in `sfo1`, next to Supabase in us-west-1 (they ran in `iad1`, so every query crossed the country). The proxy and `requireOwner()` verify the session with `getClaims()` against the project's ES256 signing keys instead of calling the Auth server with `getUser()`, so a page load makes no auth round trip; a revoked session stays usable until its JWT expires (1 hour), acceptable for 1 owner. Owner policies call `(select is_owner())`, which Postgres evaluates once per statement instead of once per row of every joined table. `pageAll` asks for the next 4 pages in parallel after a full first page, and every paged query orders by a unique tiebreak. Measured locally on 2,039 ledger rows as the owner: about 505 ms before the RLS change, about 410 ms after.
**Rejected:** caching ledger rows across requests (stale numbers right after a review decision); a materialized v_ledger (refresh timing across sync, links and reviews).

## D23. Investments load in 2 database rounds, and a keyboard model from GitHub, Gmail and Linear (2026-12-04)
**Decision:** The Investments page read closes as ~16 pages of rows and waited on Yahoo whenever the day's refresh had not run, about 3 s on the first load each day. Closes now come back as 1 row per ticker from the `price_series` RPC, holdings from `v_latest_holdings`, and the portfolio's 5 reads run in 1 parallel round. The daily sync refreshes closes (4 tickers at a time), so a page waits on Yahoo only for a ticker with no stored closes and otherwise refreshes after the response (`after()`). Keyboard: ⌘K palette, "/" search, "?" (or ⌘/) shortcut list with a switch that turns single keys off (WCAG 2.1.4), "g" then a letter to jump, j/k/c/a/x/o on lists, [ and ] for pages and months, "t" this month, "z" undo through 1 app-wide undo slot. The shortcut list comes from `src/lib/shortcuts.ts`.
**Rejected:** a hotkey library (the guard in `use-keys.ts` covers fields, dialogs, IME and the off switch in a few lines); caching prices in memory across requests (Vercel functions do not share it); rendering 1 Investments tab at a time on the server (switching tabs would cost a round trip).
