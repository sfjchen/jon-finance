/**
 * Recurring page: subscriptions and bills detected from 2 years of ledger history. Shows a KPI strip (monthly
 * cost, what is due in 30 days, what cancelling saves, price increases), the next 30 days as a strip of chips,
 * the active series by monthly cost with each one's cadence, last and next charge, yearly cost and lifetime total,
 * and series that stopped. The owner marks a subscription cancelled from its row; it moves to Stopped at once,
 * and a charge after the cancel date keeps it active with a warning.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { addDays, dayDiff, detectRecurring, HISTORY_DAYS, merchantHref, type Series } from "@/lib/analytics/recurring";
import { loadLedger } from "@/lib/analytics/ledger";
import { loadCancels } from "@/lib/load";
import { isoDate, longMonth, money, moneyCompact, monthLabel, shortDate } from "@/lib/format";
import { Amount } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { Section } from "@/components/section";
import { CancelButton } from "./cancel-button";

export const dynamic = "force-dynamic";
export const metadata = { title: "Recurring" };

const UPCOMING_DAYS = 30;
/** Charges due this soon are bold in the Next column. */
const SOON_DAYS = 7;

/** Writes when the owner cancelled: "Nov 25", or "Jun 2026" when known only to the month. */
function cancelDate(s: Series): string {
  return s.cancelApprox ? longMonth(s.cancelledOn!) : shortDate(s.cancelledOn!);
}

/** The series' stored cancel for the cancel editor, or undefined when it was never cancelled. */
const cancelOf = (s: Series) => (s.cancelledOn ? { on: s.cancelledOn, approx: s.cancelApprox } : undefined);

/** Links a merchant name to the transactions behind it. */
function Merchant({ s }: { s: Series }) {
  return <Link href={merchantHref(s.merchant)} className="hover:underline underline-offset-2">{s.merchant}</Link>;
}

