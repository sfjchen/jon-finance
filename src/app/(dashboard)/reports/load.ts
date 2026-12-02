/**
 * Loads the ledger rows a monthly report needs (the month and the 3 before it) and builds its facts.
 * Shared by the page and the summary action so both see the same numbers.
 */
import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadLedger } from "@/lib/analytics/ledger";
import { buildMonthFacts, type MonthFacts } from "@/lib/analytics/report";
import type { Database } from "@/types/database";
import { shiftMonth } from "@/lib/analytics/cash-flow";

/** Returns the facts for `month` (YYYY-MM) from the owner's ledger. */
export async function loadMonthFacts(db: SupabaseClient<Database>, month: string): Promise<MonthFacts> {
  return buildMonthFacts(await loadLedger(db, `${shiftMonth(month, -3)}-01`), month);
}
