/**
 * Seals every Plaid access token that is still stored as plain text (tokens saved before encryption was
 * added). Safe to rerun: sealed tokens are skipped, and each new value is opened again before it is
 * written, so a wrong key can never replace a working token. Prints counts only.
 * Usage: npm run seal:tokens
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { openToken, sealToken } from "../src/lib/crypto";

config({ path: ".env.local" });
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

/** Seals the plain tokens one by one and reports how many were sealed and how many already were. */
async function main() {
  const { data: items, error } = await db.from("plaid_items").select("id, access_token");
  if (error) throw new Error(error.message);
  let sealed = 0;
  for (const i of items ?? []) {
    const next = sealToken(i.access_token);
    if (next === i.access_token) continue;
    if (openToken(next) !== i.access_token) throw new Error("round trip failed, nothing more written");
    const { error: e } = await db.from("plaid_items").update({ access_token: next }).eq("id", i.id);
    if (e) throw new Error(e.message);
    sealed++;
  }
  process.stdout.write(`sealed ${sealed}, already sealed ${(items?.length ?? 0) - sealed}\n`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
