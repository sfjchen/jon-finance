/**
 * Home: net worth with its 30-day change and trend (the whole hero opens Net worth), the latest month's spending,
 * income and net against the month before, the review queue, 6 months of income and spending bars (each opens
 * that month's cash flow), the "Anything look off?" findings and the most recent transactions. The findings scan
 * 400 days of ledger, so they stream in after the rest of the page.
 */
import { Suspense } from "react";
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { addDays } from "@/lib/analytics/recurring";
import { findLookOffs } from "@/lib/analytics/checks";
import { loadLedger } from "@/lib/analytics/ledger";
import { changeSince } from "@/lib/analytics/net-worth";
import { itemHealth } from "@/lib/item-health";
import { isoDate, money, moneyCompact, monthLabel, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Amount, Delta } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Sparkline } from "@/components/sparkline";
import { CategoryBadge } from "@/components/category-badge";
import { LookOffCard } from "@/components/look-off-card";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export const dynamic = "force-dynamic";

/** Loads 400 days of ledger and bank health and renders the "Anything look off?" card. */
async function LookOffs({ supabase, today }: { supabase: Awaited<ReturnType<typeof requireOwner>>["supabase"];
  today: string }) {
  const [{ data: items }, ledger] = await Promise.all([
    supabase.from("plaid_items")
      .select("institution_name, status, error_code, error_message, consent_expires_at, last_synced_at"),
    loadLedger(supabase, addDays(today, -400)),
  ]);
  const unhealthy = (items ?? []).filter((i) => itemHealth(i)).map((i) => i.institution_name ?? "A bank");
  return <LookOffCard findings={findLookOffs(ledger, today)} max={4} unhealthy={unhealthy} />;
}

