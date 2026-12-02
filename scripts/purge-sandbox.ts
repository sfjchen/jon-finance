/**
 * Removes Plaid sandbox data before real accounts are linked: every Item whose access token is a
 * sandbox token, its accounts, and everything that hangs off them (transactions, balance snapshots,
 * holdings, statements, reimbursement links). CSV accounts, categories, rules and the merchant cache stay.
 * Prints counts only. Dry run by default.
 * Usage: npm run purge:sandbox            (shows what would go)
 *        npm run purge:sandbox -- --yes   (deletes; cannot be undone)
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { openToken } from "../src/lib/crypto";

config({ path: ".env.local", quiet: true });

/** Counts, then with --yes deletes, the sandbox Items and their accounts. */
async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing Supabase env");
  const db = createClient(url, key, { auth: { persistSession: false } });

  const { data: items, error } = await db.from("plaid_items").select("id, institution_name, access_token");
  if (error) throw error;
  const sandbox = (items ?? []).filter((i) => openToken(String(i.access_token)).startsWith("access-sandbox-"));
  const real = (items ?? []).length - sandbox.length;
  const ids = sandbox.map((i) => i.id);
  const accts = ids.length ? await db.from("accounts").select("id").in("plaid_item_id", ids) : null;
  if (accts?.error) throw accts.error;
  const accountIds = (accts?.data ?? []).map((a) => a.id);
  let txns = 0;
  for (const id of accountIds) {
    const { count } = await db.from("transactions").select("id", { count: "exact", head: true }).eq("account_id", id);
    txns += count ?? 0;
  }
  const names = [...new Set(sandbox.map((i) => i.institution_name))].join(", ") || "none";
  process.stdout.write(
    `sandbox items ${sandbox.length} (${names}), accounts ${accountIds.length}, transactions ${txns}; ` +
        `real items kept ${real}\n`,
  );
  if (!process.argv.includes("--yes")) {
    process.stdout.write("dry run: nothing deleted. Re-run with -- --yes to delete.\n");
    return;
  }
  if (!ids.length) return;

  // Accounts cascade to transactions, snapshots, holdings, investment transactions and statements.
  // Import records go too, or a file once imported into a sandbox account would be skipped as a repeat.
  for (const [table, column, values] of [
    ["csv_imports", "account_id", accountIds], ["accounts", "id", accountIds], ["sync_runs", "plaid_item_id", ids], ["plaid_items", "id", ids],
  ] as const) {
    if (!values.length) continue;
    const { error: e } = await db.from(table).delete().in(column, values);
    if (e) throw new Error(`${table}: ${e.message}`);
  }
  process.stdout.write("deleted.\n");
}

main().catch((e) => {
  process.stderr.write(String(e?.message ?? e) + "\n");
  process.exit(1);
});
