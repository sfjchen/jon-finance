/**
 * Client chart for the Cash flow page: 12 months of income next to spending stacked by primary category,
 * drawn with Recharts through the shared chart container. Clicking a month opens that month.
 */
"use client";

import { useRouter } from "next/navigation";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import {
  ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from "@/components/ui/chart";
import { money, moneyCompact, monthLabel } from "@/lib/format";
import type { Trend } from "@/lib/analytics/cash-flow";

/** Renders the stacked income and spending bars for `trend`. */
export function TrendChart({ trend }: { trend: Trend }) {
  const router = useRouter();
  const cfg: ChartConfig = { income: { label: "Income", color: "var(--up)" } };
  for (const c of trend.cats) cfg[c.id] = { label: c.name, color: c.color };
  const data = trend.months.map((t) => ({
    month: t.month, label: monthLabel(`${t.month}-01`), income: t.income, ...t.by,
  }));
  return (
    <ChartContainer config={cfg} className="aspect-auto h-64 w-full">
      <BarChart data={data} barGap={2} onClick={(s) => {
        const m = data[Number(s?.activeIndex)]?.month;
        if (m) router.push(`/cash-flow?month=${m}`);
      }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" tickLine={false} axisLine={false} interval={0} fontSize={11} />
        <YAxis tickLine={false} axisLine={false} width={48} tickFormatter={(v: number) => moneyCompact(v)} />
        <ChartTooltip content={<ChartTooltipContent formatter={(v, n) => (
          <span className="tabular-nums">{cfg[String(n)]?.label ?? n}: {money(Number(v))}</span>
        )} />} />
        <ChartLegend content={<ChartLegendContent />} />
        <Bar dataKey="income" fill="var(--color-income)" stackId="in" radius={2} />
        {trend.cats.map((c) => <Bar key={c.id} dataKey={c.id} fill={`var(--color-${c.id})`} stackId="out" />)}
      </BarChart>
    </ChartContainer>
  );
}
