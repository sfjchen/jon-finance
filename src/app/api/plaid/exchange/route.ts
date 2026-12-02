/**
 * Exchanges a Plaid Link public token for an Item and stores it with its access token sealed. The first sync runs
 * after the response, so the next bank can be linked meanwhile; its `sync_runs` row is written first, so the
 * Accounts page shows it syncing as soon as it reloads. Removing an Item frees no slot on the Trial plan, so no
 * Item is ever removed here: a second login at a linked bank is kept, and only an Item whose every account mask
 * already belongs to an active Item of the same bank is stored as `removed` (token kept, never synced).
 */
import { after, NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { plaidClient, PLAID_COUNTRY_CODES } from "@/lib/plaid";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncItem } from "@/lib/pipeline/sync";
import { assertTokenKey, sealToken } from "@/lib/crypto";

export const runtime = "nodejs";
export const maxDuration = 300;

/** POST { public_token } → { ok, institution }, or 409 when the login duplicates a linked one. */
export async function POST(req: Request) {
  if (!(await isAuthorizedRequest(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  try {
    // Checked before the exchange: once it runs, the Item exists at Plaid and its slot is used.
    assertTokenKey();
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "token key missing" }, { status: 500 });
  }
  const { public_token } = (await req.json().catch(() => ({}))) as { public_token?: string };
  if (!public_token) return NextResponse.json({ error: "public_token required" }, { status: 400 });

  const plaid = plaidClient();
  const db = createAdminClient();
  try {
    const { data: ex } = await plaid.itemPublicTokenExchange({ public_token });
    const { data: acct } = await plaid.accountsGet({ access_token: ex.access_token });
    const instId = acct.item.institution_id ?? null;

    let duplicate = false;
    if (instId) {
      const { data: live } = await db.from("plaid_items").select("id")
          .eq("institution_id", instId).eq("status", "active").neq("item_id", ex.item_id);
      if (live?.length) {
        const { data: known } = await db.from("accounts").select("mask").in("plaid_item_id", live.map((i) => i.id));
        const masks = new Set((known ?? []).flatMap((a) => (a.mask ? [a.mask] : [])));
        duplicate = acct.accounts.length > 0 && acct.accounts.every((a) => !!a.mask && masks.has(a.mask));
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
          products: (acct.item.products ?? []) as string[],
          consent_expires_at: acct.item.consent_expiration_time ?? null,
          status: duplicate ? "removed" : "active",
          error_message: duplicate ? "Same accounts as a linked login, so it is not synced." : null,
        },
        { onConflict: "item_id" },
      )
      .select("*")
      .single();
    if (error || !item) throw error ?? new Error("item insert failed");
    if (duplicate) {
      return NextResponse.json({ error: `${institutionName ?? "This bank"} is already linked with these accounts` },
        { status: 409 });
    }

    const { data: run } = await db.from("sync_runs").insert({ plaid_item_id: item.id, trigger: "link" })
        .select("id").single();
    after(() => syncItem(db, item, "link", run?.id));
    return NextResponse.json({ ok: true, institution: institutionName });
  } catch (e: unknown) {
    const err = e as { response?: { data?: { error_message?: string } }; message?: string };
    return NextResponse.json({ error: err.response?.data?.error_message ?? err.message ?? "exchange failed" }, { status: 500 });
  }
}
