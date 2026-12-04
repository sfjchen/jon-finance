/**
 * Cards page: per credit account balance, limit, utilization, statement and due date; the which-card matrix
 * (reward rate of every card per spending category in the last 90 days); and the reward leak, the rewards
 * missed by paying with the wrong card, with its top leaking merchants.
 */
import Link from "next/link";
import { requireOwner } from "@/lib/auth";
import { isoDate, longDate, money, moneyCompact } from "@/lib/format";
import { pageAll } from "@/lib/load";
import { loadLedger } from "@/lib/analytics/ledger";
import { shiftDays } from "@/lib/analytics/net-worth";
import {
  buildRanks, cardStatus, parseProgram, rewardLeak, toPurchases, whichCard, DUE_SOON_DAYS, UTIL_FLAG, type RewardCard,
} from "@/lib/analytics/rewards";
import { KpiTile } from "@/components/kpi-tile";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Section } from "@/components/section";

export const dynamic = "force-dynamic";
export const metadata = { title: "Cards" };

const WINDOW_DAYS = 90;
const FLAG = "text-down";

/** Formats a reward rate as a percent without trailing zeros: 0.05 becomes "5%", 0.015 becomes "1.5%". */
function pct(r: number): string {
  return `${Number((r * 100).toFixed(2))}%`;
}

/** Keeps the matrix's category column in view while its card columns scroll sideways. */
const STICKY = "sticky left-0 z-10 bg-card";

