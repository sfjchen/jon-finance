/**
 * Reimbursements page: the review workspace first (payments to people to sort, repayments to link), then
 * what friends still owe for purchases the owner paid, totals per person, and settled purchases.
 */
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";
import { loadLinks, loadMatchTxns } from "@/lib/pipeline/reimbursements";
import { buildContext } from "@/lib/reimbursements/context";
import { buildReview, familyPattern } from "@/lib/reimbursements/review";
import { aliasName, summarize, type Share } from "@/lib/reimbursements/summary";
import { Card } from "@/components/ui/card";
import { ReimbursementsView } from "./reimbursements-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reimbursements" };

const HISTORY_DAYS = 730;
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
 * Loads 2 years of ledger rows (the same history the categorizer learns from) with every link, setting,
 * family rule and "always file as" rule, and renders the review model and the summary. Unlinked repayments are
 * listed for 90 days, after which they stop asking for attention.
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
      supabase.from("category_rules").select("pattern, priority, category_id").eq("is_regex", true)
        .in("priority", [15, 16]),
    ]);
  } catch (e) {
    return <Unavailable why={e instanceof Error ? e.message : String(e)} />;
  }
  const [txns, links, shared, aliases, rules] = loaded;
  const why = shared.error?.message ?? aliases.error?.message ?? rules.error?.message;
  if (why) return <Unavailable why={why} />;

  const aliasMap = new Map((aliases.data ?? []).map((a) => [a.person_key, a.display_name]));
  const summary = summarize(
    txns, links,
    (shared.data ?? []).map((s) => ({
      ...s, expected_back: s.expected_back === null ? null : Number(s.expected_back),
      shares: s.shares as unknown as Share[],
    })),
    aliasMap,
  );
  const cutoff = daysAgo(UNMATCHED_DAYS);
  const recent = { ...summary, unmatched: summary.unmatched.filter((u) => u.repayment.posted_date >= cutoff) };
  const review = buildReview(txns, links, recent, (raw) => aliasName(raw, aliasMap), buildContext(txns));
  // Family (15) and "always file as" (16) rules read back as the sorted name words of their lookaheads (the person
  // key); only rules the page wrote count, so a rule written by hand is never shown as one it can remove.
  const mine = (rules.data ?? []).map((r) => ({
    ...r, key: [...r.pattern.matchAll(/\\b([A-Z]+)\\b/gi)].map((m) => m[1]!.toUpperCase()).sort().join(" "),
  })).filter((f) => familyPattern(f.key) === f.pattern);
  const family = mine.filter((f) => f.priority === 15).map((f) => f.key);
  const always = Object.fromEntries(mine.filter((f) => f.priority === 16 && f.category_id)
    .map((f) => [f.key, f.category_id!]));
  return <ReimbursementsView summary={recent} review={review} family={family} always={always} />;
}
