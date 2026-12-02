/**
 * Local stdio MCP server for personal-finance, started with `npm run mcp` by Claude Code (`.mcp.json`) or kandev.
 * Every model call then runs on the owner's Claude subscription, not an API key.
 *
 * It is local only on purpose: it speaks MCP over stdin/stdout to the process that spawned it, opens no port and
 * adds no deployed endpoint, so the service-role key it reads from `.env.local` never leaves this Mac and there is
 * no public attack surface. stdout carries protocol messages only; errors go to stderr.
 *
 * The env file is the checkout's own `.env.local`, else the main checkout's (found through git), so the server
 * also starts from a git worktree that has no env file of its own.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config } from "dotenv";
import type { Database } from "@/types/database";
import { isoDate } from "@/lib/format";
import { recentFilings } from "@/lib/pipeline/edgar";
import { liveQuote } from "@/lib/pipeline/prices";
import { buildServer } from "./app";
import { supabaseStore } from "./store";

/**
 * Loads `.env.local` (this checkout's, else the main checkout's), connects to Supabase with the service role and
 * serves the tools over stdio.
 */
async function main(): Promise<void> {
  const root = join(import.meta.dirname, "..");
  let env = join(root, ".env.local");
  if (!existsSync(env)) {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    env = join(dirname(common), ".env.local");
  }
  config({ path: env, quiet: true });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env.local");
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
