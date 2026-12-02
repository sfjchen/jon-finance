/**
 * Owner actions for stock notes: save (add or edit) and delete a thesis or journal entry, plus the ticker list for
 * the ⌘K menu. Everything goes through the owner's session and RLS, never the service role, and writes touch only
 * `stock_notes`.
 */
"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireOwner } from "@/lib/auth";

type Result = { ok: true } | { ok: false; error: string };

/** A ticker note carries a stance, a portfolio-wide note (no ticker) carries none. */
const NoteIn = z.object({
  id: z.uuid().optional(),
  ticker: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9.-]{0,9}$/, "Not a ticker").nullable(),
  stance: z.enum(["long", "short", "watch", "hold"]).nullable(),
  title: z.string().trim().min(1, "Add a title").max(120),
  body: z.string().trim().max(8000),
  as_of: z.iso.date(),
}).refine((n) => (n.ticker === null) === (n.stance === null), "A ticker note needs a stance");

/** Inserts a note, or updates it when `id` is set, then refreshes the stock and Investments pages. */
export async function saveNote(input: z.input<typeof NoteIn>): Promise<Result> {
  const p = NoteIn.safeParse(input);
  if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Invalid note" };
  const { supabase } = await requireOwner();
  const { id, ...row } = p.data;
  const { error } = id
    ? await supabase.from("stock_notes").update(row).eq("id", id)
    : await supabase.from("stock_notes").insert(row);
  if (error) return { ok: false, error: error.code === "23505" ? "A note with that title exists" : error.message };
  if (row.ticker) revalidatePath(`/investments/${row.ticker}`);
  revalidatePath("/investments");
  return { ok: true };
}

/** Deletes one note by id. */
export async function deleteNote(id: string, ticker: string | null): Promise<Result> {
  if (!z.uuid().safeParse(id).success) return { ok: false, error: "Invalid note" };
  const { supabase } = await requireOwner();
  const { error } = await supabase.from("stock_notes").delete().eq("id", id);
  if (error) return { ok: false, error: error.message };
  if (ticker) revalidatePath(`/investments/${ticker}`);
  revalidatePath("/investments");
  return { ok: true };
}

/** Lists tickers for the ⌘K menu: every security with a ticker (cash excluded) and every ticker with notes. */
export async function listTickers(): Promise<Array<{ ticker: string; name: string }>> {
  const { supabase } = await requireOwner();
  const [{ data: secs }, { data: notes }] = await Promise.all([
    supabase.from("securities").select("ticker, name, is_cash_equivalent, type").not("ticker", "is", null),
    supabase.from("stock_notes").select("ticker, title").not("ticker", "is", null),
  ]);
  const out = new Map<string, string>();
  for (const s of secs ?? []) if (!s.is_cash_equivalent && s.type !== "cash") out.set(s.ticker!, s.name ?? "");
  for (const n of notes ?? []) if (!out.has(n.ticker!)) out.set(n.ticker!, n.title);
  return [...out].map(([ticker, name]) => ({ ticker, name })).sort((a, b) => a.ticker.localeCompare(b.ticker));
}
