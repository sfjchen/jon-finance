/**
 * Performance section of the Investments page: time-weighted return (TWR), money-weighted return (XIRR), the same
 * two for a benchmark that received the same dated contributions, and the difference, for YTD, 1Y and all
 * available history. A number that cannot be computed shows "Unavailable" with the reason. Securities without a
 * close in the window are named with their share of value and the cause, and a caution chip marks numbers that
 * cover under half of it.
 */
import { KpiTile } from "@/components/kpi-tile";
import { Section } from "@/components/section";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { longDate, percentDelta } from "@/lib/format";
import type { Perf, Res, TwrRes, WindowKey, XirrRes } from "@/lib/analytics/returns";

const WINDOWS: Array<[WindowKey, string]> = [["ytd", "YTD"], ["1y", "1Y"], ["all", "All available"]];

type Val = Res<{ value: number }>;

/** Renders one return as an arrow, a signed percent and a color, or "Unavailable" with its reason. */
function RetTile({ label, r, sub }: { label: string; r: Val; sub?: string }) {
  const up = r.ok && r.value > 0.00005;
  const down = r.ok && r.value < -0.00005;
  return (
    <KpiTile
      label={label}
      value={r.ok ? (
        <span className={cn(up && "text-up", down && "text-down")}>
          {up ? "▲ " : down ? "▼ " : ""}{percentDelta(r.value)}
        </span>
      ) : <span className="text-muted-foreground">Unavailable</span>}
      sub={r.ok ? sub : r.reason}
    />
  );
}

/** Converts a TWR result to a plain value (the cumulative return). */
const tv = (r: TwrRes): Val => (r.ok ? { ok: true, value: r.cumulative } : r);

/** Converts an XIRR result to a plain value (the annual rate). */
const xv = (r: XirrRes): Val => (r.ok ? { ok: true, value: r.rate } : r);

/** Renders the Performance section with a window switch. */
export function PerformanceSection({ perf, bench }: { perf: Record<WindowKey, Perf>; bench: string }) {
  return (
    <Section title="Performance" hint="returns on invested positions, not cash">
      <Tabs defaultValue="1y" className="p-4">
        <TabsList>
          {WINDOWS.map(([k, l]) => <TabsTrigger key={k} value={k}>{l}</TabsTrigger>)}
        </TabsList>
        {WINDOWS.map(([k]) => {
          const p = perf[k];
          const ann = (r: TwrRes) =>
            (r.ok && r.annualized !== null ? `${percentDelta(r.annualized)} a year` : undefined);
          const exShare = p.excluded.reduce((s, x) => s + x.share, 0);
          return (
            <TabsContent key={k} value={k} className="space-y-3">
              <p className="text-xs text-muted-foreground">{longDate(p.start)} to {longDate(p.end)}</p>
              {p.excluded.length ? (
                <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>
                    Excludes {p.excluded
                      .map((x) => `${x.ticker} (${Math.round(x.share * 100)}% of value, ${x.cause})`).join(", ")}
                  </span>
                  {exShare > 0.5 && (p.twr.ok || p.xirr.ok) ? (
                    <span className="rounded-full border border-warn/40 px-2 py-0.5 text-warn">
                      covers a minority of the portfolio
                    </span>
                  ) : null}
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
                <RetTile label="TWR" r={tv(p.twr)} sub={ann(p.twr) ?? "ignores contribution timing"} />
                <RetTile label="XIRR (annual)" r={xv(p.xirr)} sub="weights when money went in" />
                <RetTile label={`${bench} TWR`} r={tv(p.bTwr)} sub={ann(p.bTwr) ?? "same dollars, same days"} />
                <RetTile label={`${bench} XIRR (annual)`} r={xv(p.bXirr)} sub="same dollars, same days" />
                <RetTile label="TWR vs benchmark" r={p.dTwr} sub="percentage points" />
                <RetTile label="XIRR vs benchmark" r={p.dXirr} sub="percentage points" />
              </div>
              {p.notes.length ? <p className="text-xs text-muted-foreground">{p.notes.join(". ")}.</p> : null}
            </TabsContent>
          );
        })}
      </Tabs>
      <p className="px-4 pb-4 text-xs text-muted-foreground">
        Buys count as contributions, sells and paid-out dividends as withdrawals, since cash inside the brokerage is not
        tracked. Prices are split-adjusted closes without dividends. The portfolio&apos;s dividends count as return
        through its transactions, while {bench} is a price return only, so the comparison favors the portfolio by
        about {bench}&apos;s dividend yield.
      </p>
    </Section>
  );
}
