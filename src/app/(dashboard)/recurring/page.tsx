/**
 * Recurring page: subscriptions and bills detected from 2 years of ledger history. Shows a KPI strip,
 * charges due in the next 14 days, the active series by monthly cost with price-increase badges, and
 * series that stopped charging. The owner marks a subscription cancelled from its row; it moves to Stopped at
 * once, and a charge after the cancel date keeps it active with a warning.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { addDays, dayDiff, detectRecurring, HISTORY_DAYS, merchantHref, type Series } from "@/lib/analytics/recurring";
import { loadLedger } from "@/lib/analytics/ledger";
import { isoDate, money, moneyCompact, shortDate } from "@/lib/format";
import { Amount } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Section } from "@/components/section";
import { CancelButton } from "./cancel-button";

export const dynamic = "force-dynamic";
export const metadata = { title: "Recurring" };

const UPCOMING_DAYS = 14;

/** Links a merchant name to the transactions behind it. */
function Merchant({ s }: { s: Series }) {
  return <Link href={merchantHref(s.merchant)} className="hover:underline underline-offset-2">{s.merchant}</Link>;
}

/** Loads 2 years of ledger rows and the owner's cancels, detects recurring series, and renders the KPIs and tables. */
export default async function RecurringPage() {
  const { supabase } = await requireOwner();
  const today = isoDate();
  const [rows, { data: cancels, error }] = await Promise.all([
    loadLedger(supabase, addDays(today, -HISTORY_DAYS)),
    supabase.from("recurring_cancels").select("merchant_norm, cancelled_on"),
  ]);
  if (error) throw error;
  const all = detectRecurring(rows, today, new Map((cancels ?? []).map((c) => [c.merchant_norm, c.cancelled_on])));
  const active = all.filter((s) => !s.stopped);
  const stopped = all.filter((s) => s.stopped).sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  const creeps = active.filter((s) => s.creep);
  const upcoming = active
    .filter((s) => s.next >= today && s.next <= addDays(today, UPCOMING_DAYS))
    .sort((a, b) => a.next.localeCompare(b.next));
  const monthly = active.reduce((t, s) => t + s.monthly, 0);

  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold tracking-tight">Recurring</h1>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile label="Monthly recurring" value={moneyCompact(monthly)} sub={`${money(monthly * 12)} a year`} />
        <KpiTile label="Active series" value={active.length} sub={`${stopped.length} stopped`} />
        <KpiTile
          label="Price increases" value={creeps.length}
          sub={creeps.length ? creeps.slice(0, 2).map((s, i) => (
            <span key={s.merchant}>{i ? ", " : ""}<Merchant s={s} /></span>
          )) : "none lately"}
        />
        <KpiTile
          label="Due in 14 days" value={upcoming.length}
          sub={upcoming.length ? `${money(upcoming.reduce((t, s) => t + s.lastAmount, 0))} expected` : "nothing due"}
        />
      </section>

      <Section
        title="Upcoming, next 14 days" hint="from each series' usual cadence"
        empty={upcoming.length === 0 && "Nothing expected in the next 14 days."}
      >
        <ul className="divide-y divide-border">
          {upcoming.map((s) => (
            <li key={s.merchant} className="flex items-center justify-between gap-3 px-4 py-2">
              <div className="min-w-0">
                <p className="text-sm truncate"><Merchant s={s} /></p>
                <p className="text-xs text-muted-foreground">
                  {shortDate(s.next)} · in {dayDiff(today, s.next)} days · {s.cadence}
                </p>
              </div>
              <Amount value={-s.lastAmount} className="text-sm" />
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Active" hint="by monthly cost" empty={active.length === 0 && "No recurring charges found yet."}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Merchant</TableHead>
              <TableHead>Cadence</TableHead>
              <TableHead className="text-right">Last</TableHead>
              <TableHead>Next</TableHead>
              <TableHead className="text-right">Per month</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {active.map((s) => (
              <TableRow key={s.merchant}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <span className="truncate"><Merchant s={s} /></span>
                    {s.creep ? (
                      <Badge variant="outline" className="text-down">
                        Price up from {money(s.prior)}
                      </Badge>
                    ) : null}
                    {s.chargedAfterCancel && s.cancelledOn ? (
                      <Badge variant="outline" className="text-down">
                        Charged after you cancelled {shortDate(s.cancelledOn)}
                      </Badge>
                    ) : s.sub ? <Badge variant="secondary">Subscription, review</Badge> : null}
                    <span className="ml-auto">
                      <CancelButton merchant={s.merchant} undo={s.chargedAfterCancel} />
                    </span>
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">{s.cadence}</TableCell>
                <TableCell className="text-right"><Amount value={-s.lastAmount} /></TableCell>
                <TableCell className="tabular-nums">{shortDate(s.next)}</TableCell>
                <TableCell className="text-right"><Amount value={-s.monthly} /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section
        title="Stopped" hint="cancelled, or last charge older than 1.5 cadences"
        empty={stopped.length === 0 && "Nothing has stopped charging."}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Merchant</TableHead>
              <TableHead>Cadence</TableHead>
              <TableHead>Last charge</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {stopped.map((s) => (
              <TableRow key={s.merchant}>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <span className="truncate"><Merchant s={s} /></span>
                    {s.cancelledOn ? (
                      <>
                        <Badge variant="secondary">Cancelled {shortDate(s.cancelledOn)}</Badge>
                        <CancelButton merchant={s.merchant} undo />
                      </>
                    ) : null}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">{s.cadence}</TableCell>
                <TableCell className="tabular-nums">{shortDate(s.lastDate)}</TableCell>
                <TableCell className="text-right"><Amount value={-s.lastAmount} /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
    </div>
  );
}
