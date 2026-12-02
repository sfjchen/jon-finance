/**
 * Watchlist for the Investments page: tickers I have notes on but do not hold, with my latest stance and note,
 * the last stored close and price returns over 1 day, 1 month and 1 year. Each row opens the stock page.
 */
import Link from "next/link";
import { Section } from "@/components/section";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { money, percentDelta, shortDate } from "@/lib/format";
import type { Stats } from "@/lib/analytics/stock";
import type { Stance } from "@/lib/analytics/stock";
import { StanceChip } from "./[ticker]/notes";

export interface WatchRow {
  ticker: string;
  stance: Stance;
  title: string;
  as_of: string;
  stats: Stats;
}

/** Renders a signed percent colored by direction. */
function Pct({ v }: { v: number | null }) {
  return <span className={cn("tabular-nums", v !== null && (v >= 0 ? "text-up" : "text-down"))}>{percentDelta(v)}</span>;
}

/** Renders the watchlist table, or nothing when no unheld ticker has a note. */
export function Watchlist({ rows }: { rows: WatchRow[] }) {
  if (rows.length === 0) return null;
  return (
    <Section title="Watchlist" hint="tickers with notes that I don't hold · add one from any stock page">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Ticker</TableHead>
            <TableHead>Latest note</TableHead>
            <TableHead className="text-right">Last close</TableHead>
            <TableHead className="text-right">1D</TableHead>
            <TableHead className="text-right">1M</TableHead>
            <TableHead className="text-right">1Y</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.ticker} className="group">
              <TableCell>
                <Link href={`/investments/${encodeURIComponent(r.ticker)}`} className="flex items-center gap-2">
                  <span className="font-mono font-medium group-hover:underline">{r.ticker}</span>
                  <StanceChip stance={r.stance} />
                </Link>
              </TableCell>
              <TableCell className="max-w-80 truncate text-muted-foreground">
                {r.title} <span className="text-xs">· {shortDate(r.as_of)}</span>
              </TableCell>
              <TableCell className="text-right tabular-nums">{money(r.stats.last?.close)}</TableCell>
              <TableCell className="text-right"><Pct v={r.stats.ret.d1} /></TableCell>
              <TableCell className="text-right"><Pct v={r.stats.ret.m1} /></TableCell>
              <TableCell className="text-right"><Pct v={r.stats.ret.y1} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}
