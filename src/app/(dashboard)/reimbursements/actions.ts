/**
 * Owner actions for reimbursement tracking: review a suggested link, link a repayment by hand,
 * set what a shared purchase should bring back, name a person, and rescan. All run under the
 * owner's session, so RLS applies.
 */
"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";
import { detectReimbursements } from "@/lib/pipeline/reimbursements";
import { withPipelineLock } from "@/lib/pipeline/sync";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Json } from "@/types/database";

type Result = { ok: true; note?: string } | { ok: false; error: string };

/** Refreshes every page whose numbers depend on links, then reports the outcome. */
function done(error: { message: string } | null | undefined, note?: string): Result {
  if (error) return { ok: false, error: error.message };
  revalidatePath("/reimbursements");
  revalidatePath("/transactions");
  revalidatePath("/");
  return { ok: true, note };
}

/**
 * Confirms or rejects a link. A rejected link stays in the table so the matcher never proposes the
 * same pair again, which also makes it the way to unlink a confirmed one.
 */
export async function reviewLink(input: { id: string; status: "confirmed" | "rejected" }): Promise<Result> {
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("reimbursement_links")
    .update({ status: input.status, source: "user" }).eq("id", input.id);
  return done(error);
}

/**
 * Applies `amount` of a repayment to an expense as a confirmed link. Calling it again for other
 * expenses spreads one deposit over several purchases; the database rejects totals above either side.
 */
export async function linkRepayment(
  input: { repaymentId: string; expenseId: string; amount: number },
): Promise<Result> {
  if (!(input.amount > 0)) return { ok: false, error: "Amount must be above 0" };
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("reimbursement_links").upsert(
    {
      expense_id: input.expenseId, repayment_id: input.repaymentId, amount: Math.round(input.amount * 100) / 100,
      status: "confirmed", source: "user", score: null, reasons: ["linked by hand"],
    },
    { onConflict: "expense_id,repayment_id" },
  );
  return done(error);
}

/**
 * Saves the owner's settings for a shared purchase. `shares` is typed as "Alex 25, Sam Lee 25.50";
 * when present the shares add up to the expected total, otherwise `expectedBack` is used (null clears it).
 */
export async function saveShared(
  input: { transactionId: string; expectedBack: number | null; shares: string; writtenOff: boolean },
): Promise<Result> {
  const shares: Array<{ person: string; amount: number }> = [];
  for (const part of input.shares.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(.+?)\s+\$?(\d+(?:\.\d{1,2})?)$/.exec(part);
    if (!m) return { ok: false, error: `Could not read "${part}". Use "Name amount, Name amount".` };
    shares.push({ person: m[1]!.trim(), amount: Number(m[2]) });
  }
  if (input.expectedBack !== null && !(input.expectedBack >= 0)) {
    return { ok: false, error: "Expected amount must be 0 or more" };
  }
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("shared_expenses").upsert({
    transaction_id: input.transactionId, expected_back: input.expectedBack, shares: shares as unknown as NonNullable<Json>,
    written_off: input.writtenOff,
  });
  return done(error);
}

/** Names the person behind a counterparty key. Giving 2 keys the same name merges them; a blank name resets. */
export async function renamePerson(input: { personKey: string; name: string }): Promise<Result> {
  const { supabase } = await requireOwner();
  const name = input.name.trim();
  const { error } = name ?
      await supabase.from("person_aliases").upsert({ person_key: input.personKey, display_name: name }) :
      await supabase.from("person_aliases").delete().eq("person_key", input.personKey);
  return done(error);
}

/** Re-runs the matcher over the last 120 days. */
export async function rescan(): Promise<Result> {
  const { supabase } = await requireOwner();
  // Takes turns with syncs, which run the same matcher; the lock row needs the service role.
  const res = await withPipelineLock(createAdminClient(),
    () => detectReimbursements(supabase, isoDate(new Date(Date.now() - 120 * 86_400_000))));
  if (!res) return { ok: false, error: "A sync is running. Try again in a minute." };
  return done(res.error ? { message: res.error } : null, `${res.suggested} to review, ${res.confirmed} linked`);
}
