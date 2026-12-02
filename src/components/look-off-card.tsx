/**
 * "Anything look off?" card: the top findings from the last 45 days, each a link to the transactions
 * behind it, with a calm empty state when nothing stands out. A "Sync health" line on top links to /accounts
 * when a bank connection needs attention, since stale data would hide what looks off.
 */
import Link from "next/link";
import type { Finding } from "@/lib/analytics/checks";
import { money } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Card } from "@/components/ui/card";

/** Short label and color per kind; duplicates and fees cost money outright, so they get the warning color. */
const LABEL: Record<Finding["kind"], [string, string]> = {
  duplicate: ["Duplicate?", "text-warn"], fee: ["Fee", "text-warn"], price: ["Price up", "text-down"],
  large: ["Large", "text-muted-foreground"], pace: ["Pace", "text-muted-foreground"],
};

/**
 * Renders up to `max` findings as a linked list, or the empty state when there are none, under a sync health line
 * naming the connections in `unhealthy`.
 */
export function LookOffCard(
  { findings, max = 5, unhealthy = [] }: { findings: Finding[]; max?: number; unhealthy?: string[] },
) {
  return (
    <Card className="p-4 shadow-none">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-medium">Anything look off?</h2>
        <span className="text-xs text-muted-foreground">last 45 days</span>
      </div>
      {unhealthy.length ? (
        <Link href="/accounts" className="mt-2 block text-xs text-destructive underline underline-offset-2">
          Sync health: {unhealthy.join(", ")} {unhealthy.length === 1 ? "needs" : "need"} attention
        </Link>
      ) : null}
      {findings.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">Nothing unusual in the last 45 days.</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {findings.slice(0, max).map((f, i) => (
            <li key={`${i}-${f.href}`}>
              <Link
                href={f.href}
                className="flex items-center justify-between gap-3 py-2 hover:bg-muted/50 -mx-2 px-2 rounded-md"
              >
                <div className="min-w-0">
                  <p className={cn("text-[11px] font-medium uppercase tracking-wide", LABEL[f.kind][1])}>
                    {LABEL[f.kind][0]}
                  </p>
                  <p className="text-sm truncate">{f.subject}</p>
                  <p className="text-xs text-muted-foreground line-clamp-2">{f.detail}</p>
                </div>
                <span className="shrink-0 text-sm tabular-nums">{money(f.amount)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {findings.length > max ? (
        <p className="mt-2 text-xs text-muted-foreground">+{findings.length - max} more not shown</p>
      ) : null}
    </Card>
  );
}
