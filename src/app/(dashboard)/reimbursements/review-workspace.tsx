/**
 * Review workspace: 2 panels the owner clears with the keyboard or one click. "Payments to sort" lists
 * payments to people with the engine's category suggestion; "Repayments to link" lists suggested links,
 * auto-confirmed links to spot-check, and money with nothing linked. Rows group by person or by event,
 * collapsed with a count and total, strongest evidence first. Every decision hides its rows at once
 * (optimistic), saves through a server action, and offers undo; the server reruns the engine, so the next
 * suggestions on screen already include what it learned. Keys: j/k move, h/l switch panel, a accept,
 * r reject (payments: not spending), c change category, o open or close the group.
 */
"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { Check, ChevronDown, ChevronRight, Pencil, X } from "lucide-react";
import { Amount } from "@/components/amount";
import { CategoryBadge } from "@/components/category-badge";
import { CategoryMenu } from "@/components/category-menu";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { categoryById, primaryOf } from "@/lib/categories";
import { money, shortDate } from "@/lib/format";
import { BULK } from "@/lib/reimbursements/match";
import type { EvidenceRow, LinkItem, PaymentItem, ReviewModel } from "@/lib/reimbursements/review";
import { cn } from "@/lib/utils";
import {
  decideLinks, labelPerson, notSpending, removeLink, restorePayments, setFamily, sortPayments, type LinkDecision,
  type PaymentState,
} from "./actions";

type Result = { ok: true; note?: string } | { ok: false; error: string };
type Panel = "p" | "l";

const PANEL = "flex min-h-0 flex-col rounded-lg border border-border bg-card";
const ROW = "border-b border-border px-3 py-2 text-[13px]", ROW_ON = "bg-muted/70 ring-1 ring-inset ring-primary/40";
const DATE = "w-12 shrink-0 tabular-nums text-xs text-muted-foreground";

interface Group<T> {
  key: string;
  title: string;
  personKey: string | null;
  items: T[];
  total: number;
  best: number;
}

/** Shows the category a row would be filed under as a colored badge, or "No suggestion". */
function CatBadge({ id }: { id: string | null | undefined }) {
  return <CategoryBadge name={id ? categoryById(id)?.name ?? id : "No suggestion"} color={primaryOf(id)?.color} />;
}

/** Lists the evidence chips under a row. */
function Chips({ chips, tone }: { chips: string[]; tone?: "warn" }) {
  return (
    <div className="flex flex-wrap gap-1">
      {chips.map((c) => (
        <span
          key={c}
          className={cn("rounded px-1.5 py-px text-[11px] leading-4 bg-muted text-muted-foreground",
            tone === "warn" && /points at|payment you sent/.test(c) && "text-warn")}
        >
          {c}
        </span>
      ))}
    </div>
  );
}

/** Lists up to 3 nearby rows that are a suggestion's evidence, one short line each. */
function Evidence({ rows }: { rows: EvidenceRow[] }) {
  if (!rows.length) return null;
  return (
    <ul className="mt-1 space-y-px border-l-2 border-border pl-2 text-[11px] text-muted-foreground">
      {rows.map((r) => (
        <li key={r.id} className="flex gap-2">
          <span className="tabular-nums shrink-0">{shortDate(r.date)}</span>
          <span className="truncate">{r.label}</span>
          <Amount value={r.amount} className="ml-auto shrink-0" />
        </li>
      ))}
    </ul>
  );
}

/**
 * Splits items into groups by person or by event (items outside any event fall back to their person), and
 * orders groups strongest evidence first, then by size.
 */
function groupOf<T extends { personKey: string; person: string; eventId: string | null; amount: number }>(
  items: T[], by: "person" | "event", strength: (t: T) => number,
): Group<T>[] {
  const groups = new Map<string, Group<T>>();
  for (const t of items) {
    const ev = by === "event" && t.eventId;
    const key = ev ? `e:${t.eventId}` : `p:${t.personKey}`;
    const g = groups.get(key) ?? { key, title: "", personKey: ev ? null : t.personKey, items: [], total: 0, best: 0 };
    g.items.push(t);
    g.total += t.amount;
    g.best = Math.max(g.best, strength(t));
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const names = [...new Set(g.items.map((t) => t.person))];
    g.title = names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ");
    g.items.sort((a, b) => strength(b) - strength(a));
  }
  return [...groups.values()].sort((a, b) => b.best - a.best || b.items.length - a.items.length);
}

