/**
 * Local stdio MCP server for personal-finance, started with `npm run mcp` by Claude Code (`.mcp.json`) or kandev.
 * Every model call then runs on the owner's Claude subscription, not an API key.
 *
 * It is local only on purpose: it speaks MCP over stdin/stdout to the process that spawned it, opens no port and
 * adds no deployed endpoint, so the service-role key it reads from Keychain (`loadEnv`) never leaves this Mac and
 * there is no public attack surface. stdout carries protocol messages only; errors go to stderr.
 *
 * Keys come from the checkout's own `.env.local` if it has one, else from Keychain, so the server also starts from a
 * git worktree.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadEnv } from "@/lib/load-env";
import type { Database } from "@/types/database";
import { isoDate } from "@/lib/format";
import { recentFilings } from "@/lib/pipeline/edgar";
import { liveQuote } from "@/lib/pipeline/prices";
import { buildServer } from "./app";
import { supabaseStore } from "./store";

/**
 * Loads the keys (`loadEnv`), connects to Supabase with the service role and serves the tools over stdio.
 */
async function main(): Promise<void> {
  loadEnv(join(import.meta.dirname, ".."));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set " +
        "(kc set NAME -p personal-finance)");
  }
  const db = createClient<Database>(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const server = buildServer({
    store: supabaseStore(db), today: () => isoDate(),
    auditPath: join(homedir(), "dev", "logs", "personal-finance-mcp.log"),
    siteUrl: (process.env.NEXT_PUBLIC_SITE_URL ?? "https://finance.sfjc.dev").replace(/\/$/, ""),
    market: { quote: liveQuote, filings: recentFilings },
  });
  await server.connect(new StdioServerTransport());
}

main().catch((e: unknown) => {
  console.error("[personal-finance mcp]", e instanceof Error ? e.message : e);
  process.exit(1);
});
