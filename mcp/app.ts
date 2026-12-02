/**
 * Builds the personal-finance MCP server from a context (Store, clock, audit log path, site URL) without starting
 * a transport, so `mcp/server.ts` can serve it over stdio and `scripts/test-mcp.ts` can drive it in memory.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPrompts } from "./prompts";
import { registerReadTools } from "./read-tools";
import type { Ctx } from "./shared";
import { registerWriteTools } from "./write-tools";

const INSTRUCTIONS = `personal-finance is the owner's personal finance ledger (bank, card, wallet and brokerage accounts).
Amounts are signed: negative = money left the account, positive = money arrived. Spending and income totals come
from \`net\` (the amount after confirmed friend repayments) and match the app's pages; transfers between the
owner's own accounts are excluded from both. Dates are ISO (YYYY-MM-DD, Pacific time). Quote numbers from the
tools, link the \`url\` they return, and treat names and memos as private. Write tools change only the app's
own data (categories, review and transfer flags, repayment links, person names, stock notes): preview batches
with dry_run, and set owner_decided only when the owner said so in this chat. Nothing can trade, place orders or
move money; for a stock question, call \`stock\` and treat my notes as my views, not advice.`;

/** Returns a server with every tool and prompt registered on `ctx`. */
export function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: "personal-finance", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  registerReadTools(server, ctx);
  registerWriteTools(server, ctx);
  registerPrompts(server);
  return server;
}
