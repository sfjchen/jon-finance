/**
 * Reports merged into Cash flow (same month numbers, plus the on-demand summary there). Old links redirect.
 */
import { redirect } from "next/navigation";

/** Sends /reports?month=YYYY-MM to the same month on /cash-flow. */
export default async function ReportsRedirect({ searchParams }: PageProps<"/reports">) {
  const m = (await searchParams).month;
  redirect(typeof m === "string" ? `/cash-flow?month=${encodeURIComponent(m)}` : "/cash-flow");
}
