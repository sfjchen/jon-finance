/**
 * Cash flow page, one month at a time ([ and ] switch months): KPI strip, the on-demand written summary, category
 * breakdown against last month and the 3-month average with "running high" flags, 12-month trend, the 50/30/20
 * split, top merchants and the largest purchases. Everything sums `v_ledger.net_amount`, and each amount links to
 * the transactions behind it. The old Reports page redirects here.
 */
import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { requireOwner } from "@/lib/auth";
import { loadLedger } from "@/lib/analytics/ledger";
import {
  breakdown, fiftyThirtyTwenty, largest, monthTotals, shiftMonth, trend, type CatLine,
} from "@/lib/analytics/cash-flow";
import { buildMonthFacts, factsToPrompt, hashText, monthName } from "@/lib/analytics/report";
import { isoDate, money, moneyCompact, moneyDelta, monthLabel, percentDelta, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Amount } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { MonthKeys } from "@/components/month-keys";
import { Section } from "@/components/section";
import { TrendChart } from "./trend-chart";
import { WriteButton } from "./write-button";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cash flow" };

/** Returns the current month as YYYY-MM. */
function thisMonth(): string {
  return isoDate().slice(0, 7);
}

/** Returns the link to the transactions of `month`, narrowed to `category` when given. */
function txnHref(month: string, category?: string | null, merchant?: string, kind?: "income" | "expense"): string {
  const p = new URLSearchParams({ month });
  if (kind) p.set("kind", kind);
  if (category !== undefined) p.set("category", category ?? "none");
  if (merchant) p.set("merchant", merchant);
  return `/transactions?${p}`;
}

const ROW = "grid grid-cols-[1fr_5.5rem] sm:grid-cols-[1fr_6rem_8rem_9rem] lg:grid-cols-[1fr_6rem_8rem_8rem_9rem] " +
  "items-center gap-3 px-4 py-2 text-sm";
const NAV = "inline-flex size-7 items-center justify-center rounded-md border border-border hover:bg-muted/60";

/** Returns a share clamped to 0-100 for a bar width. */
function pctWidth(share: number): number {
  return Math.max(0, Math.min(1, share)) * 100;
}

/**
 * Shows one category line: name, linked amount, a share bar in the category's color, the change against last
 * month (`vsPrev`, wide screens) and against the 3-month average, flagged when it runs high.
 */
function CatRow({ l, month, vsPrev, child }: { l: CatLine; month: string; vsPrev?: number; child?: boolean }) {
  return (
    <div className={cn(ROW, child && "pl-10")}>
      <span className="flex items-center gap-2 min-w-0">
        <span className="size-2 rounded-full shrink-0" style={{ backgroundColor: l.color ?? "#BBBBBB" }} />
        <span className="truncate">{l.name}</span>
        {l.flag ? <span className="shrink-0 text-[11px] font-medium text-warn">▲ high</span> : null}
      </span>
      <Link href={txnHref(month, l.id)} className="text-right tabular-nums hover:underline">{money(l.amount)}</Link>
      <span className="hidden sm:block h-1.5 rounded-full bg-muted overflow-hidden">
        <span
          className="block h-full rounded-full opacity-80 motion-safe:animate-rise"
          style={{ width: `${pctWidth(l.share)}%`, backgroundColor: l.color ?? "var(--muted-foreground)" }}
        />
      </span>
      <span className="hidden lg:block text-right text-xs tabular-nums text-muted-foreground">
        {vsPrev === undefined ? "" : `${moneyDelta(vsPrev)} vs last mo`}
      </span>
      <span
        className={cn("hidden sm:block text-right text-xs tabular-nums",
          l.flag ? "text-warn" : "text-muted-foreground")}
      >
        {l.pct === null ? (l.amount > 0 ? "new" : "-") : percentDelta(l.pct)} vs {moneyCompact(l.avg3)} avg
      </span>
    </div>
  );
}

