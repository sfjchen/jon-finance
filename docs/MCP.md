# MCP server: chat with the ledger on the Claude subscription

`mcp/server.ts` is a local stdio MCP (Model Context Protocol) server. Claude Code and kandev start it as a child process, so every model call runs on my Claude subscription, never on an API key.

## Why local and stdio
- The server reads `SUPABASE_SERVICE_ROLE_KEY` from Keychain through `src/lib/load-env.ts` (a checkout's own `.env.local` wins if present) and talks to Supabase directly.
- It opens no port and adds no deployed endpoint, so the key never leaves this Mac and there is no public attack surface.
- stdout carries only protocol messages; errors go to stderr.

## Tools
Read (same pure functions and windows as the pages, so numbers match them):

| Tool | Returns |
|---|---|
| `accounts` | Balances, limits, masks (last 4 only), net worth totals |
| `search_transactions` | Rows by date range, text, category, account, person, amount, direction; `count` plus up to 200 rows |
| `cash_flow` | One month: income, spending, savings rate, categories with drift, 50/30/20, largest, trend |
| `recurring` | Subscriptions and bills, next date, price increases, due in 14 days |
| `net_worth` | Cash, invested, owed, 30/365-day change, emergency months, per-account, history |
| `investments` | Taxable and Roth holdings, gain, allocation, concentration, recent activity |
| `stock` | One ticker: live price, my position, returns vs SPY, risk stats, my trades, notes, SEC filings. No ticker: watchlist and portfolio notes |
| `cards` | Utilization, due dates, best card per category, reward leak |
| `look_offs` | The home page's "Anything look off?" findings |
| `reimbursements` | Owed per person and per purchase |
| `review_queue` | `payments` (uncategorized or flagged) or `links` (suggested and unlinked repayments) |
| `categories` | Valid category ids |

Write (review data only, idempotent, each takes a `reason`, returns before and after, logs to `~/dev/logs/personal-finance-mcp.log`; a category or transfer write applies only while the row still has the values the tool read, so an edit on the page in between wins):

| Tool | Changes |
|---|---|
| `set_category` | 1-50 rows, `category_source = 'llm'` (`'user'` with `owner_decided`, which a forced recategorize keeps); skips my own (`user`) rows and transfers unless `force`; batches preview by default |
| `mark_transfer` | `is_transfer` on 1 row; clearing an existing transfer needs `force` and sends the row back to review |
| `review_link` | Confirms or rejects a link; `source = 'user'` only with `owner_decided`, else `auto` plus a `decided in chat` reason, which the matcher never rebuilds; the other `reasons` stay the matcher's evidence |
| `link_repayment` | Confirmed link with an amount, capped at what is left on both rows |
| `rename_person` | Names or merges a counterparty (`person_aliases`) |
| `save_note` | Writes a stock note (thesis, journal or portfolio context; replaces same ticker and title) |

No tool deletes rows, reads or writes `plaid_items`, or calls Plaid. Descriptions and memos have digit runs of 6+ masked to the last 4.

Prompts: `review-payments` (clears the payments queue in batches, asks about what the evidence does not settle) and `monthly-checkin`. Both use a calendar or mail connector for context when the session has one.

## Claude Code
`.mcp.json` at the repo root registers the server (`npm run --silent mcp`).
1. Open Claude Code in this repo (the main checkout, which has `node_modules`).
2. Approve `personal-finance` when asked, or run `/mcp` to check it is connected.
3. Ask a question, or run `/mcp__personal-finance__review-payments` or `/mcp__personal-finance__monthly-checkin`.

## kandev
Add it once as a Workspace MCP definition: **Settings > Workspaces > _workspace_ > MCP servers > Add custom**.

| Field | Value |
|---|---|
| Runtime name | `personal-finance` |
| Display name | `Personal Finance` |
| Setup | Existing executable |
| Transport | stdio |
| Command | `/Users/jchen04mac/.nvm/versions/node/v22.18.0/bin/node` |
| Arguments (1 per row) | `/Users/jchen04mac/Desktop/personal-finance/node_modules/tsx/dist/cli.mjs`, `--tsconfig`, `/Users/jchen04mac/Desktop/personal-finance/tsconfig.json`, `/Users/jchen04mac/Desktop/personal-finance/mcp/server.ts` |
| Secret bindings | none (the server reads Keychain itself) |

Absolute paths, because kandev runs agents in their own worktrees, without `node_modules`, and the launchd service has no nvm `PATH`. Then **Use in** a repository or agent profile and **Save changes**. If node is upgraded, update the Command path (`which node`).

Same definition through the API (`execution_mode: existing_executable`):
```json
{
  "runtime_name": "personal-finance", "display_name": "Personal Finance", "source": "custom",
  "execution_mode": "existing_executable", "transport": "stdio",
  "configuration": {
    "command": "/Users/jchen04mac/.nvm/versions/node/v22.18.0/bin/node",
    "args": [
      "/Users/jchen04mac/Desktop/personal-finance/node_modules/tsx/dist/cli.mjs",
      "--tsconfig", "/Users/jchen04mac/Desktop/personal-finance/tsconfig.json",
      "/Users/jchen04mac/Desktop/personal-finance/mcp/server.ts"
    ]
  }
}
```

## claude.ai web and mobile
They cannot reach a local stdio server. A remote version would need a hosted Streamable HTTP endpoint (a Vercel route), OAuth with my email as the only allowed user (a connector without auth would expose the ledger), the anon key plus RLS instead of the service role, and the same tools. Not built.

## Tests
- `npm run test` runs `scripts/test-mcp.ts`: an in-memory Store with fixture rows, every read tool, and the write guards.
- The audit log has 1 JSON line per change: timestamp, tool, row id, before, after, reason. No descriptions or names (a rename logs only that a name was set).