/** Renders the merchant link with its category and price, subscription or cancel badges under it. */
function MerchantCell({ s }: { s: Series }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5">
        <span className="truncate font-medium"><Merchant s={s} /></span>
        {s.chargedAfterCancel && s.cancelledOn ? (
          <Badge variant="outline" className="text-down">Charged after you cancelled {cancelDate(s)}</Badge>
        ) : null}
        {s.creep ? <Badge variant="outline" className="text-down">Up from {money(s.prior)}</Badge> : null}
        {s.cancelledOn && !s.chargedAfterCancel ? (
          <Badge variant="secondary">Cancelled {cancelDate(s)}</Badge>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground truncate">
        {s.categoryName ?? "Uncategorized"}{s.sub && !s.cancelledOn ? " · subscription" : ""}
      </p>
    </div>
  );
}

/** Renders the lifetime total and since when, e.g. "$215.88 · 12× since Dec 24". */
function Paid({ s }: { s: Series }) {
  return (
    <div className="text-right">
      <Amount value={-s.total} />
      <p className="text-xs text-muted-foreground tabular-nums">{s.count}× since {monthLabel(s.firstDate)}</p>
    </div>
  );
}

/** Loads 2 years of ledger rows and the owner's cancels, detects recurring series, and renders the KPIs and tables. */
export default async function RecurringPage() {
  const { supabase } = await requireOwner();
  const today = isoDate();
  const [rows, cancels] = await Promise.all([
    loadLedger(supabase, addDays(today, -HISTORY_DAYS)), loadCancels(supabase),
  ]);
  const all = detectRecurring(rows, today, cancels);
  const active = all.filter((s) => !s.stopped);
  const stopped = all.filter((s) => s.stopped).sort((a, b) => b.lastDate.localeCompare(a.lastDate));
  const cancelled = stopped.filter((s) => s.cancelledOn);
  const creeps = active.filter((s) => s.creep);
  const upcoming = active
    .filter((s) => s.next >= today && s.next <= addDays(today, UPCOMING_DAYS))
    .sort((a, b) => a.next.localeCompare(b.next));
  const monthly = active.reduce((t, s) => t + s.monthly, 0);
  const saved = cancelled.reduce((t, s) => t + s.monthly * 12, 0);
  const subs = active.filter((s) => s.sub).length;

  return (
    <div className="space-y-5">
      <div className="flex items-baseline justify-between gap-3">
        <h1 className="text-lg font-semibold tracking-tight">Recurring</h1>
        <p className="text-xs text-muted-foreground">
          detected from 2 years of charges · mark one cancelled when you cancel it
        </p>
      </div>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label="Monthly recurring" value={moneyCompact(monthly)}
          sub={`${money(monthly * 12)} a year · ${active.length} active, ${subs} subscription${subs === 1 ? "" : "s"}`}
        />
        <KpiTile
          label={`Due in ${UPCOMING_DAYS} days`} value={moneyCompact(upcoming.reduce((t, s) => t + s.lastAmount, 0))}
          sub={upcoming.length ? upcoming.slice(0, 2).map((s, i) => (
            <span key={s.merchant}>{i ? ", " : ""}<Merchant s={s} /> {shortDate(s.next)}</span>
          )) : "nothing due"}
        />
        <KpiTile
          label="Saved by cancelling" value={`${moneyCompact(saved)}/yr`}
          sub={cancelled.length ? `${cancelled.length} cancelled` : "nothing cancelled yet"}
        />
        <KpiTile
          label="Price increases" value={creeps.length}
          sub={creeps.length ? creeps.slice(0, 2).map((s, i) => (
            <span key={s.merchant}>{i ? ", " : ""}<Merchant s={s} /></span>
          )) : "none lately"}
        />
      </section>

      {upcoming.length ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-muted-foreground mr-1">Next {UPCOMING_DAYS} days</span>
          {upcoming.map((s) => (
            <Link
              key={s.merchant} href={merchantHref(s.merchant)}
              className="rounded-md border px-2 py-1 tabular-nums hover:bg-muted"
              title={`${s.cadence}, expected from its usual cadence`}
            >
              {shortDate(s.next)} · {s.merchant} · {money(s.lastAmount)}
            </Link>
          ))}
        </div>
      ) : null}

      <Section title="Active" hint="by monthly cost" empty={active.length === 0 && "No recurring charges found yet."}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Merchant</TableHead>
              <TableHead className="hidden sm:table-cell">Cadence</TableHead>
              <TableHead className="text-right">Last</TableHead>
              <TableHead>Next</TableHead>
              <TableHead className="text-right">Per month</TableHead>
              <TableHead className="hidden md:table-cell text-right">Per year</TableHead>
              <TableHead className="hidden md:table-cell text-right">Paid so far</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {active.map((s) => {
              const due = dayDiff(today, s.next);
              return (
                <TableRow key={s.merchant}>
                  <TableCell className="max-w-[280px]"><MerchantCell s={s} /></TableCell>
                  <TableCell className="hidden sm:table-cell text-muted-foreground">{s.cadence}</TableCell>
                  <TableCell className="text-right">
                    <Amount value={-s.lastAmount} />
                    <p className="text-xs text-muted-foreground tabular-nums">{shortDate(s.lastDate)}</p>
                  </TableCell>
                  <TableCell className={cn("tabular-nums", due >= 0 && due <= SOON_DAYS && "font-semibold")}>
                    {shortDate(s.next)}
                    <p className="text-xs text-muted-foreground font-normal">
                      {due < 0 ? `${-due}d late` : due === 0 ? "today" : `in ${due}d`}
                    </p>
                  </TableCell>
                  <TableCell className="text-right"><Amount value={-s.monthly} /></TableCell>
                  <TableCell className="hidden md:table-cell text-right"><Amount value={-s.monthly * 12} /></TableCell>
                  <TableCell className="hidden md:table-cell"><Paid s={s} /></TableCell>
                  <TableCell><CancelButton merchant={s.merchant} cancelled={cancelOf(s)} /></TableCell>
                </TableRow>
              );
            })}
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
              <TableHead className="hidden sm:table-cell">Cadence</TableHead>
              <TableHead className="text-right">Last charge</TableHead>
              <TableHead className="text-right">Saves a year</TableHead>
              <TableHead className="hidden md:table-cell text-right">Paid in all</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {stopped.map((s) => (
              <TableRow key={s.merchant} className={cn(!s.cancelledOn && "text-muted-foreground")}>
                <TableCell className="max-w-[280px]"><MerchantCell s={s} /></TableCell>
                <TableCell className="hidden sm:table-cell text-muted-foreground">{s.cadence}</TableCell>
                <TableCell className="text-right">
                  <Amount value={-s.lastAmount} />
                  <p className="text-xs text-muted-foreground tabular-nums">{shortDate(s.lastDate)}</p>
                </TableCell>
                <TableCell className="text-right tabular-nums">{s.cancelledOn ? money(s.monthly * 12) : "—"}</TableCell>
                <TableCell className="hidden md:table-cell"><Paid s={s} /></TableCell>
                <TableCell>{s.cancelledOn ? <CancelButton merchant={s.merchant} cancelled={cancelOf(s)} /> : null}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>
    </div>
  );
}
