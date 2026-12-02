/**
 * Owner actions for reimbursement tracking: sort payments to people, decide suggested links (one or many,
 * with undo), link a repayment by hand, mark a person as family or own money, set what a shared purchase
 * should bring back, name a person, and rescan. All run under the owner's session, so RLS applies. Each
 * decision is stored the way the engine learns from it (`category_source = 'user'`; link `status` with
 * `source = 'user'`, keeping `score` and `reasons`), and the engine reruns right after, so the queue on screen
 * reflects what it just learned.
 */
"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";
import { categorizePending } from "@/lib/pipeline/categorize";
import { detectReimbursements } from "@/lib/pipeline/reimbursements";
import { withPipelineLock } from "@/lib/pipeline/sync";
import { createAdminClient } from "@/lib/supabase/admin";
import { BULK_CONFIDENCE } from "@/lib/reimbursements/match";
import { p2pOf } from "@/lib/reimbursements/p2p";
import { familyPattern } from "@/lib/reimbursements/review";
import type { Json } from "@/types/database";

type Result = { ok: true; note?: string } | { ok: false; error: string };
type Session = Awaited<ReturnType<typeof requireOwner>>["supabase"];

/** How far back a decision makes the matcher look again. */
const RESCAN_DAYS = 120;
/** The category a "not spending" decision files a payment under; spending totals skip transfer categories. */
const NOT_SPENDING = "TRANSFER_OUT_OTHER_TRANSFER_OUT";
/** The category and priority of the rule that marks a person as family or the owner's own money. */
const FAMILY = { category: "TRANSFER_OUT_ACCOUNT_TRANSFER", priority: 15 };
/** The priority of the rule "always file this person's payments as" writes, right after the family rule. */
const PERSON_RULE_PRIORITY = 16;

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
    () => detectReimbursements(supabase, isoDate(new Date(Date.now() - RESCAN_DAYS * 86_400_000))));
  if (!res) return { ok: false, error: "A sync is running. Try again in a minute." };
  return done(res.error ? { message: res.error } : null, `${res.suggested} to review, ${res.confirmed} linked`);
}

/**
 * Reruns the categorizer over pending payments to people only (no merchant cache, no LLM), so a lesson the
 * owner just taught files the payments the engine is now sure of. A failure is reported, never thrown, since
 * the owner's decision itself is already saved.
 */
async function relearn(supabase: Session): Promise<string | undefined> {
  try {
    // Takes turns with syncs, which write the same rows; the lock row needs the service role.
    const ran = await withPipelineLock(createAdminClient(), () => categorizePending(supabase, { p2pOnly: true }));
    if (!ran) return "Saved; a sync is running and will apply what the engine learned";
  } catch (e) {
    console.error("[review] relearn failed", e instanceof Error ? e.message : e);
    return "Saved; the follow-up pass failed and will run on the next sync";
  }
}

/** A payment row's category state, which is what `sortPayments` changes and `restorePayments` puts back. */
export interface PaymentState {
  id: string;
  category_id: string | null;
  category_source: "none" | "rule" | "merchant" | "plaid" | "llm" | "user" | "transfer";
  category_confidence: number | null;
  needs_review: boolean;
}

/**
 * Files payments to people under the owner's categories (null category is not allowed; "not spending" is the
 * transfer category). Rows are grouped by category so a bulk accept is a handful of updates. A `bulk` accept is
 * stored with `BULK_CONFIDENCE`, so the engine learns from it but does not count 1 click as many decisions.
 */
export async function sortPayments(
  input: { items: Array<{ id: string; category: string }>; bulk?: boolean },
): Promise<Result> {
  if (!input.items.length) return { ok: true };
  const { supabase } = await requireOwner();
  const byCat = new Map<string, string[]>();
  for (const it of input.items) byCat.set(it.category, [...(byCat.get(it.category) ?? []), it.id]);
  for (const [category, ids] of byCat) {
    const { error } = await supabase.from("transactions")
      .update({
        category_id: category, category_source: "user", category_confidence: input.bulk ? BULK_CONFIDENCE : 1,
        needs_review: false,
      })
      .in("id", ids);
    if (error) return done(error);
  }
  return done(null, await relearn(supabase));
}

/** Files payments as "not spending" (money to family, to own accounts, or passed through). */
export async function notSpending(input: { ids: string[]; bulk?: boolean }): Promise<Result> {
  return sortPayments({ items: input.ids.map((id) => ({ id, category: NOT_SPENDING })), bulk: input.bulk });
}

/** Puts payments back the way they were before a decision, for the undo button. */
export async function restorePayments(input: { items: PaymentState[] }): Promise<Result> {
  const { supabase } = await requireOwner();
  for (const { id, ...rest } of input.items) {
    const { error } = await supabase.from("transactions").update(rest).eq("id", id);
    if (error) return done(error);
  }
  return done(null, await relearn(supabase));
}

/** One link decision, keyed by its 2 rows, which stay stable when the matcher rewrites its own suggestions. */
export interface LinkDecision {
  expenseId: string;
  repaymentId: string;
  amount: number;
  status: "suggested" | "confirmed" | "rejected";
  source: "auto" | "user";
  score: number | null;
  reasons: string[];
}

/**
 * Saves link decisions (confirm, reject, or the prior state on undo) by their 2 rows, keeping the score and
 * reasons the engine learns from, then reruns the matcher over the last 120 days.
 */
