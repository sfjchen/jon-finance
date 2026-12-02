/**
 * Registers the webhook URL on every linked Plaid Item with /item/webhook/update, for Items linked before new
 * links started carrying it. Prints institution names and ok or the Plaid error code only. Dry run by default.
 * The URL is the production site's, since `.env.local` points NEXT_PUBLIC_SITE_URL at localhost.
 * Usage: npm run plaid:webhooks                 (lists the Items it would update)
 *        npm run plaid:webhooks -- --yes        (updates them; Plaid answers with a WEBHOOK_UPDATE_ACKNOWLEDGED)
 *        npm run plaid:webhooks -- --url=https://…/api/plaid/webhook
 */
import { config } from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { Configuration, PlaidApi, PlaidEnvironments } from "plaid";
import { openToken } from "../src/lib/crypto";

config({ path: ".env.local", quiet: true });

const DEFAULT_URL = "https://finance.sfjc.dev/api/plaid/webhook";

/** Lists the Items, then with --yes points each one's webhook at the URL. */
async function main() {
  const url = process.argv.find((a) => a.startsWith("--url="))?.slice(6) ?? DEFAULT_URL;
  if (!url.startsWith("https://")) throw new Error("the webhook URL must be https");
  const env = process.env.PLAID_ENV === "production" ? "production" : "sandbox";
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } });
  const plaid = new PlaidApi(new Configuration({
    basePath: PlaidEnvironments[env],
    baseOptions: {
      headers: { "PLAID-CLIENT-ID": process.env.PLAID_CLIENT_ID!, "PLAID-SECRET": process.env.PLAID_SECRET! },
    },
  }));

  const { data: items, error } = await db.from("plaid_items").select("institution_name, access_token, status")
      .neq("status", "removed").order("created_at");
  if (error) throw new Error(error.message);
  const apply = process.argv.includes("--yes");
  process.stdout.write(`${env}: ${items?.length ?? 0} items, webhook ${url}\n`);
  let failed = 0;
  for (const i of items ?? []) {
    const name = i.institution_name ?? "Unknown";
    if (!apply) {
      process.stdout.write(`  would update ${name}\n`);
      continue;
    }
    try {
      await plaid.itemWebhookUpdate({ access_token: openToken(i.access_token), webhook: url });
      process.stdout.write(`  ok ${name}\n`);
    } catch (e: unknown) {
      failed++;
      const code = (e as { response?: { data?: { error_code?: string } } }).response?.data?.error_code;
      process.stdout.write(`  error ${name}: ${code ?? "request failed"}\n`);
    }
  }
  if (!apply) process.stdout.write("dry run: nothing changed. Re-run with -- --yes to apply.\n");
  if (failed) process.exit(1);
}

main().catch((e) => {
  process.stderr.write(String(e?.message ?? e) + "\n");
  process.exit(1);
});
