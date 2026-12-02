import { NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { plaidClient, PLAID_PRODUCTS, PLAID_OPTIONAL_PRODUCTS, PLAID_COUNTRY_CODES, plaidEnv } from "@/lib/plaid";
import { createAdminClient } from "@/lib/supabase/admin";
import { assertTokenKey, openToken } from "@/lib/crypto";

export const runtime = "nodejs";

/**
 * POST { item_id?: string } → { link_token }. With item_id, creates an update-mode token for re-auth, with account
 * selection on when the bank reported new accounts. A new Item in production gets the webhook URL registered.
 */
export async function POST(req: Request) {
  if (!(await isAuthorizedRequest(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as { item_id?: string };

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
  const base = {
    user: { client_user_id: "owner" },
    client_name: "personal-finance",
    country_codes: PLAID_COUNTRY_CODES,
    language: "en",
    // OAuth institutions (Chase, WF, US Bank) return here. Must be registered in the Plaid dashboard for production.
    ...(plaidEnv() === "production" ? { redirect_uri: `${siteUrl}/accounts` } : {}),
  };

  try {
    // Link never opens when the token it leads to could not be sealed.
    assertTokenKey();
    if (body.item_id) {
      const db = createAdminClient();
      const { data: item } = await db.from("plaid_items").select("access_token, error_code")
          .eq("item_id", body.item_id).single();
      if (!item) return NextResponse.json({ error: "item not found" }, { status: 404 });
      const { data } = await plaidClient().linkTokenCreate({
        ...base,
        access_token: openToken(item.access_token),
        ...(item.error_code === "NEW_ACCOUNTS_AVAILABLE" ? { update: { account_selection_enabled: true } } : {}),
      });
      return NextResponse.json({ link_token: data.link_token });
    }
    const { data } = await plaidClient().linkTokenCreate({
      ...base,
      products: PLAID_PRODUCTS,
      optional_products: PLAID_OPTIONAL_PRODUCTS,
      transactions: { days_requested: 730 },
      ...(plaidEnv() === "production" ? { webhook: `${siteUrl}/api/plaid/webhook` } : {}),
    });
    return NextResponse.json({ link_token: data.link_token });
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_message?: string } }; message?: string };
    return NextResponse.json({ error: err.response?.data?.error_message ?? err.message ?? "link token failed" }, { status: 500 });
  }
}
