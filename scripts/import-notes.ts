/**
 * Imports stock notes (theses, pitches, portfolio context distilled from past Claude chats and pitch files) from a
 * local JSON file into `stock_notes`, upserting on (ticker, title) so a rerun updates in place. The file lives in
 * the gitignored `data/` folder, so the notes never reach git.
 * Usage: npm run import:notes -- [data/stock-notes.json]   (reads keys from Keychain or .env.local; --dry-run prints counts only)
 */
import { readFileSync } from "node:fs";
import { loadEnv } from "../src/lib/load-env";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";

loadEnv();

const Row = z.object({
  ticker: z.string().regex(/^[A-Z][A-Z0-9.-]{0,9}$/).nullable(),
  stance: z.enum(["long", "short", "watch", "hold"]).nullable(),
  title: z.string().min(1).max(120),
  body: z.string().max(8000),
  source: z.string().nullable(),
  as_of: z.iso.date(),
}).refine((r) => (r.ticker === null) === (r.stance === null), "ticker and stance go together");

/** Validates every row, then upserts them in one request. */
async function main() {
  const args = process.argv.slice(2);
  const path = args.find((a) => !a.startsWith("--")) ?? "data/stock-notes.json";
  const rows = z.array(Row).parse(JSON.parse(readFileSync(path, "utf8")));
  const tickers = new Set(rows.flatMap((r) => (r.ticker ? [r.ticker] : [])));
  const wide = rows.filter((r) => !r.ticker).length;
  process.stdout.write(`${rows.length} notes, ${tickers.size} tickers, ${wide} portfolio-wide\n`);
  if (args.includes("--dry-run")) return;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing Supabase env");
  const db = createClient(url, key, { auth: { persistSession: false } });
  const { error } = await db.from("stock_notes").upsert(rows, { onConflict: "ticker,title" });
  if (error) throw new Error(error.message);
  process.stdout.write("Imported\n");
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
