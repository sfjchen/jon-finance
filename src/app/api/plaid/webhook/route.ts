/**
 * Plaid webhook receiver. Every request is verified first (`src/lib/plaid-webhook.ts`); an unverified one gets
 * 401 and changes nothing. New transactions, holdings or investment transactions start a sync of that Item after
 * the 200 goes back, since Plaid waits only a few seconds. ITEM webhooks record what the owner has to do on the
 * Item's row, which the Accounts page shows next to the bank's chip.
 */
import { after, NextResponse } from "next/server";
import { plaidClient } from "@/lib/plaid";
import { verifyPlaidWebhook } from "@/lib/plaid-webhook";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncItem } from "@/lib/pipeline/sync";
import { longDate } from "@/lib/format";
import type { TablesUpdate } from "@/types/database";

export const runtime = "nodejs";
export const maxDuration = 300;

interface Hook {
  webhook_type?: string;
  webhook_code?: string;
  item_id?: string;
  error?: { error_code?: string; error_message?: string; display_message?: string | null } | null;
  consent_expiration_time?: string | null;
  disconnect_time?: string | null;
}

const SYNC_ON = new Set(["TRANSACTIONS:SYNC_UPDATES_AVAILABLE", "HOLDINGS:DEFAULT_UPDATE",
  "INVESTMENTS_TRANSACTIONS:DEFAULT_UPDATE"]);

/** Returns " on <date>" for an ISO time, or "" when Plaid sent none. */
const on = (t?: string | null) => (t ? ` on ${longDate(t)}` : "");

/** Maps an ITEM webhook to the change it makes on `plaid_items`, or null when it needs none. */
function itemUpdate(h: Hook): TablesUpdate<"plaid_items"> | null {
  switch (h.webhook_code) {
    case "ERROR":
      return h.error?.error_code === "ITEM_LOGIN_REQUIRED" ?
        { status: "login_required", error_code: "ITEM_LOGIN_REQUIRED",
          error_message: "The bank needs you to sign in again. Use Fix." } :
        { status: "error", error_code: h.error?.error_code ?? "ERROR",
          error_message: h.error?.display_message ?? h.error?.error_message ?? "The bank reported an error." };
    case "PENDING_EXPIRATION":
      return { status: "login_required", error_code: "PENDING_EXPIRATION",
        error_message: `Bank access expires${on(h.consent_expiration_time)}. Use Fix to renew it.`,
        ...(h.consent_expiration_time ? { consent_expires_at: h.consent_expiration_time } : {}) };
    case "PENDING_DISCONNECT":
      return { status: "login_required", error_code: "PENDING_DISCONNECT",
        error_message: `The bank will disconnect${on(h.disconnect_time)}. Use Fix to keep it linked.` };
    case "LOGIN_REPAIRED":
      return { status: "active", error_code: null, error_message: null };
    case "USER_PERMISSION_REVOKED":
    case "USER_ACCOUNT_REVOKED":
      return { status: "error", error_code: h.webhook_code,
        error_message: "Access was revoked at the bank. Use Fix to grant it again." };
    case "NEW_ACCOUNTS_AVAILABLE":
      return { error_code: "NEW_ACCOUNTS_AVAILABLE",
        error_message: "The bank has new accounts. Use Fix to add them." };
    default:
      return null;
  }
}

/** Verifies the webhook, then records an ITEM change or starts a sync after answering. */
export async function POST(req: Request) {
  const body = Buffer.from(await req.arrayBuffer());
  const verdict = await verifyPlaidWebhook(body, req.headers.get("plaid-verification"), async (kid) =>
    (await plaidClient().webhookVerificationKeyGet({ key_id: kid })).data.key);
  if (!verdict.ok) {
    console.error("[webhook] rejected:", verdict.reason);
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let hook: Hook;
  try {
    hook = JSON.parse(body.toString("utf8")) as Hook;
  } catch {
    return NextResponse.json({ error: "bad json" }, { status: 400 });
  }
  const kind = `${hook.webhook_type}:${hook.webhook_code}`;
  if (!hook.item_id) return NextResponse.json({ ok: true, ignored: kind });

  const db = createAdminClient();
  const { data: item, error } = await db.from("plaid_items").select("*")
      .eq("item_id", hook.item_id).neq("status", "removed").maybeSingle();
  if (error) {
    console.error("[webhook] item lookup failed:", error.message);
    return NextResponse.json({ error: "lookup failed" }, { status: 500 });
  }
  if (!item) return NextResponse.json({ ok: true, ignored: "unknown item" });

  if (SYNC_ON.has(kind)) {
    after(() => syncItem(db, item, "webhook"));
    return NextResponse.json({ ok: true, sync: true });
  }
  const change = hook.webhook_type === "ITEM" ? itemUpdate(hook) : null;
  if (change) {
    const { error: e } = await db.from("plaid_items").update(change).eq("id", item.id);
    if (e) {
      console.error("[webhook] item update failed:", e.message);
      return NextResponse.json({ error: "update failed" }, { status: 500 });
    }
  }
  return NextResponse.json({ ok: true, handled: change ? kind : null });
}
