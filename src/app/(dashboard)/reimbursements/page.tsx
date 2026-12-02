/**
 * Reimbursements page: what friends still owe for purchases the owner paid, suggested repayment links
 * waiting for review, and repayments nothing is linked to yet.
 */
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";
import { loadLinks, loadMatchTxns } from "@/lib/pipeline/reimbursements";
import { summarize, type Share } from "@/lib/reimbursements/summary";
import { Card } from "@/components/ui/card";
import { ReimbursementsView } from "./reimbursements-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reimbursements" };

const HISTORY_DAYS = 400;
const UNMATCHED_DAYS = 90;

/** Returns the ISO date `n` days before now. */
function daysAgo(n: number): string {
  return isoDate(new Date(Date.now() - n * 86_400_000));
}

/** Explains that the reimbursement tables could not be read, which happens before the migration is applied. */
function Unavailable({ why }: { why: string }) {
  return (
    <Card className="p-6 shadow-none">
      <h1 className="font-medium">Reimbursements are not available</h1>
      <p className="text-sm text-muted-foreground mt-1">
        The reimbursement tables could not be read ({why}). Apply the latest migration with{" "}
        <code>npm run db:push</code>.
      </p>
    </Card>
  );
}

/**
 * Loads the last 400 days of ledger rows with every link and setting, and renders the summary.
 * Unlinked repayments are listed for 90 days, after which they stop asking for attention.
 */
export default async function ReimbursementsPage() {
  const { supabase } = await requireOwner();
  let loaded;
  try {
    loaded = await Promise.all([
      loadMatchTxns(supabase, daysAgo(HISTORY_DAYS)),
      loadLinks(supabase),
      supabase.from("shared_expenses").select("transaction_id, expected_back, shares, written_off"),
      supabase.from("person_aliases").select("person_key, display_name"),
    ]);
  } catch (e) {
    return <Unavailable why={e instanceof Error ? e.message : String(e)} />;
  }
  const [txns, links, shared, aliases] = loaded;
  const why = shared.error?.message ?? aliases.error?.message;
  if (why) return <Unavailable why={why} />;

  const summary = summarize(
    txns, links,
    (shared.data ?? []).map((s) => ({
      ...s, expected_back: s.expected_back === null ? null : Number(s.expected_back),
      shares: s.shares as unknown as Share[],
    })),
    new Map((aliases.data ?? []).map((a) => [a.person_key, a.display_name])),
  );
  const cutoff = daysAgo(UNMATCHED_DAYS);
  const unmatched = summary.unmatched.filter((u) => u.repayment.posted_date >= cutoff);
  return <ReimbursementsView summary={{ ...summary, unmatched }} />;
}
