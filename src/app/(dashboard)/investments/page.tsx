/**
 * Investments page: Taxable | Roth tabs, each with total value, cost basis and unrealized gain, the latest
 * holdings per account joined to securities, allocation by asset class, concentration flags and recent
 * investment transactions, plus a Performance section (TWR, XIRR and a benchmark replay) per tab.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { pageAll } from "@/lib/pipeline/reimbursements";
import { refreshPrices } from "@/lib/pipeline/prices";
import { createAdminClient } from "@/lib/supabase/admin";
import { isoDate } from "@/lib/format";
import { addDays, performance, type InvTx, type PriceMap } from "@/lib/analytics/returns";
import type { Json } from "@/types/database";
import {
  allocation, buildPositions, concentrated, isRoth, totals, type HoldIn, type SecIn,
} from "@/lib/analytics/investments";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PortfolioPanel, type PanelData } from "./investments-view";

export const dynamic = "force-dynamic";
export const metadata = { title: "Investments" };

const RECENT = 15;
const BENCHMARK = "SPY";
/** Days of closes loaded, enough for every window. */
const HISTORY = 760;

/** Loads investment accounts, their latest holdings, securities and recent transactions, then renders the tabs. */
export default async function InvestmentsPage() {
  const { supabase } = await requireOwner();
  const { data } = await supabase.from("accounts")
    .select("id, name, subtype, current_balance").eq("kind", "investment").eq("is_active", true).order("name");
  const accts = data ?? [];
  if (accts.length === 0) {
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

  const [held, secRows] = await Promise.all([
    Promise.all(accts.map(async (a) => {
      const { data: last } = await supabase.from("holdings").select("as_of")
        .eq("account_id", a.id).order("as_of", { ascending: false }).limit(1);
      if (!last?.[0]) return [];
      const rows = await pageAll((from, to) => supabase.from("holdings")
        .select("account_id, security_id, as_of, quantity, cost_basis, institution_price, institution_value")
        .eq("account_id", a.id).eq("as_of", last[0]!.as_of).range(from, to));
      return rows.map((r): HoldIn => ({
        ...r, quantity: Number(r.quantity), cost_basis: r.cost_basis === null ? null : Number(r.cost_basis),
        institution_price: r.institution_price === null ? null : Number(r.institution_price),
        institution_value: r.institution_value === null ? null : Number(r.institution_value),
      }));
    })),
    pageAll((from, to) => supabase.from("securities")
      .select("id, ticker, name, type, asset_class, close_price, is_cash_equivalent").range(from, to)),
  ]);
  const secs = new Map(secRows.map((s): [string, SecIn] => [s.id, {
    ...s, close_price: s.close_price === null ? null : Number(s.close_price),
  }]));

  // Performance inputs: a security's ticker (else its name) keys its quantities and prices, and cash equivalents
  // price at 1.
  const key = (id: string | null) => (id ? secs.get(id)?.ticker || secs.get(id)?.name || null : null);
  const flat = new Set([...secs.values()].filter((x) => x.is_cash_equivalent || x.asset_class === "cash")
    .map((x) => x.ticker || x.name || ""));
  const today = isoDate();
  const allTx = await pageAll((from, to) => supabase.from("investment_transactions")
    .select("account_id, date, type, subtype, security_id, quantity, price, amount")
    .in("account_id", accts.map((a) => a.id)).order("date").order("id").range(from, to));
  // Prices every security held now or traded within the longest window (so sold positions count), except cash,
  // derivatives (options) and crypto.
  const tickers = [...new Set([BENCHMARK, ...[...held.flat().map((h) => h.security_id),
    ...allTx.filter((x) => x.date >= addDays(today, -HISTORY)).map((x) => x.security_id)]
    .map((id) => secs.get(id ?? ""))
    .filter((x) => x && !["cash", "derivative", "cryptocurrency"].includes(x.type ?? ""))
    .map((x) => x?.ticker ?? "")])].filter((t) => t && !flat.has(t));
  // Refreshes closes at most once a day and whenever the ticker set gains a ticker, and tickers the source has no
  // data for at most once a week (`missing`, ticker -> day checked). Never breaks the page.
  let missing: Record<string, string> = {};
  try {
    const admin = createAdminClient();
    const { data: g } = await admin.from("analytics_cache").select("payload").eq("key", "prices_refreshed")
      .maybeSingle();
    const prev = g?.payload as
        { day?: string; tickers?: string[]; missing?: Record<string, string> } | null | undefined;
    missing = prev?.missing ?? {};
    if (prev?.day !== today || tickers.some((t) => !prev?.tickers?.includes(t))) {
      ({ missing } = await refreshPrices(admin, tickers, missing));
      await admin.from("analytics_cache").upsert({
        key: "prices_refreshed", payload: { day: today, tickers, missing } as unknown as NonNullable<Json>,
      });
    }
  } catch {
    // Prices stay as stored; the Performance section shows why a number is unavailable.
  }
  const tickerOf = new Map(secRows.filter((x) => x.ticker && tickers.includes(x.ticker))
    .map((x): [string, string] => [x.id, x.ticker!]));
  const prices: PriceMap = new Map();
  try {
    const rows = await pageAll((from, to) => supabase.from("security_prices").select("security_id, date, close")
      .in("security_id", [...tickerOf.keys()]).gte("date", addDays(today, -HISTORY))
      .order("security_id").order("date").range(from, to));
    for (const r of rows) {
      const t = tickerOf.get(r.security_id)!;
      prices.set(t, (prices.get(t) ?? new Map()).set(r.date, Number(r.close)));
    }
  } catch {
    // No stored prices: every performance number reports "no price history".
  }

  const defs = [{ key: "taxable", label: "Taxable", roth: false }, { key: "roth", label: "Roth", roth: true }];
  const tabs = await Promise.all(defs
    .map(async (t) => {
      const mine = accts.filter((a) => isRoth({ subtype: a.subtype, name: a.name }) === t.roth);
      const ids = mine.map((a) => a.id);
      const positions = buildPositions(held.flat().filter((h) => ids.includes(h.account_id)), secs);
      const { data: tx } = ids.length === 0 ? { data: [] } : await supabase.from("investment_transactions")
        .select("id, date, type, name, quantity, price, amount, security_id")
        .in("account_id", ids).order("date", { ascending: false }).order("id").limit(RECENT);
      const txns = allTx.filter((x) => ids.includes(x.account_id)).map((x): InvTx => ({
        date: x.date, type: x.type, subtype: x.subtype, ticker: key(x.security_id),
        quantity: x.quantity === null ? null : Number(x.quantity), price: x.price === null ? null : Number(x.price),
        amount: Number(x.amount),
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
        txns: (tx ?? []).map((x) => ({
          id: x.id, date: x.date, type: x.type,
          name: x.name ?? secs.get(x.security_id ?? "")?.ticker ?? secs.get(x.security_id ?? "")?.name ?? "—",
          quantity: x.quantity === null ? null : Number(x.quantity), price: x.price === null ? null : Number(x.price),
          amount: Number(x.amount),
        })),
      };
      return { ...t, panel };
    }));

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Investments</h1>
        <p className="text-sm text-muted-foreground">
          An account is Roth when its subtype or name has &quot;roth&quot; or &quot;ira&quot;.
        </p>
      </div>
      <Tabs defaultValue="taxable">
        <TabsList>
          {tabs.map((t) => <TabsTrigger key={t.key} value={t.key}>{t.label}</TabsTrigger>)}
        </TabsList>
        {tabs.map((t) => (
          <TabsContent key={t.key} value={t.key}>
            <PortfolioPanel data={t.panel} label={t.label} />
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
