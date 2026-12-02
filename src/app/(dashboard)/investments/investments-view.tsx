/**
 * One portfolio panel for the Investments page (rendered once for Taxable and once for Roth): totals with
 * unrealized gain, allocation by asset class, the holdings table with concentration flags and the most
 * recent investment transactions.
 */
import Link from "next/link";
import { Amount, Delta } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { money, moneyCompact, percentDelta, shortDate } from "@/lib/format";
import { CONCENTRATION_LIMIT, type Position, type Slice, type Totals } from "@/lib/analytics/investments";
import { Section } from "@/components/section";
import { filledQty, type Perf, type WindowKey } from "@/lib/analytics/returns";
import { PerformanceSection } from "./performance-section";

export interface TxnRow {
  id: string;
  date: string;
  type: string;
  /** Empty when the row has no security (a deposit, a fee). */
  ticker: string;
  name: string;
  quantity: number | null;
  price: number | null;
  amount: number;
}

export interface PanelData {
  accounts: Array<{ id: string; name: string; balance: number | null }>;
  positions: Position[];
  totals: Totals;
  alloc: Slice[];
  flagged: Position[];
  txns: TxnRow[];
  perf: Record<WindowKey, Perf>;
  bench: string;
}

/** Formats a share quantity with up to 4 decimals. */
export function qty(n: number | null): string {
  return n === null ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

/**
 * Renders a transaction's share count as a right-aligned table cell: the shares the cash bought or sold, with the
 * reported quantity in a muted line and a tooltip when it differs (an order size on a partial fill).
 */
export function QtyCell({ row }: { row: Parameters<typeof filledQty>[0] }) {
  const fill = filledQty(row), off = fill !== row.quantity;
  return (
    <TableCell
      className="text-right tabular-nums"
      title={off ? `Reported ${qty(row.quantity)}, the cash paid for ${qty(fill)}` : undefined}
    >
      {qty(fill)}
      {off && <span className="block text-xs text-muted-foreground">order {qty(row.quantity)}</span>}
    </TableCell>
  );
}

/** Renders one tab of the Investments page from its prepared data. */
export function PortfolioPanel({ data, label }: { data: PanelData; label: string }) {
  const { accounts, positions, totals: t, alloc, flagged, txns, perf, bench } = data;
  if (accounts.length === 0) {
    return <Card className="p-6 shadow-none text-sm text-muted-foreground">No {label} accounts linked yet.</Card>;
  }
  return (
    <div className="space-y-4">
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label="Total value" value={moneyCompact(t.value)}
          sub={accounts.filter((a) => Math.abs(a.balance ?? 0) >= 1)
            .map((a) => `${a.name} ${moneyCompact(a.balance ?? 0)}`).join(" · ")}
        />
        <KpiTile
          label="Cost basis" value={t.gain === null ? "—" : moneyCompact(t.cost)}
          sub={t.gain === null ? "not reported" : "positions with a basis"}
        />
        <KpiTile
          label="Unrealized gain"
          value={t.gain === null ? "—" : <Delta value={t.gain} />}
          sub={t.gainPct === null ? undefined : percentDelta(t.gainPct)}
        />
        <KpiTile
          label="Concentration"
          value={flagged.length}
          sub={flagged.length
            ? flagged.map((p) => p.ticker || p.name).join(", ")
            : `no position over ${CONCENTRATION_LIMIT * 100}%`}
        />
      </section>

      <PerformanceSection perf={perf} bench={bench} />

      <Section title="Allocation" hint="by asset class">
        {alloc.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">No holdings synced yet.</p>
        ) : (
          <ul className="px-4 py-3 space-y-2">
            {alloc.map((s) => (
              <li key={s.label} className="grid grid-cols-[8rem_1fr_9rem] items-center gap-3 text-sm">
                <span className="capitalize truncate">{s.label.replaceAll("_", " ")}</span>
                <span className="h-2 rounded-full bg-muted overflow-hidden">
                  <span className="block h-full bg-chart-1" style={{ width: `${(s.share * 100).toFixed(1)}%` }} />
                </span>
                <span className="text-right tabular-nums">
                  {money(s.value)} <span className="text-muted-foreground">{(s.share * 100).toFixed(1)}%</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Holdings" hint={`latest snapshot, ▲ marks a position over ${CONCENTRATION_LIMIT * 100}%`}>
        {positions.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">No holdings synced yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Ticker</TableHead>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Quantity</TableHead>
                <TableHead className="text-right">Price</TableHead>
                <TableHead className="text-right">Value</TableHead>
                <TableHead className="text-right">Share</TableHead>
                <TableHead className="text-right">Gain</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {positions.map((p) => {
                const over = flagged.some((f) => f.security_id === p.security_id);
                return (
                  <TableRow key={p.security_id}>
                    <TableCell className="font-mono">
                      {p.ticker && !p.cash ? (
                        <Link href={`/investments/${encodeURIComponent(p.ticker)}`} className="font-medium hover:underline">
                          {p.ticker}
                        </Link>
                      ) : p.ticker || "—"}
                    </TableCell>
                    <TableCell className="max-w-56 truncate text-muted-foreground">{p.name}</TableCell>
                    <TableCell className="text-right tabular-nums">{qty(p.quantity)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {p.price === null ? "—" : money(p.price)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{money(p.value)}</TableCell>
                    <TableCell className={`text-right tabular-nums ${over ? "text-down" : ""}`}>
                      {over ? "▲ " : ""}{(p.share * 100).toFixed(1)}%
                    </TableCell>
                    <TableCell className="text-right">
                      {p.gain === null ? "—" : (
                        <>
                          <Delta value={p.gain} />
                          {p.cost ? (
                            <span className="block text-xs text-muted-foreground">{percentDelta(p.gain / p.cost)}</span>
                          ) : null}
                        </>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section title="Recent transactions" hint="last 15">
        {txns.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">No investment transactions yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Security</TableHead>
                <TableHead className="text-right">Quantity</TableHead>
                <TableHead className="text-right">Price</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {txns.map((x) => (
                <TableRow key={x.id}>
                  <TableCell className="text-muted-foreground">{shortDate(x.date)}</TableCell>
                  <TableCell className="capitalize">{x.type}</TableCell>
                  <TableCell className="max-w-56 truncate">
                    {x.ticker ? (
                      <Link href={`/investments/${encodeURIComponent(x.ticker)}`} className="hover:underline">{x.name}</Link>
                    ) : x.name}
                  </TableCell>
                  <QtyCell row={x} />
                  <TableCell className="text-right tabular-nums">{x.price === null ? "—" : money(x.price)}</TableCell>
                  <TableCell className="text-right"><Amount value={x.amount} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <p className="text-xs text-muted-foreground">
        Gain counts only positions that report a cost basis. Cash positions are never flagged as concentration.
      </p>
    </div>
  );
}
