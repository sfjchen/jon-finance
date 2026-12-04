/**
 * Net worth page: current net worth with 30-day and 12-month change, the history chart from
 * `v_net_worth_daily`, cash vs invested vs owed, emergency-fund months and the per-account breakdown.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { isoDate, money, moneyCompact, percentDelta, shortDate } from "@/lib/format";
import { pageAll } from "@/lib/load";
import { loadLedger } from "@/lib/analytics/ledger";
import {
  breakdown, buckets, changeSince, emergencyMonths, essentialMonthly, rebuildHistory, shiftDays, type HistPoint,
  type NwPoint,
} from "@/lib/analytics/net-worth";
import { Delta } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { NetWorthChart } from "./net-worth-chart";

export const dynamic = "force-dynamic";
export const metadata = { title: "Net worth" };

const KIND_LABELS = {
  depository: "Cash", investment: "Investment", credit: "Credit card", loan: "Loan", other: "Other",
} as const;

/** Loads accounts, the daily series and 4 months of ledger rows, then renders the page. */
export default async function NetWorthPage() {
  const { supabase } = await requireOwner();
  const today = isoDate();
  const [accounts, hist, snaps, flows, ledger] = await Promise.all([
    supabase.from("accounts")
      .select("id, name, institution_name, kind, current_balance")
      .eq("is_active", true).eq("include_in_net_worth", true),
    pageAll((from, to) => supabase.from("v_net_worth_daily")
      .select("as_of, assets, liabilities, net_worth").order("as_of", { ascending: true }).range(from, to)),
    pageAll((from, to) => supabase.from("balance_snapshots")
      .select("account_id, as_of, current").order("as_of", { ascending: true }).order("id").range(from, to)),
    pageAll((from, to) => supabase.from("transactions")
      .select("account_id, posted_date, amount")
      .eq("pending", false).is("superseded_by", null)
      .order("posted_date", { ascending: true }).order("id").range(from, to)),
    loadLedger(supabase, shiftDays(today, -125)),
  ]);
  const accts = accounts.data ?? [];
  if (accts.length === 0) {
    return (
      <Card className="p-6 shadow-none">
        <h1 className="font-medium">No accounts linked yet</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Net worth, history and emergency-fund months appear once an account is linked and synced.
        </p>
        <Button asChild className="mt-4"><Link href="/accounts">Go to Accounts</Link></Button>
      </Card>
    );
  }

  const series: NwPoint[] = hist.map((r) => ({
    as_of: String(r.as_of), assets: Number(r.assets ?? 0), liabilities: Number(r.liabilities ?? 0),
    net: Number(r.net_worth ?? 0),
  }));
  const nw = accts.map((a) => ({
    ...a, current_balance: a.current_balance === null ? null : Number(a.current_balance),
  }));
  const rebuilt = rebuildHistory(
    nw.map((a) => ({
      kind: a.kind, current_balance: a.current_balance,
      snaps: snaps.filter((s) => s.account_id === a.id).map((s) => ({
        as_of: String(s.as_of), current: s.current === null ? null : Number(s.current),
      })),
      flows: flows.filter((f) => f.account_id === a.id).map((f) => ({
        posted_date: String(f.posted_date), amount: Number(f.amount),
      })),
    })),
    today, series[0]?.as_of ?? shiftDays(today, 1),
  );
  const chartSeries: HistPoint[] = [...rebuilt, ...series.map((p) => ({ ...p, real: true }))];
  const rows = breakdown(nw);
  const b = buckets(nw);
  const d30 = changeSince(series, b.net, today, 30);
  const d365 = changeSince(series, b.net, today, 365);
  const base365 = d365 === null ? null : b.net - d365;
  const ess = essentialMonthly(ledger, today);
  const months = emergencyMonths(b.cash, ess.avg);

  return (
    <div className="space-y-6">
      <section>
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">Net worth</p>
        <p className="text-4xl font-semibold tracking-tight tabular-nums mt-1">{money(b.net)}</p>
        <p className="text-sm text-muted-foreground mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
          {d30 === null ? (
            <span>
              Changes appear 30 days after full history starts{series[0] ? ` (${shortDate(series[0].as_of)})` : ""}
            </span>
          ) : <span className="flex items-center gap-2"><Delta value={d30} /> past 30 days</span>}
          {d365 === null ? null : (
            <span className="flex items-center gap-2">
              <Delta value={d365} /> past 12 months
              {base365 !== null && base365 > 0 ? <span>({percentDelta(d365 / base365)})</span> : null}
            </span>
          )}
        </p>
      </section>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile label="Cash" value={moneyCompact(b.cash)} sub="checking and savings" />
        <KpiTile label="Invested" value={moneyCompact(b.invested)} sub="brokerage and retirement" />
        <KpiTile label="Owed" value={moneyCompact(b.owed)} sub="cards and loans" />
        <KpiTile
          label="Emergency fund"
          value={months === null ? "—" : `${months.toFixed(1)} mo`}
          sub={months === null ? "no essential spend in the window" : `${moneyCompact(ess.avg)}/mo essential spend`}
        />
      </section>

      <Card className="p-0 gap-0 shadow-none overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-medium">History</h2>
          <span className="text-xs text-muted-foreground">
            {rebuilt.length > 0 ? "dashed: cash and cards only, rebuilt from transactions" : "daily balances"}
          </span>
        </div>
        <NetWorthChart series={chartSeries} />
      </Card>

      <Card className="p-0 gap-0 shadow-none overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-medium">By account</h2>
          <span className="text-xs text-muted-foreground">share of assets, or of what is owed</span>
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead>Institution</TableHead>
              <TableHead>Kind</TableHead>
              <TableHead className="text-right">Balance</TableHead>
              <TableHead className="text-right">Share</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id}>
                <TableCell className="font-medium">{r.name}</TableCell>
                <TableCell className="text-muted-foreground">{r.institution}</TableCell>
                <TableCell className="text-muted-foreground">{KIND_LABELS[r.kind]}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {r.debt ? `−${money(r.balance)}` : money(r.balance)}
                </TableCell>
                <TableCell className="text-right tabular-nums text-muted-foreground">
                  {(r.share * 100).toFixed(1)}%
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      <p className="text-xs text-muted-foreground">
        Emergency fund = cash / average monthly essential spend (expense rows in the need bucket, net of
        reimbursements) over the 3 full months before this one. Balances come from the latest sync.
      </p>
    </div>
  );
}
