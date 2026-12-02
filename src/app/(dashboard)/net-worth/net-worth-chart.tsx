/**
 * Client chart for the Net worth page: net worth as a filled area with assets and liabilities as lines,
 * drawn from the daily `v_net_worth_daily` series through the shared Recharts container. Points rebuilt from
 * transactions (cash minus card debt) draw as a separate dashed line before the first real snapshot.
 */
"use client";

import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from "@/components/ui/chart";
import { money, moneyCompact, shortDate } from "@/lib/format";
import type { HistPoint } from "@/lib/analytics/net-worth";

const CONFIG = {
  rebuilt: { label: "Cash minus cards (rebuilt)", color: "var(--chart-1)" },
  net: { label: "Net worth", color: "var(--chart-2)" },
  assets: { label: "Assets", color: "var(--up)" },
  liabilities: { label: "Liabilities", color: "var(--down)" },
} satisfies ChartConfig;

/** Renders the history chart, or a short note when there are fewer than 2 daily points to draw. */
export function NetWorthChart({ series }: { series: HistPoint[] }) {
  if (series.length < 2) {
    return (
      <p className="px-4 py-10 text-sm text-center text-muted-foreground">History builds up with each daily sync.</p>
    );
  }
  const data = series.map((p) => (p.real ? p : { as_of: p.as_of, rebuilt: p.net }));
  return (
    <ChartContainer config={CONFIG} className="aspect-auto h-64 w-full px-2 py-3">
      <AreaChart data={data} margin={{ left: 4, right: 8, top: 4 }}>
        <CartesianGrid vertical={false} />
        <XAxis
          dataKey="as_of" tickLine={false} axisLine={false} minTickGap={48}
          tickFormatter={(v: string) => shortDate(v)}
        />
        <YAxis tickLine={false} axisLine={false} width={56} tickFormatter={(v: number) => moneyCompact(v)} />
        <ChartTooltip
          content={
            <ChartTooltipContent
              labelFormatter={(_, p) => shortDate(String(p[0]?.payload?.as_of ?? ""))}
              formatter={(v, name) => (v === undefined || v === null ? null : (
                <span className="flex w-full justify-between gap-4">
                  <span className="text-muted-foreground">{CONFIG[name as keyof typeof CONFIG]?.label ?? name}</span>
                  <span className="font-mono font-medium tabular-nums">{money(Number(v))}</span>
                </span>
              ))}
            />
          }
        />
        <ChartLegend content={<ChartLegendContent />} />
        <Area
          dataKey="rebuilt" type="monotone" stroke="var(--color-rebuilt)" fill="var(--color-rebuilt)"
          fillOpacity={0.08} strokeWidth={2} strokeDasharray="5 4"
        />
        <Area
          dataKey="net" type="monotone" stroke="var(--color-net)" fill="var(--color-net)" fillOpacity={0.15}
          strokeWidth={2}
        />
        <Area dataKey="assets" type="monotone" stroke="var(--color-assets)" fill="none" strokeWidth={1.5} />
        <Area dataKey="liabilities" type="monotone" stroke="var(--color-liabilities)" fill="none" strokeWidth={1.5} />
      </AreaChart>
    </ChartContainer>
  );
}
