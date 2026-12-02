/**
 * Client price chart for the stock page: daily closes with the benchmark rebased to the same start, buy and sell
 * markers from my own transactions, and a range switch (1M, 6M, YTD, 1Y, 5Y). Keys 1 to 5 switch the range.
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from "recharts";
import {
  ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig,
} from "@/components/ui/chart";
import { cn } from "@/lib/utils";
import { money, percentDelta, shortDate, monthLabel } from "@/lib/format";
import { addDays } from "@/lib/analytics/returns";
import { chartSeries, type Closes, type Trade } from "@/lib/analytics/stock";

const RANGES = [["1M", 31], ["6M", 183], ["YTD", 0], ["1Y", 365], ["5Y", 1827]] as const;

/** Renders the chart, or a note when fewer than 2 closes are stored. */
export function PriceChart(
  { ticker, closes, bench, benchName, trades }:
  { ticker: string; closes: Closes; bench: Closes; benchName: string; trades: Trade[] },
) {
  const [range, setRange] = useState<(typeof RANGES)[number][0]>("1Y");
  const end = closes.at(-1)?.[0] ?? "";
  const data = useMemo(() => {
    const days = RANGES.find(([k]) => k === range)![1];
    const start = days ? addDays(end, -days) : `${end.slice(0, 4)}-01-01`;
    return chartSeries(closes, bench, start, trades);
  }, [range, end, closes, bench, trades]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, textarea, select, [contenteditable]")) return;
      const r = RANGES[Number(e.key) - 1];
      if (r) setRange(r[0]);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  if (closes.length < 2) {
    return <p className="px-4 py-10 text-center text-sm text-muted-foreground">No stored closes for {ticker} yet.</p>;
  }
  const first = data[0];
  const last = data.at(-1);
  const chg = first && last ? last.close / first.close - 1 : null;
  const bChg = first?.bench && last?.bench ? last.bench / first.bench - 1 : null;
  const up = (chg ?? 0) >= 0;
  const config = {
    close: { label: ticker, color: up ? "var(--up)" : "var(--down)" },
    bench: { label: `${benchName} (rebased)`, color: "var(--muted-foreground)" },
    buy: { label: "Buy", color: "var(--up)" },
    sell: { label: "Sell", color: "var(--down)" },
  } satisfies ChartConfig;
  const long = data.length > 200;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
        <p className="text-sm tabular-nums">
          <span className={cn("font-medium", up ? "text-up" : "text-down")}>{percentDelta(chg)}</span>
          <span className="text-muted-foreground"> vs {benchName} {percentDelta(bChg)} over {range}</span>
        </p>
        <div role="tablist" aria-label="Chart range" className="flex rounded-md bg-muted p-0.5 text-xs">
          {RANGES.map(([k], i) => (
            <button
              key={k} role="tab" aria-selected={range === k} title={`${k} (${i + 1})`} onClick={() => setRange(k)}
              className={cn(
                "rounded px-2.5 py-1 font-medium transition-colors",
                range === k ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {k}
            </button>
          ))}
        </div>
      </div>
      <ChartContainer config={config} className="aspect-auto h-72 w-full px-2 py-3">
        <ComposedChart data={data} margin={{ left: 4, right: 8, top: 8 }}>
          <defs>
            <linearGradient id="fillClose" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--color-close)" stopOpacity={0.18} />
              <stop offset="100%" stopColor="var(--color-close)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="date" tickLine={false} axisLine={false} minTickGap={56}
            tickFormatter={(v: string) => (long ? monthLabel(v) : shortDate(v))}
          />
          <YAxis
            tickLine={false} axisLine={false} width={56} domain={["auto", "auto"]}
            tickFormatter={(v: number) => money(v).replace(/\.\d+$/, "")}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                labelFormatter={(_, p) => shortDate(String(p[0]?.payload?.date ?? ""))}
                formatter={(v, name, item) => {
                  if (v === null || v === undefined || name === "buy" || name === "sell") {
                    const t = name === "buy" || name === "sell" ? item.payload.trades as Trade[] : [];
                    const mine = t.filter((x) => x.side === name);
                    return mine.length ? (
                      <span className="flex w-full justify-between gap-4">
                        <span className={name === "buy" ? "text-up" : "text-down"}>
                          {name === "buy" ? "Bought" : "Sold"}
                        </span>
                        <span className="font-mono tabular-nums">
                          {mine.reduce((s, x) => s + Math.abs(x.quantity), 0).toLocaleString("en-US")} sh
                        </span>
                      </span>
                    ) : null;
                  }
                  return (
                    <span className="flex w-full justify-between gap-4">
                      <span className="text-muted-foreground">{config[name as keyof typeof config]?.label ?? name}</span>
                      <span className="font-mono font-medium tabular-nums">{money(Number(v))}</span>
                    </span>
                  );
                }}
              />
            }
          />
          <Line
            dataKey="bench" type="monotone" stroke="var(--color-bench)" strokeWidth={1.25} strokeDasharray="4 3"
            dot={false} isAnimationActive={false} connectNulls
          />
          <Area
            dataKey="close" type="monotone" stroke="var(--color-close)" strokeWidth={2} fill="url(#fillClose)"
            animationDuration={500}
          />
          <Line
            dataKey="buy" stroke="none" isAnimationActive={false} legendType="none"
            dot={{ r: 4, fill: "var(--color-buy)", stroke: "var(--card)", strokeWidth: 1.5 }} activeDot={false}
          />
          <Line
            dataKey="sell" stroke="none" isAnimationActive={false} legendType="none"
            dot={{ r: 4, fill: "var(--color-sell)", stroke: "var(--card)", strokeWidth: 1.5 }} activeDot={false}
          />
        </ComposedChart>
      </ChartContainer>
    </div>
  );
}