/** Loads 13 months of ledger rows ending at the selected month and renders every section. */
export default async function CashFlowPage({ searchParams }: PageProps<"/cash-flow">) {
  const params = await searchParams;
  const raw = Array.isArray(params.month) ? params.month[0] : params.month;
  const now = thisMonth();
  const picked = /^\d{4}-(0[1-9]|1[0-2])$/.test(raw ?? "") ? (raw as string) : null;
  const { supabase } = await requireOwner();
  const rows = await loadLedger(supabase, `${shiftMonth(picked ?? now, -13)}-01`);
  // In a month's first days nothing has posted yet, so the page opens on last month instead of zeros.
  const month = picked ?? (rows.some((r) => r.posted_date.startsWith(now)) ? now : shiftMonth(now, -1));

  const tot = monthTotals(rows, month);
  const { lines, total } = breakdown(rows, month);
  const tr = trend(rows, month);
  const { income, buckets, other } = fiftyThirtyTwenty(rows, month);
  const top = largest(rows, month);
  const next = shiftMonth(month, 1);
  const prevMonth = shiftMonth(month, -1);
  const facts = buildMonthFacts(rows, month);
  const vsPrev = new Map(facts.categories.map((c) => [c.id, c.vsPrev]));
  const { data: cached } = await supabase.from("analytics_cache").select("key, payload, computed_at")
    .like("key", "report:%").order("key", { ascending: false });
  const row = cached?.find((c) => c.key === `report:${month}`);
  const p = row?.payload as { text?: string; model?: string; facts_hash?: string } | undefined;
  const bullets = p?.text?.split("\n").map((l) => l.replace(/^\s*[-*•]\s*/, "").trim()).filter(Boolean) ?? [];
  const stale = !!p?.text && p.facts_hash !== hashText(factsToPrompt(facts));
  const earlier = (cached ?? []).map((c) => c.key.slice("report:".length)).filter((m) => m !== month);

  return (
    <div className="space-y-6">
      <MonthKeys
        prev={`/cash-flow?month=${prevMonth}`} next={next > now ? null : `/cash-flow?month=${next}`}
        today={month === now ? null : `/cash-flow?month=${now}`}
      />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Cash flow</h1>
          <p className="text-sm text-muted-foreground">
            Net of refunds and reimbursements. Click any number for its rows.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {month === now ? null : (
            <Link
              href={`/cash-flow?month=${now}`} className="text-xs text-muted-foreground hover:text-foreground"
              title="This month (t)"
            >
              This month
            </Link>
          )}
          <Link
            href={`/cash-flow?month=${prevMonth}`} className={NAV}
            aria-label="Previous month" title="Previous month ([)"
          >
            <ChevronLeft className="size-4" />
          </Link>
          <span className="w-20 text-center text-sm tabular-nums">{monthLabel(`${month}-01`)}</span>
          {next > now ? <span className={`${NAV} opacity-40`}><ChevronRight className="size-4" /></span> : (
            <Link href={`/cash-flow?month=${next}`} className={NAV} aria-label="Next month" title="Next month (])">
              <ChevronRight className="size-4" />
            </Link>
          )}
        </div>
      </div>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label="Income" sub={tot.income > 0 ? "positive income rows" : "no paycheck or other income"}
          value={<Link href={txnHref(month, undefined, undefined, "income")} className="hover:underline">
            {money(tot.income)}
          </Link>}
        />
        <KpiTile
          label="Spending"
          sub={facts.reimbursed > 0 ? `${money(facts.reimbursed)} paid back by friends` : "net of refunds"}
          value={<Link href={txnHref(month, undefined, undefined, "expense")} className="hover:underline">
            {money(tot.spending)}
          </Link>}
        />
        <KpiTile label="Net" value={<Amount value={tot.net} className="text-xl" />} sub="income - spending" />
        <KpiTile
          label="Savings rate" sub={tot.rate !== null && tot.rate < -1 ? "spent over 2x income" : "net / income"}
          value={tot.rate === null || tot.rate < -1 ? "-" : `${(tot.rate * 100).toFixed(1)}%`}
        />
      </section>

      {tot.income === 0 && facts.txnCount > 0 ? (
        <p className="text-sm text-muted-foreground">
          No income posted in {monthName(month)}: no paycheck, stipend or other income row.
          {tot.otherIn > 0 ? (
            <>
              {" "}
              <Link href={txnHref(month, "TRANSFER_IN")} className="tabular-nums hover:underline">
                {money(tot.otherIn)}
              </Link>{" "}
              arrived as transfers in, deposits or repayments from people, which do not count as income.
            </>
          ) : null}
        </p>
      ) : null}

      <Section
        title="Summary"
        hint={row && p?.text ? `${p.model ?? ""} · written ${shortDate(row.computed_at)}` :
            "written only when you ask"}
      >
        <div className="space-y-3 px-4 py-3">
          {bullets.length ? (
            <ul className="list-disc space-y-1 pl-5 text-sm">{bullets.map((b) => <li key={b}>{b}</li>)}</ul>
          ) : <p className="text-sm text-muted-foreground">
            Not written for {monthName(month)} yet. Write summary turns this month&apos;s numbers into a few lines.
          </p>}
          <div className="flex flex-wrap items-center gap-3">
            {facts.txnCount > 0 ? <WriteButton month={month} again={bullets.length > 0} /> : null}
            {stale ? <span className="text-xs text-warn">Numbers changed since this was written</span> : null}
            {earlier.length ? (
              <span className="text-xs text-muted-foreground">
                Earlier:{" "}
                {earlier.slice(0, 6).map((m, i) => (
                  <span key={m}>
                    {i ? " · " : ""}
                    <Link href={`/cash-flow?month=${m}`} className="hover:text-foreground hover:underline">
                      {monthLabel(`${m}-01`)}
                    </Link>
                  </span>
                ))}
              </span>
            ) : null}
          </div>
        </div>
      </Section>

      <Section title="Categories" hint="▲ high = over 25% and $25 above the 3-month average">
        {lines.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">No spending this month.</p> : (
          <div className="divide-y divide-border">
            {lines.filter((l) => l.amount > 0.005).map((l) => l.kids.length ? (
              <details key={l.id ?? "none"} className="group">
                <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden hover:bg-muted/40">
                  <CatRow l={l} month={month} vsPrev={vsPrev.get(l.id)} />
                </summary>
                <div className="bg-muted/20 divide-y divide-border/60">
                  {l.kids.map((k) => <CatRow key={k.id ?? "none"} l={k} month={month} child />)}
                </div>
              </details>
            ) : <CatRow key={l.id ?? "none"} l={l} month={month} vsPrev={vsPrev.get(l.id)} />)}
            <div className="flex justify-between px-4 py-2 text-sm font-medium">
              <span>Total</span><span className="tabular-nums">{money(total)}</span>
            </div>
          </div>
        )}
      </Section>

      <Section title="Last 12 months" hint="income vs spending by category; click a month to open it">
        <div className="p-4"><TrendChart trend={tr} /></div>
      </Section>

      <Section title="50 / 30 / 20" hint="share of income against target">
        <div className="grid gap-4 p-4 sm:grid-cols-3">
          {buckets.map((b) => (
            <div key={b.key} className="space-y-1.5">
              <div className="flex items-baseline justify-between text-sm">
                <span>{b.label}</span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {b.share === null ? "-" : `${(b.share * 100).toFixed(0)}%`} of {(b.target * 100).toFixed(0)}% target
                </span>
              </div>
              <div className="relative h-1.5 rounded-full bg-muted">
                <div className="h-full rounded-full bg-foreground/60" style={{ width: `${pctWidth(b.share ?? 0)}%` }} />
                <div className="absolute -top-0.5 h-2.5 w-px bg-foreground" style={{ left: `${b.target * 100}%` }} />
              </div>
              <p className="text-lg font-semibold tabular-nums">{money(b.amount)}</p>
            </div>
          ))}
        </div>
        {other > 0.005 ? (
          <p className="px-4 pb-3 text-xs text-muted-foreground">
            {money(other)} of spending has no need or want bucket and counts toward neither. Income {money(income)}.
          </p>
        ) : null}
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Top merchants" hint="by total" empty={facts.merchants.length === 0 && "No purchases."}>
          <ul className="divide-y divide-border">
            {facts.merchants.map((m) => (
              <li key={m.merchant}>
                <Link
                  href={txnHref(month, undefined, m.merchant)}
                  className="flex items-center justify-between gap-3 px-4 py-2 text-sm hover:bg-muted/50"
                >
                  <span className="truncate">{m.merchant}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="mr-2 text-xs text-muted-foreground">{m.count}×</span>{money(m.total)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Section>
        <Section title="Largest purchases" hint="top 8 this month">
          {top.length === 0 ? <p className="px-4 py-6 text-sm text-muted-foreground">Nothing yet.</p> : (
            <ul className="divide-y divide-border">
              {top.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-2">
                  <div className="min-w-0">
                    <Link
                      href={txnHref(month, undefined, r.merchant_norm)}
                      className="text-sm truncate block hover:underline"
                    >
                      {r.merchant_norm}
                    </Link>
                    <p className="text-xs text-muted-foreground truncate">
                      {shortDate(r.posted_date)} · {r.category_name ?? "Uncategorized"} · {r.account_name}
                    </p>
                  </div>
                  <Amount value={r.net} className="text-sm" />
                </li>
              ))}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}
