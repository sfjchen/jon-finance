import { NextResponse } from "next/server";
import { isAuthorizedRequest } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { syncAllItems, withPipelineLock } from "@/lib/pipeline/sync";
import { categorizePending } from "@/lib/pipeline/categorize";
import { detectReimbursements } from "@/lib/pipeline/reimbursements";
import { isoDate } from "@/lib/format";
import { ensurePrices } from "@/lib/pipeline/prices";
import { loadPortfolio, priceTickers } from "@/app/(dashboard)/investments/load";
import type { Json } from "@/types/database";

export const runtime = "nodejs";
export const maxDuration = 300;

async function run(req: Request, trigger: "manual" | "cron") {
  if (!(await isAuthorizedRequest(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const db = createAdminClient();
  const results = await syncAllItems(db, trigger);
  // ?recategorize=1 re-runs rules/merchants/Plaid/LLM over everything except user edits (use after adding rules).
  // New categories change which purchases a repayment can match, so the matcher then rereads 2 years.
  // Both stages run under the pipeline lock, so a webhook sync cannot run them at the same time.
  const recategorized = new URL(req.url).searchParams.get("recategorize") !== "1" ? null :
    await withPipelineLock(db, async () => {
      const cat = await categorizePending(db, { force: true });
      await detectReimbursements(db, isoDate(new Date(Date.now() - 730 * 86_400_000)));
      return cat;
    });
  // Refreshes yesterday's closes so the Investments page renders from stored prices without waiting on Yahoo.
  const prices = await ensurePrices(db, priceTickers(await loadPortfolio(db), isoDate()).tickers)
    .then((m) => ({ missing: Object.keys(m).length }), (e: unknown) => ({ error: String(e) }));
  // Touch analytics_cache so Supabase sees activity even when there are no Items (keepalive).
  await db.from("analytics_cache").upsert({ key: "last_sync", payload: { at: new Date().toISOString(), results, prices } as unknown as NonNullable<Json> });
  return NextResponse.json({ ok: true, results, recategorized, prices });
}

/** Vercel Cron calls GET with Authorization: Bearer CRON_SECRET. */
export async function GET(req: Request) {
  return run(req, "cron");
}

/** The "Sync now" button calls POST with the owner session. */
export async function POST(req: Request) {
  return run(req, "manual");
}
