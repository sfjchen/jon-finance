/**
 * Investments page: Taxable | Roth tabs, each with total value, cost basis and unrealized gain, the latest
 * holdings per account joined to securities, allocation by asset class, concentration flags and recent
 * investment transactions.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { pageAll } from "@/lib/pipeline/reimbursements";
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

  const defs = [{ key: "taxable", label: "Taxable", roth: false }, { key: "roth", label: "Roth", roth: true }];
  const tabs = await Promise.all(defs
    .map(async (t) => {
      const mine = accts.filter((a) => isRoth({ subtype: a.subtype, name: a.name }) === t.roth);
      const ids = mine.map((a) => a.id);
      const positions = buildPositions(held.flat().filter((h) => ids.includes(h.account_id)), secs);
      const { data: tx } = ids.length === 0 ? { data: [] } : await supabase.from("investment_transactions")
        .select("id, date, type, name, quantity, price, amount, security_id")
        .in("account_id", ids).order("date", { ascending: false }).order("id").limit(RECENT);
      const panel: PanelData = {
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
