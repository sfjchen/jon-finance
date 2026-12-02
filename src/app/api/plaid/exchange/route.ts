import { after, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { plaidClient, PLAID_COUNTRY_CODES } from "@/lib/plaid";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncItem } from "@/lib/pipeline/sync";
import { sealToken } from "@/lib/crypto";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST { public_token } → exchanges and stores the Item, then answers at once while the first sync runs
 * after the response, so the next bank can be linked meanwhile. A second Item for a bank that is
 * already linked is removed again, since it would double every row and use up 1 of the 10 Items.
 */
export async function POST(req: Request) {
  if (!(await isAuthorizedRequest(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { public_token } = (await req.json().catch(() => ({}))) as { public_token?: string };
  if (!public_token) return NextResponse.json({ error: "public_token required" }, { status: 400 });

  const plaid = plaidClient();
  const db = createAdminClient();
  try {
    const { data: ex } = await plaid.itemPublicTokenExchange({ public_token });
    const { data: itemRes } = await plaid.itemGet({ access_token: ex.access_token });

    const instId = itemRes.item.institution_id ?? null;
    if (instId) {
      const { data: dup } = await db.from("plaid_items").select("institution_name")
          .eq("institution_id", instId).neq("item_id", ex.item_id).neq("status", "removed").limit(1);
      if (dup?.length) {
        await plaid.itemRemove({ access_token: ex.access_token });
        const name = dup[0]!.institution_name ?? "This bank";
        return NextResponse.json({ error: `${name} is already linked` }, { status: 409 });
      }
    }

    let institutionName: string | null = null;
    let logo: string | null = null;
    let color: string | null = null;
    if (instId) {
      try {
        const { data: inst } = await plaid.institutionsGetById({
          institution_id: instId,
          country_codes: PLAID_COUNTRY_CODES,
          options: { include_optional_metadata: true },
        });
        institutionName = inst.institution.name;
        logo = inst.institution.logo ?? null;
        color = inst.institution.primary_color ?? null;
      } catch {
        institutionName = instId;
      }
    }

    const { data: item, error } = await db
      .from("plaid_items")
      .upsert(
        {
          item_id: ex.item_id,
          access_token: sealToken(ex.access_token),
          institution_id: instId,
          institution_name: institutionName,
          institution_logo: logo,
          institution_color: color,
          products: (itemRes.item.products ?? []) as string[],
          consent_expires_at: itemRes.item.consent_expiration_time ?? null,
          status: "active",
        },
        { onConflict: "item_id" },
      )
      .select("*")
      .single();
    if (error || !item) throw error ?? new Error("item insert failed");

    after(() => syncItem(db, item, "link"));
    return NextResponse.json({ ok: true, institution: institutionName });
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_message?: string } }; message?: string };
    return NextResponse.json({ error: err.response?.data?.error_message ?? err.message ?? "exchange failed" }, { status: 500 });
  }
}
