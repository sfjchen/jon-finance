/**
 * Owner action for the Cash flow page: asks Gemini for a short summary of one month's facts and stores
 * it in `analytics_cache` under `report:YYYY-MM`. Runs only when the owner clicks the button.
 */
"use server";

import { revalidatePath } from "next/cache";
import { requireOwner } from "@/lib/auth";
import { factsToPrompt, hashText } from "@/lib/analytics/report";
import { generateText, MODEL } from "@/lib/llm/gemini";
import { createAdminClient } from "@/lib/supabase/admin";
import { loadMonthFacts } from "./load";

type Result = { ok: true; note?: string } | { ok: false; error: string };

/**
 * Writes the summary for `month` (YYYY-MM). The facts are rebuilt on the server, and the stored
 * hash is of the prompt, so the page can tell when the numbers have moved since.
 */
export async function writeSummary(month: string): Promise<Result> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { ok: false, error: "Month must look like 2026-10" };
  const { supabase } = await requireOwner();
  const facts = await loadMonthFacts(supabase, month);
  if (facts.txnCount === 0) return { ok: false, error: `No transactions in ${facts.label}` };
  const prompt = factsToPrompt(facts);
  let text: string;
  try {
    text = (await generateText(prompt)).trim();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!text) return { ok: false, error: "The model returned no text" };
  const { error } = await createAdminClient().from("analytics_cache").upsert({
    key: `report:${month}`, payload: { text, model: MODEL, facts_hash: hashText(prompt) },
    computed_at: new Date().toISOString(),
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/cash-flow");
  return { ok: true, note: `Summary saved for ${facts.label}` };
}
