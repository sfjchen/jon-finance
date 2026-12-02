/**
 * Recomputes the merchant key of stored rows after a change to `normalizeMerchant` or the rules, for the keys
 * named on the command line (default: STANFORD, the alias that lumped every Stanford office, deposit and payout
 * into 1 merchant), and with `--like PREFIX` for keys that start with PREFIX. A row gets its new key, and goes
 * back to categorization (`category_source = 'none'`) unless the owner set its category or it is a transfer; the
 * next sync files it with the current rules. Dry run by default.
 * Usage: npx tsx scripts/renormalize.ts [KEY ...] [--like PREFIX] [--yes]
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { normalizeMerchant } from "../src/lib/pipeline/normalize";
import type { Database } from "../src/types/database";

config({ path: ".env.local" });
const db = createClient<Database>(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } });

/**
 * Loads the rows under each old key, prints how many move to a new key and how many return to categorization,
 * and writes the changes when `--yes` is given.
 */
async function main() {
  const args = process.argv.slice(2);
  const yes = args.includes("--yes");
  const like = args.includes("--like") ? args[args.indexOf("--like") + 1] : null;
  const keys = args.filter((a, i) => !a.startsWith("--") && args[i - 1] !== "--like");
  const q = db.from("transactions")
    .select("id, raw_description, merchant_raw, merchant_norm, category_source, is_transfer");
  const { data, error } = like ? await q.like("merchant_norm", `${like}%`) :
    await q.in("merchant_norm", keys.length ? keys : ["STANFORD"]);
  if (error) throw error;
  const moves = (data ?? []).map((t) => ({ t, norm: normalizeMerchant(t.raw_description, t.merchant_raw) }));
  const refile = moves.filter((m) => m.t.category_source !== "user" && !m.t.is_transfer);
  console.log(`${moves.length} rows, ${moves.filter((m) => m.norm !== m.t.merchant_norm).length} get a new key, ` +
    `${refile.length} go back to categorization, ${new Set(moves.map((m) => m.norm)).size} distinct new keys`);
  if (!yes) return console.log("dry run; pass --yes to write");
  for (const { t, norm } of moves) {
    const back = t.category_source !== "user" && !t.is_transfer;
    const { error: e } = await db.from("transactions")
      .update({ merchant_norm: norm, merchant_id: null, ...(back ? { category_source: "none" as const } : {}) })
      .eq("id", t.id).eq("merchant_norm", t.merchant_norm);
    if (e) throw e;
  }
  console.log("written; run a sync to categorize them");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
