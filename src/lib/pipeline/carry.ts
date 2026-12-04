/**
 * Carries the owner's work from a ledger row that is going away to the row that replaces it: a pending charge that
 * Plaid replaces with its posted row (Plaid names the pending row as removed and the posted row carries its
 * `pending_transaction_id`), or a CSV backfill row that a Plaid row supersedes. Reimbursement links and
 * shared-expense settings point at the new row, and on a pending row the owner's category, exclusion and note move
 * too, so a decision made while a charge was pending survives its posting. The module takes the client as an
 * argument and imports no secrets, so `scripts/test-sync-restart.ts` drives it with a fake DB.
 */
import type { AdminClient } from "@/lib/supabase/admin";
import type { TablesUpdate } from "@/types/database";

/** The fields of a replaced or replacing row that carry the owner's decisions. */
export interface CarryRow {
  id: string;
  source_id: string;
  category_id: string | null;
  category_source: string;
  category_confidence: number | null;
  is_excluded: boolean;
  is_transfer: boolean;
  needs_review: boolean;
  notes: string | null;
}

/**
 * Plans the carry from pending rows to their posted rows. `posted` maps a pending source id to its posted source id;
 * `rows` holds both sides. Returns old id → new id for every pair found, and the patch each posted row takes, unless
 * the owner already filed the posted row: the owner's category with its review flag and transfer mark (a cleared
 * transfer still waits for review), or else a transfer mark set by hand; then an exclusion and a note the posted row
 * lacks. A posted row with nothing to take gets no patch.
 */
export function planPendingCarry(rows: CarryRow[], posted: Map<string, string>) {
  const bySid = new Map(rows.map((r) => [r.source_id, r]));
  const target = new Map<string, string>(), patches: Array<{ id: string; patch: TablesUpdate<"transactions"> }> = [];
  for (const [pendingSid, postedSid] of posted) {
    const o = bySid.get(pendingSid), n = bySid.get(postedSid);
    if (!o || !n) continue;
    target.set(o.id, n.id);
    const patch: TablesUpdate<"transactions"> = {};
    if (o.category_source === "user" && n.category_source !== "user") {
      Object.assign(patch, { category_id: o.category_id, category_source: "user" as const,
        category_confidence: o.category_confidence, needs_review: o.needs_review, is_transfer: o.is_transfer });
    } else if (o.is_transfer && !n.is_transfer && n.category_source !== "user") {
      Object.assign(patch, { is_transfer: true, category_source: "transfer" as const, needs_review: false });
    }
    if (o.is_excluded && !n.is_excluded) patch.is_excluded = true;
    if (o.notes && !n.notes) patch.notes = o.notes;
    if (Object.keys(patch).length) patches.push({ id: n.id, patch });
  }
  return { target, patches };
}

/**
 * Points every reimbursement link and shared-expense setting on an old row (`target` key) at its new row. Few rows
 * carry such data, so each batch of 100 old ids is looked up once. A confirmed link that no longer fits the new row
 * (a pending charge that posted for less than the repayment linked to it) moves as a suggestion, so it waits on the
 * Review tab instead of vanishing with the old row. Returns the error of each move that still failed (the same pair
 * already linked on the new row, for instance), which the caller reports.
 */
export async function moveLinks(db: AdminClient, target: Map<string, string>): Promise<string[]> {
  const olds = [...target.keys()], errors: string[] = [];
  for (let i = 0; i < olds.length; i += 100) {
    const ids = olds.slice(i, i + 100);
    const [exp, rep, shared] = await Promise.all([
      db.from("reimbursement_links").select("id, expense_id").in("expense_id", ids),
      db.from("reimbursement_links").select("id, repayment_id").in("repayment_id", ids),
      db.from("shared_expenses").select("transaction_id").in("transaction_id", ids),
    ]);
    for (const r of [exp, rep, shared]) if (r.error) errors.push(r.error.message);
    const link = async (id: string, to: { expense_id: string } | { repayment_id: string }) => {
      const { error } = await db.from("reimbursement_links").update(to).eq("id", id);
      return error ? (await db.from("reimbursement_links").update({ ...to, status: "suggested" }).eq("id", id)) :
        { error: null };
    };
    const moves = [
      ...(exp.data ?? []).map((l) => link(l.id, { expense_id: target.get(l.expense_id)! })),
      ...(rep.data ?? []).map((l) => link(l.id, { repayment_id: target.get(l.repayment_id)! })),
      ...(shared.data ?? []).map((x) => db.from("shared_expenses")
        .update({ transaction_id: target.get(x.transaction_id)! }).eq("transaction_id", x.transaction_id)),
    ];
    for (const { error } of await Promise.all(moves)) if (error) errors.push(error.message);
  }
  return errors;
}

/**
 * Carries the owner's decisions from each pending row Plaid removed to the posted row that replaced it
 * (`posted`: pending source id → posted source id, both already written). Runs before the pending rows are
 * deleted. Returns the errors of moves that failed.
 */
export async function carryPending(db: AdminClient, posted: Map<string, string>): Promise<string[]> {
  if (!posted.size) return [];
  const sids = [...posted.keys(), ...posted.values()];
  const rows: CarryRow[] = [];
  for (let i = 0; i < sids.length; i += 100) {
    const { data, error } = await db.from("transactions")
      .select(`id, source_id, category_id, category_source, category_confidence, is_excluded, is_transfer,
        needs_review, notes`)
      .in("source_id", sids.slice(i, i + 100)).eq("source", "plaid");
    if (error) throw error;
    rows.push(...(data ?? []));
  }
  const { target, patches } = planPendingCarry(rows, posted);
  for (const { id, patch } of patches) {
    const { error } = await db.from("transactions").update(patch).eq("id", id);
    if (error) throw error;
  }
  return moveLinks(db, target);
}
