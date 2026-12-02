/**
 * Server-rendered view for the Reports page: month navigation, headline tiles, the stored summary
 * with its Write button, the category table with changes, top merchants, largest purchases and
 * history. Every number links to the transactions behind it.
 */
import Link from "next/link";
import { KpiTile } from "@/components/kpi-tile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { MonthFacts } from "@/lib/analytics/report";
import { monthName } from "@/lib/analytics/report";
import { money, moneyDelta, percentDelta, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { WriteButton } from "./write-button";
import { Section } from "@/components/section";

export interface Stored {
  text: string;
  model: string;
  computedAt: string;
  stale: boolean;
}

/** Wraps `children` in an underline-on-hover link, or leaves them plain when there is no `href`. */
function Lnk({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? <Link href={href} className="hover:underline">{children}</Link> : <>{children}</>;
}

/** Shows a spending change as "+$40 (+11%)": rose when spending rose, green when it fell. */
function Chg({ d, pct }: { d: number | null; pct: number | null }) {
  if (d === null) return <span className="text-muted-foreground">-</span>;
  return (
    <span
      className={cn(
        "tabular-nums", d > 0.5 && "text-rose-700 dark:text-rose-400",
        d < -0.5 && "text-emerald-700 dark:text-emerald-400",
      )}
    >
      {moneyDelta(d)}{pct === null ? "" : ` (${percentDelta(pct)})`}
    </span>
  );
}

/** Renders the report for one month, a stored summary (if any) and the history of earlier summaries. */
export function ReportView({ facts: f, stored, prev, next, history }: {
  facts: MonthFacts; stored: Stored | null; prev: string; next: string | null;
  history: Array<{ month: string; label: string; computed_at: string }>;
}) {
  const rows = (q: string) => `/transactions?month=${f.month}${q}`;
  const cat = (id: string) => rows(`&category=${encodeURIComponent(id)}`);
  const mer = (m: string) => rows(`&merchant=${encodeURIComponent(m)}`);
  const bullets = stored?.text.split("\n").map((l) => l.replace(/^\s*[-*•]\s*/, "").trim()).filter(Boolean) ?? [];
  return (
    <div className="space-y-6">
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Reports</h1>
          <p className="text-sm text-muted-foreground">
            Monthly numbers, net of reimbursements. Click a number for its rows.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href={`/reports?month=${prev}`}>{"< "}{monthName(prev)}</Link>
          </Button>
          <span className="text-sm font-medium">{f.label}</span>
          {next ? (
            <Button variant="outline" size="sm" asChild>
              <Link href={`/reports?month=${next}`}>{monthName(next)}{" >"}</Link>
            </Button>
          ) : null}
        </div>
      </div>

      {f.txnCount === 0 ? (
        <Card className="p-6 shadow-none">
          <p className="text-sm text-muted-foreground">No transactions in {f.label}.</p>
        </Card>
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <KpiTile label="Income" value={money(f.income)} sub={`${f.txnCount} transactions`} />
            <KpiTile
              label="Spending" value={<Lnk href={rows("")}>{money(f.spending)}</Lnk>}
              sub={f.reimbursed > 0 ? `${money(f.reimbursed)} paid back by friends` : undefined}
            />
            <KpiTile label="Net" value={moneyDelta(f.net)} sub="income minus spending" />
            <KpiTile
              label="Savings rate"
              value={f.savingsRate === null || f.savingsRate < -1 ? "-" : `${Math.round(f.savingsRate * 100)}%`}
              sub={f.p2p.count ? `${money(f.p2p.total)} to or from people` : undefined}
            />
          </section>

          <Section
            title="Summary"
            hint={stored ? `${stored.model} · ${shortDate(stored.computedAt)}` : "written on request"}
            empty={!stored && "No summary yet. Write one from the numbers below."}
          >
            <div className="px-4 py-3 space-y-3">
              {stored?.stale ? <Badge variant="outline">Numbers changed since this was written</Badge> : null}
              <ul className="list-disc pl-5 space-y-1 text-sm">{bullets.map((b) => <li key={b}>{b}</li>)}</ul>
            </div>
          </Section>
          <div className="-mt-4"><WriteButton month={f.month} again={!!stored} /></div>

          <Section title="Spending by category" empty={f.categories.length === 0 && "No spending."}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Category</TableHead><TableHead className="text-right">Spent</TableHead>
                  <TableHead className="text-right">vs last month</TableHead>
                  <TableHead className="text-right">vs 3-month avg</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {f.categories.map((c) => (
                  <TableRow key={c.id ?? "none"}>
                    <TableCell><Lnk href={c.id ? cat(c.id) : null}>{c.name}</Lnk></TableCell>
                    <TableCell className="text-right tabular-nums">
                      <Lnk href={c.id ? cat(c.id) : null}>{money(c.total)}</Lnk>
                    </TableCell>
                    <TableCell className="text-right"><Chg d={c.vsPrev} pct={c.vsPrevPct} /></TableCell>
                    <TableCell className="text-right"><Chg d={c.vsAvg3} pct={c.vsAvg3Pct} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Section>

          <div className="grid gap-6 lg:grid-cols-2">
            <Section title="Top merchants" empty={f.merchants.length === 0 && "No purchases."}>
              <Table>
                <TableBody>
                  {f.merchants.map((m) => (
                    <TableRow key={m.merchant}>
                      <TableCell><Lnk href={mer(m.merchant)}>{m.merchant}</Lnk></TableCell>
                      <TableCell className="text-right text-muted-foreground">{m.count}x</TableCell>
                      <TableCell className="text-right tabular-nums">
                        <Lnk href={mer(m.merchant)}>{money(m.total)}</Lnk>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
            <Section title="Largest purchases" empty={f.largest.length === 0 && "No purchases."}>
              <Table>
                <TableBody>
                  {f.largest.map((l) => (
                    <TableRow key={`${l.date}${l.merchant}${l.amount}`}>
                      <TableCell>
                        <Lnk href={mer(l.merchant)}>{l.merchant}</Lnk>
                        <p className="text-xs text-muted-foreground">{shortDate(l.date)} · {l.category}</p>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        <Lnk href={mer(l.merchant)}>{money(l.amount)}</Lnk>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          </div>
        </>
      )}

      <Section title="Earlier summaries" empty={history.length === 0 && "None yet."}>
        <div className="px-4 py-3 flex flex-wrap gap-2">
          {history.map((h) => (
            <Button key={h.month} variant={h.month === f.month ? "secondary" : "outline"} size="sm" asChild>
              <Link href={`/reports?month=${h.month}`}>{h.label}</Link>
            </Button>
          ))}
        </div>
      </Section>
    </div>
  );
}
