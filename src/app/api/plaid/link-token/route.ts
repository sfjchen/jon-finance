import { NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { plaidClient, plaidEnv } from "@/lib/plaid";
import { createLinkToken } from "@/lib/link-token";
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

  try {
    // Link never opens when the token it leads to could not be sealed.
    assertTokenKey();
    if (body.item_id) {
      const db = createAdminClient();
      const { data: item } = await db.from("plaid_items").select("access_token, error_code")
          .eq("item_id", body.item_id).single();
      if (!item) return NextResponse.json({ error: "item not found" }, { status: 404 });
      const link_token = await createLinkToken(plaidClient(), plaidEnv(), siteUrl,
        { accessToken: openToken(item.access_token), errorCode: item.error_code });
      return NextResponse.json({ link_token });
    }
    return NextResponse.json({ link_token: await createLinkToken(plaidClient(), plaidEnv(), siteUrl) });
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_message?: string } }; message?: string };
    return NextResponse.json({ error: err.response?.data?.error_message ?? err.message ?? "link token failed" },
      { status: 500 });
  }
}
