/**
 * Investments page: All | Taxable | Roth tabs, each with total value, cost basis and unrealized gain, the latest
 * holdings per account joined to securities (each ticker links to its stock page), allocation by asset class,
 * concentration flags, recent investment transactions and a Performance section (TWR, XIRR and a benchmark
 * replay). Below the tabs: the watchlist (tickers with notes and no holding) and portfolio-wide notes.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { isoDate } from "@/lib/format";
import { addDays, performance, type InvTx } from "@/lib/analytics/returns";
import { stockStats } from "@/lib/analytics/stock";
import {
  allocation, buildPositions, concentrated, isRoth, totals,
} from "@/lib/analytics/investments";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Section } from "@/components/section";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PortfolioPanel, type PanelData } from "./investments-view";
import { Watchlist, type WatchRow } from "./watchlist";
import { Notes } from "./[ticker]/notes";
import { BENCHMARK, loadPortfolio, loadPrices } from "./load";

export const dynamic = "force-dynamic";
export const metadata = { title: "Investments" };

const RECENT = 15;
/** Days of closes loaded, enough for every window. */
const HISTORY = 760;

/** Loads the portfolio, prices and notes, then renders the All | Taxable | Roth tabs and the watchlist. */
export default async function InvestmentsPage() {
  const { supabase } = await requireOwner();
  const { accts, held, secs, txns: allTx, notes } = await loadPortfolio(supabase);
  if (accts.length === 0 && notes.length === 0) {
    return (
      <Card className="p-6 shadow-none">
        <h1 className="font-medium">No investment accounts linked yet</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Holdings, allocation and gains appear once a brokerage or retirement account is linked or imported.
        </p>
        <Button asChild className="mt-4"><Link href="/accounts">Go to Accounts</Link></Button>
      </Card>
    );
  }

  // Performance inputs: a security's ticker (else its name) keys its quantities and prices, and cash equivalents
  // price at 1.
  const key = (id: string | null) => (id ? secs.get(id)?.ticker || secs.get(id)?.name || null : null);
  const flat = new Set([...secs.values()].filter((x) => x.is_cash_equivalent || x.asset_class === "cash")
    .map((x) => x.ticker || x.name || ""));
  const today = isoDate();
  const heldIds = new Set(held.filter((h) => h.quantity !== 0).map((h) => h.security_id));
  const heldTickers = new Set([...heldIds].map((id) => secs.get(id)?.ticker).filter(Boolean));
  const watched = [...new Set(notes.flatMap((n) => (n.ticker && !heldTickers.has(n.ticker) ? [n.ticker] : [])))];
  // Prices every security held now or traded within the longest window (so sold positions count), except cash,
  // derivatives (options) and crypto, plus the watchlist.
  const tickers = [...new Set([BENCHMARK, ...watched, ...[...held.map((h) => h.security_id),
    ...allTx.filter((x) => x.date >= addDays(today, -HISTORY)).map((x) => x.security_id)]
    .map((id) => secs.get(id ?? ""))
    .filter((x) => x && !["cash", "derivative", "cryptocurrency"].includes(x.type ?? ""))
    .map((x) => x?.ticker ?? "")])].filter((t) => t && !flat.has(t));
  const { prices, missing } = await loadPrices(supabase, tickers, addDays(today, -HISTORY));

  const defs = [
    { key: "all", label: "All", roth: null }, { key: "taxable", label: "Taxable", roth: false },
    { key: "roth", label: "Roth", roth: true },
  ];
  const tabs = defs.map((t) => {
    const mine = accts.filter((a) => t.roth === null || isRoth({ subtype: a.subtype, name: a.name }) === t.roth);
    const ids = new Set(mine.map((a) => a.id));
    const positions = buildPositions(held.filter((h) => ids.has(h.account_id)), secs);
    const own = allTx.filter((x) => ids.has(x.account_id));
    const txns = own.map((x): InvTx => ({
      date: x.date, type: x.type, subtype: x.subtype, ticker: key(x.security_id),
      quantity: x.quantity, price: x.price, amount: x.amount,
    }));
    const perf = performance({
      hold: positions.filter((p) => p.quantity !== 0)
        .map((p) => ({ ticker: p.ticker || p.name, quantity: p.quantity, value: p.value })),
      txns, prices, bench: BENCHMARK, flat, today, noData: new Set(Object.keys(missing)),
    });
    const panel: PanelData = {
      perf, bench: BENCHMARK,
      accounts: mine.map((a) => ({
        id: a.id, name: a.name, balance: a.current_balance === null ? null : Number(a.current_balance),
      })),
      positions, totals: totals(positions), alloc: allocation(positions), flagged: concentrated(positions),
      txns: own.slice(-RECENT).reverse().map((x) => ({
        id: x.id, date: x.date, type: x.type, ticker: key(x.security_id) ?? "",
        name: x.name ?? key(x.security_id) ?? "—", quantity: x.quantity, price: x.price, amount: x.amount,
      })),
    };
    return { ...t, panel };
  });
  const watch: WatchRow[] = watched.map((t) => {
    const c = [...(prices.get(t)?.entries() ?? [])];
    const n = notes.find((x) => x.ticker === t)!;
    return { ticker: t, stance: n.stance!, title: n.title, as_of: n.as_of, stats: stockStats(c, []) };
  });

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Investments</h1>
        <p className="text-sm text-muted-foreground">
          Click a ticker for its chart, stats, filings and your thesis. Roth means &quot;roth&quot; or &quot;ira&quot;
          in the account name or type.
        </p>
      </div>
      {accts.length ? (
        <Tabs defaultValue="all">
          <TabsList>
            {tabs.map((t) => <TabsTrigger key={t.key} value={t.key}>{t.label}</TabsTrigger>)}
          </TabsList>
          {tabs.map((t) => (
            <TabsContent key={t.key} value={t.key}>
              <PortfolioPanel data={t.panel} label={t.label} />
            </TabsContent>
          ))}
        </Tabs>
      ) : null}
      <Watchlist rows={watch} />
      <Section title="Portfolio notes" hint="goals, constraints, how I judge ideas">
        <Notes ticker={null} notes={notes.filter((n) => !n.ticker)} />
      </Section>
    </div>
  );
}
