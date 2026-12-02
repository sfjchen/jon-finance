/**
 * Reports page: a deterministic monthly report (headline numbers, categories, merchants, largest
 * purchases) for `?month=YYYY-MM`, plus the stored LLM summary and the history of earlier ones.
 * Nothing here calls the LLM; the summary is written only by the button.
 */
import { requireOwner } from "@/lib/auth";
import { factsToPrompt, hashText, monthName, } from "@/lib/analytics/report";
import { isoDate } from "@/lib/format";
import { loadMonthFacts } from "./load";
import { ReportView, type Stored } from "./report-view";
import { shiftMonth } from "@/lib/analytics/cash-flow";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reports" };

/** Returns the last full month (YYYY-MM) as of now. */
function lastFullMonth(): string {
  return shiftMonth(isoDate().slice(0, 7), -1);
}

/** Loads the facts for the selected month and any stored summaries, and renders the report. */
export default async function Page({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const { supabase } = await requireOwner();
  const last = lastFullMonth();
  const asked = (await searchParams).month ?? "";
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : last;
  const [facts, cache] = await Promise.all([
    loadMonthFacts(supabase, month),
    supabase.from("analytics_cache").select("key, payload, computed_at").like("key", "report:%")
      .order("key", { ascending: false }),
  ]);
  const hist = (cache.data ?? []).map((c) => ({ month: c.key.slice("report:".length), computed_at: c.computed_at }));
  const row = cache.data?.find((c) => c.key === `report:${month}`);
  const p = row?.payload as { text?: string; model?: string; facts_hash?: string } | undefined;
  const stored: Stored | null = row && p?.text ? {
    text: p.text, model: p.model ?? "", computedAt: row.computed_at,
    stale: p.facts_hash !== hashText(factsToPrompt(facts)),
  } : null;
  return (
    <ReportView
      facts={facts} stored={stored} prev={shiftMonth(month, -1)} next={month < last ? shiftMonth(month, 1) : null}
      history={hist.map((h) => ({ ...h, label: monthName(h.month) }))}
    />
  );
}
