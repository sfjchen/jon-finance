/**
 * "Anything look off?" card: the top findings from the last 45 days, each a link to the transactions
 * behind it, with a calm empty state when nothing stands out.
 */
import Link from "next/link";
import type { Finding } from "@/lib/analytics/checks";
import { money } from "@/lib/format";
import { Card } from "@/components/ui/card";

const LABEL: Record<Finding["kind"], string> = {
  duplicate: "Duplicate", fee: "Fee", price: "Price up", large: "Large", pace: "Pace",
};

/** Renders up to `max` findings as a linked list, or the empty state when there are none. */
export function LookOffCard({ findings, max = 5 }: { findings: Finding[]; max?: number }) {
  return (
    <Card className="p-4 shadow-none">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-medium">Anything look off?</h2>
        <span className="text-xs text-muted-foreground">last 45 days</span>
      </div>
      {findings.length === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">Nothing unusual in the last 45 days.</p>
      ) : (
        <ul className="mt-3 divide-y divide-border">
          {findings.slice(0, max).map((f) => (
            <li key={`${f.kind}-${f.href}-${f.title}`}>
              <Link
                href={f.href}
                className="flex items-center justify-between gap-3 py-2 hover:bg-muted/50 -mx-2 px-2 rounded-md"
              >
                <div className="min-w-0">
                  <p className="text-sm truncate">{f.title}</p>
                  <p className="text-xs text-muted-foreground truncate">{f.detail}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-xs text-muted-foreground">{LABEL[f.kind]}</span>
                  <span className="text-sm tabular-nums">{money(f.amount)}</span>
                </div>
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
