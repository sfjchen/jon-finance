/**
 * MCP prompts the owner invokes by name (in Claude Code: /mcp__personal-finance__review-payments). Each one is a
 * plain instruction that drives the server's tools, and uses the owner's other connectors (a calendar, mail)
 * for context when the session has them, without depending on them.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const CONTEXT = "If this session also has a calendar, mail or messages connector, you may look up what happened " +
  "on a payment's date (an event, a trip, a dinner) to support a call. Do not require them, do not send or change " +
  "anything there, and do not copy what you read there into this app.";

/** Registers the review-payments and monthly-checkin prompts on `server`. */
export function registerPrompts(server: McpServer): void {
  server.registerPrompt("review-payments", {
    title: "Review payments",
    description: "Walk the uncategorized and flagged payments (person-to-person first) in batches and file what " +
      "the evidence clearly supports.",
    argsSchema: { batch: z.string().regex(/^\d{1,2}$/).optional().describe("Rows per batch, default 15") },
  }, ({ batch }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: `Help me clear my personal-finance payments review queue, ${batch ?? "15"} rows at a time.

1. Call review_queue with queue "payments", only_p2p true, and that limit. When it is empty, repeat without only_p2p.
2. For each row gather evidence before deciding:
   - the memo text and emoji, and the matcher's \`guess\` with its reason;
   - the person's history: search_transactions with person set, to see how I filed earlier payments to them;
   - nearby rows: search_transactions from 3 days before to 3 days after the date, to spot the purchase a payment
     splits (a restaurant, a ride, a ticket), or a group pattern (several people paying the same amount that day);
   - recurring shape: the same amount to the same person every month usually means rent or utilities.
   ${CONTEXT}
3. File a row only when the evidence clearly supports one category: call set_category with every clear row of the
   batch, a confidence that reflects the evidence (0.9 memo says it outright, 0.75 strong pattern), and a short
   reason without names. It previews first (dry_run); show me the preview as a table (date, amount, person, memo,
   category, why) and apply it with dry_run false once I agree.
4. If a payment is really a move between my own accounts, propose mark_transfer instead.
5. List every row you did not file with 1 specific question each ("Was the $42 to Sam on Mar 3 dinner or a
   concert ticket?"). Record my answers with set_category, and state in the reason that I decided.
6. Never overwrite a category I set (category_source "user"). Never guess to empty the queue: leaving a row is fine.
Then move to the next batch until the queue is clear or I stop.`,
      },
    }],
  }));

  server.registerPrompt("monthly-checkin", {
    title: "Monthly check-in",
    description: "Cash flow, category drift, anything that looks off, upcoming bills and what friends still owe, " +
      "for 1 month.",
    argsSchema: { month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("YYYY-MM, default latest") },
  }, ({ month }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: `Give me my monthly money check-in for ${month ?? "the latest month with data"} from personal-finance.

1. cash_flow${month ? ` with month "${month}"` : ""} and months 6: income, spending, net and savings rate against
   the last 6 months; the categories flagged as drift, with the 2-3 transactions behind each (search_transactions
   with that month and category); the 50/30/20 split against its targets.
2. look_offs: every finding, 1 line each, with its link.
3. recurring: what is due in the next 14 days, price increases, and the monthly subscription total.
4. reimbursements: who still owes me what, oldest first, and review_queue with queue "links" for links waiting on
   me.
5. cards: any card with high utilization or a payment due soon.
6. net_worth with history "monthly": the change over 30 and 365 days and emergency-fund months.
${CONTEXT}
Answer first with the 3 things I should act on, then short sections with numbers (amounts in dollars, links to the
pages). Use only numbers the tools return. Do not change any data in this check-in.`,
      },
    }],
  }));
}
