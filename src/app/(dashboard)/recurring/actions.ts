/**
 * Owner actions for the Recurring page: mark a subscription cancelled (today) or take the mark back. Runs under
 * the owner's session, so RLS applies.
 */
"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";

type Result = { ok: true; note: string } | { ok: false; error: string };

/**
 * Records that the owner cancelled the series of merchant key `merchant` today, or with `cancelled` false
 * removes that record, then refreshes the page.
 */
export async function setCancelled(input: { merchant: string; cancelled: boolean }): Promise<Result> {
  const { supabase } = await requireOwner();
  const { error } = input.cancelled ?
    await supabase.from("recurring_cancels").upsert({ merchant_norm: input.merchant, cancelled_on: isoDate(), approx: false }) :
    await supabase.from("recurring_cancels").delete().eq("merchant_norm", input.merchant);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/recurring");
  return { ok: true, note: input.cancelled ? "Marked cancelled" : "Back to active" };
}