/** Loads balances, net-worth history, monthly totals, the review count and recent rows in parallel. */
export default async function HomePage() {
  const { supabase } = await requireOwner();
  const today = isoDate();
  const [{ data: accounts }, { data: nw }, { data: months }, { count: reviewCount }, { data: recent }] =
    await Promise.all([
      supabase.from("accounts").select("kind, current_balance").eq("is_active", true).eq("include_in_net_worth", true),
      supabase.from("v_net_worth_daily").select("as_of, net_worth").order("as_of", { ascending: false }).limit(400),
      supabase.from("v_monthly_cash_flow").select("month, income, spending").order("month", { ascending: false })
        .limit(7),
      supabase.from("transactions").select("id", { count: "exact", head: true }).eq("needs_review", true),
      supabase.from("v_ledger")
        .select("id, posted_date, merchant_norm, amount, category_name, category_color")
        .order("posted_date", { ascending: false }).limit(5),
    ]);

  const sum = (kinds: string[]) => (accounts ?? []).filter((a) => kinds.includes(a.kind))
    .reduce((s, a) => s + Number(a.current_balance ?? 0), 0);
  const cash = sum(["depository"]);
  const invested = sum(["investment"]);
  const owed = sum(["credit", "loan"]);
  const netWorth = sum(["depository", "investment", "other"]) - owed;
  const hist = (nw ?? []).map((r) => ({ as_of: String(r.as_of), net: Number(r.net_worth ?? 0) })).reverse();
  const nwDelta = changeSince(hist, netWorth, today, 30);

  const sorted = [...(months ?? [])].reverse().map((m) => ({
    month: String(m.month).slice(0, 7), income: Number(m.income ?? 0), spending: Number(m.spending ?? 0),
  }));
  const cur = sorted.at(-1);
  const prev = sorted.at(-2);
  const maxBar = Math.max(1, ...sorted.slice(-6).map((m) => Math.max(m.income, m.spending)));
  const curLabel = cur ? monthLabel(cur.month) : "this month";
  const vsPrev = (a: number, b: number | undefined) => (b === undefined ? undefined
    : a === b ? `same as ${monthLabel(prev!.month)}`
    : `${moneyCompact(Math.abs(a - b))} ${a > b ? "more" : "less"} than ${monthLabel(prev!.month)}`);

  return (
    <div className="space-y-4">
      <Link
        href="/net-worth"
        className={"group -mx-3 flex flex-col gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-card " +
          "md:flex-row md:items-end md:justify-between"}
      >
        <div>
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Net worth</p>
          <p className="mt-1 text-4xl font-semibold tabular-nums tracking-tight">{money(netWorth)}</p>
          {nwDelta !== null ? (
            <p className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
              <Delta value={nwDelta} /> <span>past 30 days</span>
            </p>
          ) : null}
        </div>
        <div className="flex items-center gap-4">
          <Sparkline points={hist.length > 1 ? hist.map((p) => p.net) : [netWorth, netWorth]} width={200} height={48} />
          <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 text-xs tabular-nums">
            {([["Cash", cash], ["Invested", invested], ["Owed", owed]] as const).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-muted-foreground">{k}</dt>
                <dd className="text-right">{moneyCompact(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      </Link>

      {sorted.length === 0 && (recent ?? []).length === 0 ? (
        <Card className="p-6 shadow-none">
          <h2 className="font-medium">No data yet</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Link your first account to start syncing transactions, balances and holdings.
          </p>
          <Button asChild className="mt-4"><Link href="/accounts">Go to Accounts</Link></Button>
        </Card>
      ) : null}

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label={`Spent in ${curLabel}`} value={moneyCompact(cur?.spending ?? 0)}
          sub={cur ? vsPrev(cur.spending, prev?.spending) : undefined}
        />
        <KpiTile
          label={`Income in ${curLabel}`} value={moneyCompact(cur?.income ?? 0)}
          sub={cur ? vsPrev(cur.income, prev?.income) : undefined}
        />
        <KpiTile
          label="Net cash flow" value={<Amount value={(cur?.income ?? 0) - (cur?.spending ?? 0)} />}
          sub="income minus spending"
        />
        <Link
          href="/transactions?review=1" className="rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <KpiTile
            label="To review" value={reviewCount ?? 0} className="h-full transition-colors hover:border-foreground/20"
            sub={reviewCount ? "uncategorized or flagged · open queue" : "all caught up"}
          />
        </Link>
      </section>

      <section className="grid gap-4 lg:grid-cols-3">
        <Card className="gap-0 p-4 shadow-none">
          <h2 className="text-sm font-medium">Cash flow</h2>
          <p className="mt-0.5 flex items-center gap-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-up" />income</span>
            <span className="flex items-center gap-1"><span className="size-2 rounded-sm bg-primary" />spending</span>
          </p>
          <div className="mt-4 grid h-40 grid-cols-6 items-end gap-1">
            {sorted.slice(-6).map((m) => (
              <Link
                key={m.month} href={`/cash-flow?month=${m.month}`}
                title={`${monthLabel(m.month)}: income ${money(m.income)}, spending ${money(m.spending)}`}
                className={"group/bar flex h-full flex-col items-center justify-end gap-1 rounded-md pt-1 " +
                  "hover:bg-muted/60"}
              >
                <span className="flex h-full w-full items-end justify-center gap-1">
                  {[[m.income, "bg-up"], [m.spending, "bg-primary"]].map(([v, c]) => (
                    <span
                      key={c as string} className={cn("w-3 rounded-sm motion-safe:animate-grow", c)}
                      style={{ height: `${((v as number) / maxBar) * 100}%` }}
                    />
                  ))}
                </span>
                <span className="text-[10px] text-muted-foreground group-hover/bar:text-foreground">
                  {monthLabel(m.month)}
                </span>
              </Link>
            ))}
            {sorted.length === 0 ? (
              <p className="col-span-6 self-center text-center text-sm text-muted-foreground">No months yet.</p>
            ) : null}
          </div>
        </Card>

        <Suspense fallback={<Skeleton className="h-64 rounded-xl" />}>
          <LookOffs supabase={supabase} today={today} />
        </Suspense>

        <Card className="gap-0 p-4 shadow-none">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium">Recent</h2>
            <Link href="/transactions" className="text-xs text-muted-foreground hover:text-foreground">all →</Link>
          </div>
          <ul className="mt-3 divide-y divide-border">
            {(recent ?? []).map((t) => (
              <li key={t.id}>
                <Link
                  href={`/transactions?merchant=${encodeURIComponent(String(t.merchant_norm))}`}
                  className="-mx-2 flex items-center justify-between gap-3 rounded-md px-2 py-2 hover:bg-muted/50"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{t.merchant_norm}</span>
                    <span className="flex min-w-0 items-center gap-2 overflow-hidden text-xs text-muted-foreground">
                      <span className="shrink-0">{shortDate(String(t.posted_date))}</span>
                      <CategoryBadge name={t.category_name} color={t.category_color} />
                    </span>
                  </span>
                  <Amount value={t.amount} className="shrink-0 text-sm" />
                </Link>
              </li>
            ))}
            {(recent ?? []).length === 0 ? (
              <li className="py-6 text-center text-sm text-muted-foreground">Nothing yet.</li>
            ) : null}
          </ul>
        </Card>
      </section>
    </div>
  );
}
