/**
 * Client view for the Reimbursements page: KPI strip, the review queue, purchases with money still
 * owed, totals per person, unlinked repayments with a manual link picker, and settled purchases.
 */
"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Amount } from "@/components/amount";
import { KpiTile } from "@/components/kpi-tile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { money, shortDate } from "@/lib/format";
import type { MatchTxn } from "@/lib/reimbursements/match";
import type { ExpenseSummary, Summary, Unmatched } from "@/lib/reimbursements/summary";
import { linkRepayment, renamePerson, rescan, reviewLink, saveShared } from "./actions";

type Run = (action: () => Promise<{ ok: boolean; error?: string; note?: string }>) => void;

/** Shows a purchase or repayment as its name over a date line. */
function TxnCell({ t, name, sub }: { t: MatchTxn; name?: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <p className="truncate">{name ?? t.merchant_raw ?? t.merchant_norm}</p>
      <p className="truncate text-xs text-muted-foreground">{shortDate(t.posted_date)} · {sub ?? t.institution}</p>
    </div>
  );
}

/** Wraps a titled section in the page's card style, with `empty` shown in place of a table with no rows. */
function Section(
  { title, hint, empty, children }: { title: string; hint?: string; empty?: string | false; children: React.ReactNode },
) {
  return (
    <Card className="p-0 gap-0 shadow-none overflow-hidden">
      <div className="px-4 py-3 border-b border-border flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium">{title}</h2>
        {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      </div>
      {empty ? <p className="px-4 py-6 text-sm text-muted-foreground">{empty}</p> : children}
    </Card>
  );
}

/**
 * Edits one shared purchase: per-person shares or a single expected total, write-off, the one-click
 * even-split hint, and unlinking a repayment.
 */
function ExpenseEditor({ e, run }: { e: ExpenseSummary; run: Run }) {
  const id = e.expense.id;
  const typed = e.people.filter((p) => p.expected !== null).map((p) => `${p.person} ${p.expected}`).join(", ");
  const [shares, setShares] = useState(typed);
  const [expected, setExpected] = useState(e.expectedBy === "user" && !typed ? String(e.expected) : "");
  const save = (over: Partial<Parameters<typeof saveShared>[0]> = {}) => run(() => saveShared({
    transactionId: id, expectedBack: expected.trim() ? Number(expected) : null, shares,
    writtenOff: e.status === "written_off", ...over,
  }));
  return (
    <Popover>
      <PopoverTrigger asChild><Button variant="outline" size="xs">Edit</Button></PopoverTrigger>
      <PopoverContent className="w-80 space-y-3" align="end">
        <div className="space-y-1">
          <Label htmlFor={`shares-${id}`} className="text-xs">Who owes what</Label>
          <Input
            id={`shares-${id}`} value={shares} onChange={(ev) => setShares(ev.target.value)}
            placeholder="Alex 25, Sam Lee 25.50" className="h-8 text-sm"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`expected-${id}`} className="text-xs">Or total expected back</Label>
          <Input
            id={`expected-${id}`} value={expected} onChange={(ev) => setExpected(ev.target.value)}
            inputMode="decimal" placeholder={money(e.received)} className="h-8 text-sm tabular-nums"
          />
        </div>
        <div className="flex items-center justify-between">
          <Label htmlFor={`off-${id}`} className="text-xs">Written off (stop expecting the rest)</Label>
          <Switch
            id={`off-${id}`} checked={e.status === "written_off"}
            onCheckedChange={(v) => save({ writtenOff: v })}
          />
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => save()}>Save</Button>
          {e.splitHint ? (
            <Button
              size="sm" variant="outline"
              onClick={() => save({ expectedBack: e.splitHint!.expected, shares: "" })}
            >
              Split {e.splitHint.n} ways ({money(e.splitHint.expected)})
            </Button>
          ) : null}
        </div>
        {e.links.length ? (
          <ul className="border-t border-border pt-2 space-y-1">
            {e.links.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="truncate">
                  {shortDate(l.repayment.posted_date)} · {l.person} ·{" "}
                  <span className="tabular-nums">{money(l.amount)}</span>
                </span>
                <Button
                  variant="ghost" size="xs"
                  onClick={() => run(() => reviewLink({ id: l.id, status: "rejected" }))}
                >
                  Unlink
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/** Lists the purchases one unlinked repayment could pay back and links the chosen one for an editable amount. */
function LinkPicker({ u, run }: { u: Unmatched; run: Run }) {
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  return (
    <Popover>
      <PopoverTrigger asChild><Button variant="outline" size="xs">Link</Button></PopoverTrigger>
      <PopoverContent className="w-96 p-2" align="end">
        {u.candidates.length === 0 ? (
          <p className="p-2 text-sm text-muted-foreground">No purchase in the 60 days before this.</p>
        ) : null}
        <ul className="divide-y divide-border">
          {u.candidates.map((c) => {
            const amount = amounts[c.expense_id] ?? String(Math.min(u.remaining, -c.expense.amount));
            const link = () => run(() => linkRepayment({
              repaymentId: u.repayment.id, expenseId: c.expense_id, amount: Number(amount),
            }));
            return (
              <li key={c.expense_id} className="flex items-center gap-2 py-1.5 text-[13px]">
                <div className="min-w-0 flex-1">
                  <TxnCell t={c.expense} sub={`${money(-c.expense.amount)} · ${c.reasons.join(", ")}`} />
                </div>
                <Input
                  value={amount} onChange={(ev) => setAmounts({ ...amounts, [c.expense_id]: ev.target.value })}
                  inputMode="decimal" aria-label="Amount to apply" className="h-7 w-20 text-xs tabular-nums"
                />
                <Button size="xs" onClick={link}>Link</Button>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

/** Lists shared purchases with what was paid, paid back and still owed, plus the owner's net cost. */
function ExpenseTable({ rows, run }: { rows: ExpenseSummary[]; run: Run }) {
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent text-xs">
          <TableHead>Purchase</TableHead>
          <TableHead className="text-right">Paid</TableHead>
          <TableHead className="text-right">Paid back</TableHead>
          <TableHead className="text-right">Still owed</TableHead>
          <TableHead className="hidden lg:table-cell">People</TableHead>
          <TableHead className="text-right">Your net cost</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((e) => (
          <TableRow key={e.expense.id} className="text-[13.5px]">
            <TableCell className="max-w-[260px]"><TxnCell t={e.expense} /></TableCell>
            <TableCell className="text-right"><Amount value={-e.expense.amount} signed={false} /></TableCell>
            <TableCell className="text-right"><Amount value={e.received} signed={false} /></TableCell>
            <TableCell className="text-right font-medium">
              {e.status === "written_off" ?
                <Badge variant="secondary" className="text-[10px]">written off</Badge> :
                <Amount value={e.outstanding} signed={false} />}
            </TableCell>
            <TableCell className="hidden lg:table-cell text-xs text-muted-foreground">
              {e.people
                .map((p) => (p.outstanding > 0 ? `${p.person} owes ${money(p.outstanding)}` : `${p.person} paid`))
                .join(" · ")}
            </TableCell>
            <TableCell className="text-right tabular-nums text-muted-foreground">
              {money(-e.expense.amount - e.received)}
            </TableCell>
            <TableCell className="text-right"><ExpenseEditor e={e} run={run} /></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Renders the whole page from a summary and routes every action through one pending transition. */
export function ReimbursementsView({ summary }: { summary: Summary }) {
  const [pending, startTransition] = useTransition();
  const run: Run = (action) => startTransition(async () => {
    const res = await action();
    if (!res.ok) toast.error(res.error ?? "Update failed");
    else if (res.note) toast.success(res.note);
  });
  const open = summary.expenses.filter((e) => e.status === "open");
  const closed = summary.expenses.filter((e) => e.status !== "open");

  return (
    <div className={pending ? "space-y-6 opacity-70" : "space-y-6"}>
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Reimbursements</h1>
          <p className="text-sm text-muted-foreground">
            Venmo and Zelle repayments linked to the purchases they pay back. Confirmed links reduce spending.
          </p>
        </div>
        <Button variant="outline" size="sm" disabled={pending} onClick={() => run(rescan)}>Scan</Button>
      </div>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiTile
          label="Still owed to you" value={money(summary.totals.outstanding)} sub={`${open.length} open purchases`}
        />
        <KpiTile label="Paid back" value={money(summary.totals.received)} sub="confirmed, last 400 days" />
        <KpiTile label="To review" value={summary.review.length} sub="suggested links" />
        <KpiTile label="Unlinked repayments" value={summary.unmatched.length} sub="last 90 days" />
      </section>

      <Section
        title="Review" hint="A suggestion changes no totals until you confirm it"
        empty={summary.review.length === 0 && "Nothing to review."}
      >
        <Table>
          <TableBody>
            {summary.review.map((l) => (
              <TableRow key={l.id} className="text-[13.5px]">
                <TableCell className="max-w-[220px]">
                  <TxnCell t={l.repayment} name={l.person} sub={l.memo || l.repayment.institution} />
                </TableCell>
                <TableCell className="text-right"><Amount value={l.amount} /></TableCell>
                <TableCell className="text-muted-foreground">for</TableCell>
                <TableCell className="max-w-[240px]">
                  <TxnCell t={l.expense} sub={money(-l.expense.amount)} />
                </TableCell>
                <TableCell className="hidden lg:table-cell text-xs text-muted-foreground">
                  <span className="tabular-nums">{Math.round((l.score ?? 0) * 100)}%</span> · {l.reasons.join(", ")}
                </TableCell>
                <TableCell className="text-right whitespace-nowrap space-x-1">
                  <Button size="xs" onClick={() => run(() => reviewLink({ id: l.id, status: "confirmed" }))}>
                    Confirm
                  </Button>
                  <Button
                    size="xs" variant="ghost"
                    onClick={() => run(() => reviewLink({ id: l.id, status: "rejected" }))}
                  >
                    Reject
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Section>

      <Section
        title="Still owed" hint="Set who owes what with Edit, or from a transaction's category menu"
        empty={open.length === 0 && "Nobody owes you anything that is tracked here."}
      >
        <ExpenseTable rows={open} run={run} />
      </Section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section
          title="By person" hint="Type a name to rename or merge"
          empty={summary.people.length === 0 && "No repayments linked yet."}
        >
          <Table>
            <TableBody>
              {summary.people.map((p) => (
                <TableRow key={p.key} className="text-[13.5px]">
                  <TableCell>
                    {p.key ? (
                      <Input
                        defaultValue={p.person} aria-label={`Name for ${p.person}`}
                        className="h-7 text-sm border-transparent px-1 shadow-none"
                        onBlur={(ev) => {
                          const name = ev.target.value;
                          if (name.trim() !== p.person) run(() => renamePerson({ personKey: p.key, name }));
                        }}
                      />
                    ) : <span className="px-1 text-muted-foreground">{p.person}</span>}
                  </TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">
                    paid back <Amount value={p.received} signed={false} />
                  </TableCell>
                  <TableCell className="text-right">
                    {p.outstanding > 0 ?
                      <>owes <Amount value={p.outstanding} signed={false} className="font-medium" /></> :
                      "settled"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>

        <Section
          title="Unlinked repayments" hint="Money from people with no purchase attached"
          empty={summary.unmatched.length === 0 && "Every recent repayment is linked."}
        >
          <Table>
            <TableBody>
              {summary.unmatched.map((u) => (
                <TableRow key={u.repayment.id} className="text-[13.5px]">
                  <TableCell className="max-w-[240px]">
                    <TxnCell t={u.repayment} name={u.person} sub={u.memo || u.repayment.institution} />
                  </TableCell>
                  <TableCell className="text-right"><Amount value={u.remaining} /></TableCell>
                  <TableCell className="text-right"><LinkPicker u={u} run={run} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      </div>

      <Section
        title="Settled" hint={`${closed.length} purchases`} empty={closed.length === 0 && "No settled purchases yet."}
      >
        <ExpenseTable rows={closed} run={run} />
      </Section>
    </div>
  );
}