/** Renders one option of a small segmented switch. */
function Tab({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button" onClick={onClick}
      className={cn("rounded px-2 py-0.5 text-xs", on ? "bg-primary text-primary-foreground" : "hover:bg-muted")}
    >
      {children}
    </button>
  );
}

/** Renders the family switch on a person's group: on marks them as family or own money. */
function FamilySwitch({ onOn }: { onOn: () => void }) {
  return (
    <label
      className="flex items-center gap-1 text-[11px] text-muted-foreground"
      title="Family or own account: not spending, not a repayment"
    >
      <Switch className="scale-75" checked={false} onCheckedChange={onOn} />
      family
    </label>
  );
}

/** Renders a group's header row: open toggle, title, count and total, and the group's bulk controls. */
function GroupHead({ g, open, onToggle, note, children }: {
  g: Group<{ amount: number }>; open: boolean; onToggle: () => void; note?: string; children?: React.ReactNode;
}) {
  return (
    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border bg-card px-2 py-1.5">
      <button type="button" onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-left">
        {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
        <span className="max-w-[12rem] min-w-[3rem] truncate text-[13px] font-medium">{g.title}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {g.items.length} · <Amount value={g.total} />
        </span>
        {note ? <span className="hidden min-w-0 truncate text-[11px] text-muted-foreground lg:inline">· {note}</span> :
          null}
      </button>
      {children}
    </div>
  );
}

/**
 * Keys a link item for hiding by its state, repayment and purchase, so a repayment that comes back as "No link"
 * after a reject is a new item and shows again.
 */
function linkKey(l: LinkItem): string {
  return `l:${l.state}:${l.repaymentId}:${l.expense?.id ?? ""}`;
}

/** Renders the whole workspace from the server's review model. */
export function ReviewWorkspace({ review, family, always }: {
  review: ReviewModel; family: string[]; always: Record<string, string>;
}) {
  const [, start] = useTransition();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [pFilter, setPFilter] = useState<"open" | "filed">("open");
  const [lFilter, setLFilter] = useState<LinkItem["state"]>("suggested");
  const [by, setBy] = useState<"person" | "event">("person");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [focus, setFocus] = useState<{ panel: Panel; id: string } | null>(null);
  const [panel, setPanel] = useState<Panel>("p");
  const [picker, setPicker] = useState<string | null>(null);
  const [mobile, setMobile] = useState<Panel>("p");

  const payments = useMemo(() => review.payments.filter((p) => p.open === (pFilter === "open") &&
    !hidden.has(`p:${p.id}`)), [review.payments, pFilter, hidden]);
  const links = useMemo(() => review.links.filter((l) => l.state === lFilter && !hidden.has(linkKey(l))),
    [review.links, lFilter, hidden]);
  const pGroups = useMemo(() => groupOf(payments, by, (p) => p.suggestion?.confidence ?? 0), [payments, by]);
  const lGroups = useMemo(() => groupOf(links, by, (l) => l.score ?? l.candidates[0]?.score ?? 0), [links, by]);
  const flat = useMemo(() => ({
    p: pGroups.flatMap((g) => g.items.map((t) => ({ id: t.id, group: `p${g.key}` }))),
    l: lGroups.flatMap((g) => g.items.map((t) => ({ id: t.repaymentId, group: `l${g.key}` }))),
  }), [pGroups, lGroups]);

  /** Hides rows at once, runs the action, and on success shows a toast whose Undo puts them back. */
  const act = (keys: string[], label: string, call: () => Promise<Result>, undo: () => Promise<Result>) => {
    setHidden((h) => new Set([...h, ...keys]));
    const unhide = () => setHidden((h) => new Set([...h].filter((k) => !keys.includes(k))));
    start(async () => {
      const res = await call();
      if (!res.ok) {
        unhide();
        toast.error(res.error);
        return;
      }
      toast.success(res.note ? `${label} · ${res.note}` : label, {
        duration: 8000,
        action: {
          label: "Undo",
          onClick: () => start(async () => {
            const u = await undo();
            if (!u.ok) toast.error(u.error);
            else unhide();
          }),
        },
      });
    });
  };

  const priorOf = (p: PaymentItem): PaymentState => ({
    id: p.id, category_id: p.category_id, category_source: p.category_source as PaymentState["category_source"],
    category_confidence: p.category_confidence, needs_review: p.open,
  });
  const sortItems = (items: PaymentItem[], category?: string) => {
    const picked = items.map((p) => ({ p, cat: category ?? p.suggestion?.category ?? p.category_id }))
      .filter((x): x is { p: PaymentItem; cat: string } => !!x.cat);
    if (!picked.length) return;
    const notSp = category === "NOT_SPENDING";
    const label = `${notSp ? "Not spending" : "Sorted"}: ${picked.length} payment${picked.length > 1 ? "s" : ""}`;
    const bulk = picked.length > 1;
    act(picked.map((x) => `p:${x.p.id}`), label,
      () => (notSp ? notSpending({ ids: picked.map((x) => x.p.id), bulk }) :
        sortPayments({ items: picked.map((x) => ({ id: x.p.id, category: x.cat })), bulk })),
      () => restorePayments({ items: picked.map((x) => priorOf(x.p)) }));
  };

  const decisionOf = (l: LinkItem, status: LinkDecision["status"], source: LinkDecision["source"]): LinkDecision => ({
    expenseId: l.expense!.id, repaymentId: l.repaymentId, amount: l.amount, status, source, score: l.score,
    reasons: l.reasons,
  });
  const decide = (items: LinkItem[], status: "confirmed" | "rejected") => {
    const ready = items.filter((l) => l.expense);
    const fresh = items.filter((l) => !l.expense && l.candidates[0] && status === "confirmed");
    if (!ready.length && !fresh.length) return;
    const n = ready.length + fresh.length;
    // 1 click on many links is stored as a bulk accept, which calibration counts as no evidence.
    const tag = (reasons: string[]) => (n > 1 && status === "confirmed" ? [...reasons, BULK] : reasons);
    act([...ready, ...fresh].map(linkKey),
      `${status === "confirmed" ? "Linked" : "Rejected"}: ${n} repayment${n > 1 ? "s" : ""}`,
      () => decideLinks({
        items: [
          ...ready.map((l) => ({ ...decisionOf(l, status, "user"), reasons: tag(l.reasons) })),
          ...fresh.map((l) => ({
            expenseId: l.candidates[0]!.id, repaymentId: l.repaymentId, source: "user" as const,
            amount: Math.min(l.amount, -l.candidates[0]!.amount), status: "confirmed" as const,
            score: l.candidates[0]!.score, reasons: tag(l.candidates[0]!.reasons),
          })),
        ],
      }),
      async () => {
        for (const l of fresh) {
          const r = await removeLink({ expenseId: l.candidates[0]!.id, repaymentId: l.repaymentId });
          if (!r.ok) return r;
        }
        return decideLinks({
          items: ready.map((l) => decisionOf(l, l.state === "auto" ? "confirmed" : "suggested", "auto")),
        });
      });
  };

  /**
   * Files a person's open payments in the group under `category` and, from then on, their future payments too
   * (a rule on their name); `category` null stops the rule. Undo puts the rows and the rule back.
   */
  const alwaysAs = (personKey: string, items: PaymentItem[], category: string | null) => {
    const prior = always[personKey] ?? null;
    act(items.map((p) => `p:${p.id}`), category ? `Always ${categoryById(category)?.name ?? category}` : "Stopped",
      () => labelPerson({ personKey, category, ids: items.map((p) => p.id), always: !!category }),
      // The rule goes back first: restored rows are refiled right away, and the new rule would catch them.
      async () => {
        const r = await labelPerson({ personKey, category: prior, ids: [], always: !!prior });
        return r.ok ? restorePayments({ items: items.map(priorOf) }) : r;
      });
  };

  const toggleFamily = (personKey: string, on: boolean): void => start(async () => {
    const res = await setFamily({ personKey, on });
    if (!res.ok) toast.error(res.error);
    else {
      toast.success(res.note ?? "Saved", {
        duration: 8000, action: { label: "Undo", onClick: () => toggleFamily(personKey, !on) },
      });
    }
  });

  useEffect(() => {
    const el = focus && document.getElementById(`rv-${focus.id}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [focus]);

  useEffect(() => {
    /** Moves the focus and opens the group the new row sits in. */
    const move = (panel: Panel, step: number) => {
      const list = flat[panel];
      if (!list.length) return;
      const at = focus?.panel === panel ? list.findIndex((x) => x.id === focus.id) : -1;
      const next = list[Math.max(0, Math.min(list.length - 1, at + step))]!;
      setExpanded((e) => new Set(e).add(next.group));
      setFocus({ panel, id: next.id });
    };
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || picker || /INPUT|TEXTAREA|SELECT/.test(el.tagName) ||
        el.isContentEditable || el.closest("[role=dialog],[role=menu]")) return;
      // Actions apply only to a focused row in the panel the owner is working in.
      const pItem = panel === "p" && focus?.panel === "p" ? payments.find((p) => p.id === focus.id) : undefined;
      const lItem = panel === "l" && focus?.panel === "l" ? links.find((l) => l.repaymentId === focus.id) : undefined;
      const k = e.key.toLowerCase();
      if (k === "j" || k === "arrowdown") move(panel, 1);
      else if (k === "k" || k === "arrowup") move(panel, -1);
      else if (k === "h" || k === "l") {
        const to: Panel = k === "h" ? "p" : "l";
        setMobile(to);
        setPanel(to);
        move(to, 0);
      } else if (k === "a" && (pItem || lItem)) {
        move(panel, 1);
        if (pItem) {
          if (pItem.suggestion || pItem.category_id) sortItems([pItem]);
          else setPicker(pItem.id);
        } else if (lItem!.expense) decide([lItem!], "confirmed");
      } else if (k === "r" && (pItem || lItem)) {
        move(panel, 1);
        if (pItem) sortItems([pItem], "NOT_SPENDING");
        else if (lItem!.expense) decide([lItem!], "rejected");
      } else if (k === "c" && pItem) setPicker(pItem.id);
      else if (k === "o" && focus) {
        const g = flat[panel].find((x) => x.id === focus.id)?.group;
        if (g) setExpanded((s) => (s.has(g) ? new Set([...s].filter((x) => x !== g)) : new Set(s).add(g)));
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const toggle = (g: string) =>
    setExpanded((s) => (s.has(g) ? new Set([...s].filter((x) => x !== g)) : new Set(s).add(g)));
  const kinds = (items: Array<{ kind: string }>) => {
    const m = new Map<string, number>();
    for (const x of items) m.set(x.kind, (m.get(x.kind) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  const pKinds = kinds(payments.filter((p) => p.suggestion).map((p) => ({ kind: p.suggestion!.kind })));
  const lKinds = kinds(links.filter((l) => l.expense));
  const decided = review.calibration.reduce((a, c) => a + c.yes + c.no, 0);

  const count = (f: (x: PaymentItem) => boolean) =>
    review.payments.filter((p) => f(p) && !hidden.has(`p:${p.id}`)).length;
  const lCount = (s: LinkItem["state"]) =>
    review.links.filter((l) => l.state === s && !hidden.has(linkKey(l))).length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <div className="flex rounded-md border border-border p-0.5 lg:hidden">
          <Tab on={mobile === "p"} onClick={() => setMobile("p")}>Payments</Tab>
          <Tab on={mobile === "l"} onClick={() => setMobile("l")}>Repayments</Tab>
        </div>
        <span>Group by</span>
        <div className="flex rounded-md border border-border p-0.5">
          <Tab on={by === "person"} onClick={() => setBy("person")}>Person</Tab>
          <Tab on={by === "event"} onClick={() => setBy("event")}>Event</Tab>
        </div>
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className="underline decoration-dotted underline-offset-2">
              Learned from {decided} decision{decided === 1 ? "" : "s"}
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-96 text-xs" align="start">
            <p className="mb-2 text-muted-foreground">
              How often you kept each kind of evidence. With 10+ decisions a kind sets its own rule: 90%+ kept
              files or links it without review, less always asks. Before that, fixed rules apply.
            </p>
            <table className="w-full tabular-nums">
              <thead>
                <tr className="text-left text-muted-foreground">
                  <th>For</th><th>Evidence</th><th>Kept</th><th>Now</th>
                </tr>
              </thead>
              <tbody>
                {review.calibration.length === 0 ?
                  <tr><td colSpan={4} className="py-2 text-muted-foreground">No decisions yet.</td></tr> : null}
                {review.calibration.map((c) => {
                  const n = c.yes + c.no;
                  return (
                    <tr key={`${c.target}${c.kind}`}>
                      <td>{c.target === "link" ? "Links" : "Categories"}</td>
                      <td>{c.kind}</td>
                      <td>{c.yes}/{n} ({Math.round((100 * c.yes) / n)}%)</td>
                      <td>{n < 10 ? "fixed rule" : c.yes / n >= 0.9 ? "automatic" : "asks you"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </PopoverContent>
        </Popover>
        {family.length ? (
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="underline decoration-dotted underline-offset-2">
                {family.length} not counted
              </button>
            </PopoverTrigger>
            <PopoverContent className="w-72 space-y-1 text-xs" align="start">
              <p className="text-muted-foreground">Family or own money: their payments are transfers, not spending.</p>
              {family.map((k) => (
                <div key={k} className="flex items-center justify-between gap-2">
                  <span className="truncate capitalize">{k.toLowerCase()}</span>
                  <Button size="xs" variant="outline" onClick={() => toggleFamily(k, false)}>Count again</Button>
                </div>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
        {Object.keys(always).length ? (
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="underline decoration-dotted underline-offset-2">
                {Object.keys(always).length} always filed
              </button>
            </PopoverTrigger>
            <PopoverContent className="w-80 space-y-1 text-xs" align="start">
              <p className="text-muted-foreground">Payments to these people file under 1 category without review.</p>
              {Object.entries(always).map(([k, c]) => (
                <div key={k} className="flex items-center justify-between gap-2">
                  <span className="truncate capitalize">{k.toLowerCase()}</span>
                  <span className="truncate text-muted-foreground">{categoryById(c)?.name ?? c}</span>
                  <Button size="xs" variant="outline" onClick={() => alwaysAs(k, [], null)}>Stop</Button>
                </div>
              ))}
            </PopoverContent>
          </Popover>
        ) : null}
        <span className="ml-auto hidden xl:inline">
          j/k move · h/l panel · a accept · r reject · c category · o open
        </span>
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
        <section
          className={cn(PANEL, mobile !== "p" && "hidden lg:flex")}
          onMouseDown={() => setPanel("p")}
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <h2 className="text-sm font-medium">Payments to sort</h2>
            <div className="flex rounded-md border border-border p-0.5">
              <Tab on={pFilter === "open"} onClick={() => setPFilter("open")}>To sort {count((p) => p.open)}</Tab>
              <Tab on={pFilter === "filed"} onClick={() => setPFilter("filed")}>Auto-filed {count((p) => !p.open)}</Tab>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="xs" variant="outline" className="ml-auto" disabled={!pKinds.length}>
                  Accept all with…
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel className="text-xs">Accept every suggestion backed by</DropdownMenuLabel>
                {pKinds.map(([k, n]) => (
                  <DropdownMenuItem
                    key={k} onSelect={() => sortItems(payments.filter((p) => p.suggestion?.kind === k))}
                  >
                    {k} <span className="ml-auto pl-3 tabular-nums text-muted-foreground">{n}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {pGroups.length === 0 ? (
              <p className="px-3 py-6 text-sm text-muted-foreground">
                {pFilter === "open" ? "Every payment to a person is sorted." : "Nothing auto-filed to check."}
              </p>
            ) : null}
            {pGroups.map((g) => {
              const gk = `p${g.key}`, open = expanded.has(gk);
              const withSugg = g.items.filter((p) => p.suggestion || p.category_id);
              // Names what the group ✓ would file, the most common suggestion first, instead of 1 row's chip.
              const votes = new Map<string, number>();
              for (const p of withSugg) {
                const c = p.suggestion?.category ?? p.category_id!;
                votes.set(c, (votes.get(c) ?? 0) + 1);
              }
              const top = [...votes].sort((a, b) => b[1] - a[1])[0];
              const more = votes.size > 1 ? ` +${votes.size - 1} more` : "";
              const note = top ? `→ ${categoryById(top[0])?.name ?? top[0]}${more}` : "no suggestion";
              return (
                <div key={g.key}>
                  <GroupHead g={g} open={open} onToggle={() => toggle(gk)} note={note}>
                    {withSugg.length ? (
                      <Button
                        size="xs" variant="ghost" onClick={() => sortItems(withSugg)} title="Accept each suggestion"
                      >
                        <Check /> {withSugg.length}
                      </Button>
                    ) : null}
                    <CategoryMenu
                      onPick={(id) => sortItems(g.items, id)}
                      trigger={<Button size="xs" variant="ghost" title="Set one category for all">All as…</Button>}
                    />
                    {g.personKey && g.personKey.includes(" ") ? (
                      <CategoryMenu
                        onPick={(id) => alwaysAs(g.personKey!, g.items, id)}
                        trigger={
                          <Button
                            size="xs" variant="ghost"
                            title="File all of them, and every future payment to this person, under 1 category"
                          >
                            Always as…
                          </Button>
                        }
                      />
                    ) : null}
                    {g.personKey ? <FamilySwitch onOn={() => toggleFamily(g.personKey!, true)} /> : null}
                  </GroupHead>
                  {open ? g.items.map((p) => {
                    const on = focus?.panel === "p" && focus.id === p.id;
                    return (
                      <div
                        key={p.id} id={`rv-${p.id}`} onClick={() => {
                          setPanel("p");
                          setFocus({ panel: "p", id: p.id });
                        }}
                        className={cn(ROW, on && ROW_ON)}
                      >
                        <div className="flex items-center gap-2">
                          <span className={DATE}>{shortDate(p.date)}</span>
                          <span className="min-w-0 flex-1 truncate">
                            {by === "event" ? <span className="text-muted-foreground">{p.person} · </span> : null}
                            {p.memo || <span className="text-muted-foreground italic">no memo</span>}
                          </span>
                          <Amount value={p.amount} className="shrink-0" />
                        </div>
                        <div className="mt-1 flex items-start gap-2 pl-14">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <CatBadge id={p.suggestion?.category ?? p.category_id} />
                              {p.suggestion ? (
                                <span className="text-[11px] text-muted-foreground tabular-nums">
                                  {Math.round(p.suggestion.confidence * 100)}%
                                </span>
                              ) : null}
                            </div>
                            <Chips chips={p.chips} />
                            <Evidence rows={p.evidence} />
                          </div>
                          <div className="flex shrink-0 items-center">
                            <Button
                              size="icon-xs" variant="ghost" title="Accept (a)" aria-label="Accept suggestion"
                              disabled={!p.suggestion && !p.category_id} onClick={() => sortItems([p])}
                            >
                              <Check />
                            </Button>
                            <CategoryMenu
                              open={picker === p.id} onOpenChange={(v) => setPicker(v ? p.id : null)}
                              onPick={(id) => {
                                setPicker(null);
                                sortItems([p], id);
                              }}
                              trigger={
                                <Button
                                  size="icon-xs" variant="ghost" title="Change category (c)"
                                  aria-label="Change category"
                                >
                                  <Pencil />
                                </Button>
                              }
                            />
                            <Button
                              size="icon-xs" variant="ghost" title="Not spending (r)" aria-label="Not spending"
                              onClick={() => sortItems([p], "NOT_SPENDING")}
                            >
                              <X />
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  }) : null}
                </div>
              );
            })}
          </div>
        </section>

        <section
          className={cn(PANEL, mobile !== "l" && "hidden lg:flex")}
          onMouseDown={() => setPanel("l")}
        >
          <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <h2 className="text-sm font-medium">Repayments to link</h2>
            <div className="flex rounded-md border border-border p-0.5">
              <Tab on={lFilter === "suggested"} onClick={() => setLFilter("suggested")}>
                Suggested {lCount("suggested")}
              </Tab>
              <Tab on={lFilter === "none"} onClick={() => setLFilter("none")}>No link {lCount("none")}</Tab>
              <Tab on={lFilter === "auto"} onClick={() => setLFilter("auto")}>Auto-linked {lCount("auto")}</Tab>
            </div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="xs" variant="outline" className="ml-auto" disabled={!lKinds.length}>
                  Accept all with…
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel className="text-xs">Confirm every link backed by</DropdownMenuLabel>
                {lKinds.map(([k, n]) => (
                  <DropdownMenuItem key={k} onSelect={() => decide(links.filter((l) => l.kind === k), "confirmed")}>
                    {k} <span className="ml-auto pl-3 tabular-nums text-muted-foreground">{n}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {lGroups.length === 0 ? (
              <p className="px-3 py-6 text-sm text-muted-foreground">Nothing here.</p>
            ) : null}
            {lGroups.map((g) => {
              const gk = `l${g.key}`, open = expanded.has(gk);
              // Bulk confirm only covers proposed links; a repayment with no link is linked one pick at a time.
              const linkable = g.items.filter((l) => l.expense);
              return (
                <div key={g.key}>
                  <GroupHead
                    g={g} open={open} onToggle={() => toggle(gk)}
                    note={g.personKey ? review.people[g.personKey]?.line : undefined}
                  >
                    {linkable.length ? (
                      <Button
                        size="xs" variant="ghost" title="Confirm each link"
                        onClick={() => decide(linkable, "confirmed")}
                      >
                        <Check /> {linkable.length}
                      </Button>
                    ) : null}
                    {g.personKey ? <FamilySwitch onOn={() => toggleFamily(g.personKey!, true)} /> : null}
                  </GroupHead>
                  {open ? g.items.map((l) => {
                    const on = focus?.panel === "l" && focus.id === l.repaymentId;
                    return (
                      <div
                        key={l.repaymentId} id={`rv-${l.repaymentId}`}
                        onClick={() => {
                          setPanel("l");
                          setFocus({ panel: "l", id: l.repaymentId });
                        }}
                        className={cn(ROW, on && ROW_ON)}
                      >
                        <div className="flex items-center gap-2">
                          <span className={DATE}>{shortDate(l.date)}</span>
                          <span className="min-w-0 flex-1 truncate">
                            {by === "event" ? <span className="text-muted-foreground">{l.person} · </span> : null}
                            {l.memo || <span className="text-muted-foreground italic">no memo</span>}
                          </span>
                          <Amount value={l.amount} className="shrink-0" />
                        </div>
                        <div className="mt-1 flex items-start gap-2 pl-14">
                          <div className="min-w-0 flex-1 space-y-1">
                            {l.expense ? (
                              <p className="flex items-center gap-1.5 text-xs">
                                <span className="text-muted-foreground">for</span>
                                <span className="truncate font-medium">{l.expense.label}</span>
                                <span className="shrink-0 text-muted-foreground tabular-nums">
                                  {shortDate(l.expense.date)} · {money(-l.expense.amount)}
                                </span>
                                {l.score !== null ? (
                                  <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                                    {Math.round(l.score * 100)}%
                                  </span>
                                ) : null}
                              </p>
                            ) : null}
                            <Chips chips={l.chips} tone="warn" />
                            <Evidence rows={l.evidence} />
                            {l.candidates.length ? (
                              <ul className="space-y-0.5 text-xs">
                                {l.candidates.map((c, i) => (
                                  <li key={c.id} className="flex items-center gap-2">
                                    <span className="w-10 shrink-0 tabular-nums text-muted-foreground">
                                      {shortDate(c.date)}
                                    </span>
                                    <span className="min-w-0 flex-1 truncate">
                                      {c.label} <span className="text-muted-foreground">· {c.why}</span>
                                    </span>
                                    <span className="shrink-0 tabular-nums">{money(-c.amount)}</span>
                                    <Button
                                      size="xs" variant={i === 0 ? "outline" : "ghost"}
                                      onClick={() => decide([{ ...l, candidates: [c] }], "confirmed")}
                                    >
                                      Link
                                    </Button>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </div>
                          {l.expense ? (
                            <div className="flex shrink-0 items-center">
                              <Button
                                size="icon-xs" variant="ghost" title="Confirm (a)" aria-label="Confirm link"
                                onClick={() => decide([l], "confirmed")}
                              >
                                <Check />
                              </Button>
                              <Button
                                size="icon-xs" variant="ghost" title="Reject (r)" aria-label="Reject link"
                                onClick={() => decide([l], "rejected")}
                              >
                                <X />
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  }) : null}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