export async function decideLinks(input: { items: LinkDecision[] }): Promise<Result> {
  if (!input.items.length) return { ok: true };
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("reimbursement_links").upsert(
    input.items.map((d) => ({
      expense_id: d.expenseId, repayment_id: d.repaymentId, amount: Math.round(d.amount * 100) / 100,
      status: d.status, source: d.source, score: d.score, reasons: d.reasons,
    })),
    { onConflict: "expense_id,repayment_id" },
  );
  if (error) return done(error);
  const res = await withPipelineLock(createAdminClient(),
    () => detectReimbursements(supabase, isoDate(new Date(Date.now() - RESCAN_DAYS * 86_400_000))));
  return done(null, !res ? "Saved; a sync is running and will rescan" :
    res.error ? "Saved; the rescan failed and will run on the next sync" : undefined);
}

/**
 * Marks a person as family or the owner's own money (`on`), or counts them again. On: adds a priority-15
 * transfer rule for their name and marks their payments as transfers, so they leave spending and repayments.
 * Off: removes the rule and puts their payments back in the review queue. Either way the categorizer and the
 * matcher rerun. Rows the owner categorized by hand are left alone.
 */
export async function setFamily(input: { personKey: string; on: boolean }): Promise<Result> {
  const key = input.personKey.trim(), pattern = familyPattern(key);
  if (!pattern) return { ok: false, error: "Needs a first and last name, so the rule matches only this person" };
  const { supabase } = await requireOwner();
  const re = new RegExp(pattern, "i");
  // Only the rule this switch writes: an existing one is not doubled, and a rule written by hand is never removed.
  const { data: rules, error: rErr } = await supabase.from("category_rules").select("id")
    .eq("mark_transfer", true).eq("is_regex", true).eq("pattern", pattern);
  if (rErr) return done(rErr);
  if (input.on && !rules?.length) {
    const { error: iErr } = await supabase.from("category_rules").insert({
      priority: FAMILY.priority, match_field: "raw_description", pattern, is_regex: true, category_id: FAMILY.category,
      mark_transfer: true, enabled: true,
    });
    if (iErr) return done(iErr);
  } else if (!input.on && rules?.length) {
    const del = await supabase.from("category_rules").delete().in("id", rules.map((r) => r.id));
    if (del.error) return done(del.error);
  }

  let q = supabase.from("transactions")
    .select(`id, raw_description, merchant_raw, plaid_pfc_primary, is_transfer, category_source, note:raw->>note,
      type:raw->>type, original_description:raw->>original_description, counterparties:raw->counterparties,
      accounts!inner(institution_name, kind)`)
    .is("superseded_by", null).neq("category_source", "user").eq("is_transfer", !input.on);
  for (const w of key.split(" ")) q = q.ilike("raw_description", `%${w}%`);
  const { data: rows, error } = await q;
  if (error) return done(error);
  const ids = (rows ?? []).filter((t) => re.test(t.raw_description) && p2pOf({
    ...t, is_transfer: false, institution: t.accounts.institution_name, account_kind: t.accounts.kind,
    raw: { note: t.note, type: t.type, original_description: t.original_description, counterparties: t.counterparties },
  })).map((t) => t.id);
  if (ids.length) {
    const { error: uErr } = await supabase.from("transactions").update(input.on ?
      { is_transfer: true, category_id: FAMILY.category, category_source: "rule", category_confidence: 1,
        needs_review: false } :
      { is_transfer: false, category_id: null, category_source: "none", category_confidence: null, needs_review: true },
    ).in("id", ids);
    if (uErr) return done(uErr);
  }
  const note = await relearn(supabase);
  await withPipelineLock(createAdminClient(),
    () => detectReimbursements(supabase, isoDate(new Date(Date.now() - 730 * 86_400_000))));
  return done(null, note ?? `${ids.length} payments ${input.on ? "no longer count" : "back in review"}`);
}

/**
 * Files every listed payment to 1 person under `category` in 1 click (stored as a bulk decision, so the engine
 * learns the person's usual category without counting 1 click as many) and, with `always`, adds a priority-16
 * rule for their name on outflows only, so their future payments file the same way before the engine guesses.
 * Money they send stays a repayment. With `always` off it removes that rule, which is how the owner stops it.
 */
export async function labelPerson(
  input: { personKey: string; category: string | null; ids: string[]; always: boolean },
): Promise<Result> {
  const pattern = familyPattern(input.personKey.trim());
  if (input.always && !pattern) {
    return { ok: false, error: "Needs a first and last name, so the rule matches only this person" };
  }
  const { supabase } = await requireOwner();
  const category = input.category === "NOT_SPENDING" ? NOT_SPENDING : input.category;
  if (category && input.ids.length) {
    const { error } = await supabase.from("transactions")
      .update({ category_id: category, category_source: "user", category_confidence: BULK_CONFIDENCE,
        needs_review: false })
      .in("id", input.ids).neq("category_source", "user");
    if (error) return done(error);
  }
  if (pattern) {
    // Only the rule this action writes: same pattern, priority and outflow bound, never a rule written by hand.
    const del = await supabase.from("category_rules").delete().eq("pattern", pattern)
      .eq("priority", PERSON_RULE_PRIORITY).eq("mark_transfer", false);
    if (del.error) return done(del.error);
    if (input.always && category) {
      const { error } = await supabase.from("category_rules").insert({
        priority: PERSON_RULE_PRIORITY, match_field: "raw_description", pattern, is_regex: true,
        category_id: category, amount_max: 0, mark_transfer: false, enabled: true,
      });
      if (error) return done(error);
    }
  }
  const note = await relearn(supabase);
  const n = category ? input.ids.length : 0;
  return done(null, note ?? (input.always ? `${n} filed, future payments too` :
    n ? `${n} filed` : "Future payments ask again"));
}

/** Deletes a link the owner just made from the review workspace, for the undo button. */
export async function removeLink(input: { expenseId: string; repaymentId: string }): Promise<Result> {
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("reimbursement_links").delete()
    .eq("expense_id", input.expenseId).eq("repayment_id", input.repaymentId);
  return done(error);
}