/** Loads credit accounts, statements, reward cards and 90 days of ledger rows, then renders the page. */
export default async function CardsPage() {
  const { supabase } = await requireOwner();
  const today = isoDate();
  const [accounts, cardRows, stmts, ledger] = await Promise.all([
    supabase.from("accounts")
      .select("id, name, institution_name, mask, current_balance, credit_limit, card_id")
      .eq("kind", "credit").eq("is_active", true).order("name"),
    supabase.from("cards").select("id, name, reward_program, credit_limit").order("sort"),
    pageAll((from, to) => supabase.from("credit_statements")
      .select(`account_id, as_of, last_statement_balance, last_statement_issue_date, next_payment_due_date,
        minimum_payment_amount, last_payment_amount, last_payment_date, is_overdue`)
      // Snapshots are daily; the last 45 days always hold each card's latest without reading years of history.
      .gte("as_of", shiftDays(today, -45)).order("as_of", { ascending: false }).order("account_id").range(from, to)),
    loadLedger(supabase, shiftDays(today, -WINDOW_DAYS)),
  ]);
  const accts = accounts.data ?? [];
  if (accts.length === 0) {
    return (
      <Card className="p-6 shadow-none">
        <h1 className="font-medium">No credit cards linked yet</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Utilization, due dates, the which-card matrix and reward leak appear once a credit card account is linked.
        </p>
        <Button asChild className="mt-4"><Link href="/accounts">Go to Accounts</Link></Button>
      </Card>
    );
  }

  const latest = new Map<string, (typeof stmts)[number]>();
  for (const s of stmts) if (!latest.has(s.account_id)) latest.set(s.account_id, s);
  const limits = new Map(
    (cardRows.data ?? []).map((c) => [c.id, c.credit_limit === null ? null : Number(c.credit_limit)]),
  );
  const status = accts.map((a) => {
    const s = latest.get(a.id);
    return {
      a, st: cardStatus(
        {
          current_balance: a.current_balance === null ? null : Number(a.current_balance),
          credit_limit: a.credit_limit === null ? null : Number(a.credit_limit),
          card_limit: limits.get(a.card_id ?? "") ?? null,
        },
        s ? {
          ...s, last_statement_balance: s.last_statement_balance === null ? null : Number(s.last_statement_balance),
          minimum_payment_amount: s.minimum_payment_amount === null ? null : Number(s.minimum_payment_amount),
          last_payment_amount: s.last_payment_amount === null ? null : Number(s.last_payment_amount),
        } : null,
        today,
      ),
    };
  });

  const cards: RewardCard[] = [];
  for (const c of cardRows.data ?? []) {
    const program = parseProgram(c.reward_program);
    if (program) cards.push({ id: c.id, name: c.name, program });
  }
  const purchases = toPurchases(ledger);
  const ranks = buildRanks(cards, purchases);
  const matrix = whichCard(purchases, cards, ranks);
  const leak = rewardLeak(purchases, cards, ranks);
  const carded = purchases.filter((p) => p.card_id && cards.some((c) => c.id === p.card_id));
  const owed = status.reduce((s, x) => s + x.st.balance, 0);
  const flagged = status.filter((s) => s.st.utilFlag || s.st.dueFlag).length;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">Cards</h1>
        <p className="text-sm text-muted-foreground">Utilization, due dates and which card to use.</p>
      </div>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label={`Left on the table, ${WINDOW_DAYS} days`} value={money(leak.leak)}
          sub="vs the best card per purchase"
        />
        <KpiTile label="Rewards earned" value={money(leak.earned)} sub={`on ${carded.length} card purchases`} />
        <KpiTile label="Owed on cards" value={moneyCompact(owed)} sub="current balances" />
        <KpiTile label="Needs attention" value={flagged} sub={`utilization over ${UTIL_FLAG * 100}% or due soon`} />
      </section>

      <Section
        title="Credit cards"
        hint={`flagged above ${UTIL_FLAG * 100}% utilization or due within ${DUE_SOON_DAYS} days`}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Card</TableHead>
              <TableHead className="text-right">Balance</TableHead>
              <TableHead className="text-right">Limit</TableHead>
              <TableHead className="text-right">Utilization</TableHead>
              <TableHead className="text-right">Last statement</TableHead>
              <TableHead className="text-right">Minimum</TableHead>
              <TableHead className="text-right">Next due</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {status.map(({ a, st }) => (
              <TableRow key={a.id}>
                <TableCell>
                  <p className="font-medium">{a.name}{a.mask ? ` ···${a.mask}` : ""}</p>
                  <p className="text-xs text-muted-foreground">{a.institution_name}</p>
                </TableCell>
                <TableCell className="text-right tabular-nums">{money(st.balance)}</TableCell>
                <TableCell className="text-right tabular-nums text-muted-foreground">
                  {st.limit === null ? "—" : money(st.limit)}
                </TableCell>
                <TableCell className={`text-right tabular-nums ${st.utilFlag ? FLAG : ""}`}>
                  {st.util === null ? "—" : `${st.utilFlag ? "▲ " : ""}${(st.util * 100).toFixed(1)}%`}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {st.statement === null ? "—" : money(st.statement)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {st.minPayment === null ? "—" : money(st.minPayment)}
                </TableCell>
                <TableCell className={`text-right tabular-nums ${st.dueFlag ? FLAG : ""}`}>
                  {st.due === null ? "—" : (
                    <>
                      {st.dueFlag ? "▲ " : ""}{longDate(st.due)}
                      <span className="block text-xs">
                        {st.dueIn !== null && st.dueIn < 0 ? `${-st.dueIn} days overdue` : `in ${st.dueIn} days`}
                      </span>
                    </>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section title="Which card" hint={`reward rate by category, last ${WINDOW_DAYS} days, best card highlighted`}>
        {matrix.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">No spending in the last {WINDOW_DAYS} days.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className={STICKY}>Category</TableHead>
                <TableHead className="text-right">Spent</TableHead>
                {cards.map((c) => <TableHead key={c.id} className="text-right">{c.name}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {matrix.map((r) => (
                <TableRow key={r.key}>
                  <TableCell className={`${STICKY} font-medium`}>{r.label}</TableCell>
                  <TableCell className="text-right tabular-nums text-muted-foreground">{money(r.spend)}</TableCell>
                  {cards.map((c) => (
                    <TableCell
                      key={c.id}
                      className={`text-right tabular-nums ${
                        r.best === c.id ? "font-semibold bg-up/10" : "text-muted-foreground"}`}
                    >
                      {pct(r.rates[c.id] ?? 0)}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section title={`Reward leak, last ${WINDOW_DAYS} days`} hint="rewards on the card used vs the best card">
        {leak.merchants.length === 0 ? (
          <p className="px-4 py-6 text-sm text-muted-foreground">
            {carded.length === 0 ? "No purchases on a card with a reward program yet." : "Nothing left on the table."}
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Merchant</TableHead>
                <TableHead className="text-right">Purchases</TableHead>
                <TableHead className="text-right">Spent</TableHead>
                <TableHead className="text-right">Left on the table</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {leak.merchants.slice(0, 5).map((m) => (
                <TableRow key={m.merchant}>
                  <TableCell>
                    <Link
                      href={`/transactions?merchant=${encodeURIComponent(m.merchant)}`}
                      className="underline underline-offset-2"
                    >
                      {m.merchant}
                    </Link>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{m.n}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(m.spend)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(m.leak)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <p className="text-xs text-muted-foreground">
        Assumptions: rates come from the reward program stored on each card. The auto-top-category card (Venmo) is
        modeled at its top tier for your highest-spend eligible category, then 2%, then 1%. The rotating card
        (Discover) is assumed activated each quarter, with its quarterly cap applied in date order in the leak but
        not in the matrix. Chase Travel portal bonuses are not detected. Leak counts only purchases on cards with a
        reward program, net of reimbursements, and assumes every card could have been used for every purchase.
      </p>
    </div>
  );
}
