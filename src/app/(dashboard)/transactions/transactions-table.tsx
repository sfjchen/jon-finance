/**
 * Transactions list: search, account, category and transfer filters (kept in the URL so a view survives reload
 * and Back), sortable Date and Amount columns, 100 rows a page, and the category picker on each row. Keyboard,
 * as in Gmail and Linear: j/k move a row cursor, c or Enter categorizes, a accepts a suggestion, x selects for the
 * bulk bar (categorize or accept many at once), o opens every row from that merchant, [ and ] page, Esc clears.
 * Every change shows at once and offers Undo (also "z").
 */
"use client";

import { useMemo, useRef, useState, useTransition, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Check, ChevronsUpDown, Lock } from "lucide-react";
import { toast } from "sonner";
import { Amount } from "@/components/amount";
import { CategoryBadge } from "@/components/category-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Keys } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { longDate, shortDate } from "@/lib/format";
import { done } from "@/lib/undo";
import { useKeys } from "@/lib/use-keys";
import { cn } from "@/lib/utils";
import { restorePayments, saveShared, sortPayments, type PaymentState } from "../reimbursements/actions";
import { setTransactionCategory, toggleTransfer } from "./actions";

export interface TxnRow {
  id: string;
  posted_date: string;
  amount: number;
  raw_description: string;
  merchant_raw: string | null;
  merchant_norm: string;
  category_id: string | null;
  category_source: string;
  category_confidence: number | null;
  needs_review: boolean;
  is_transfer: boolean;
  pending: boolean;
  logo_url: string | null;
  account_id: string;
  account_label: string;
}

interface Category { id: string; parent_id: string | null; name: string; color: string; kind: string }
interface Account { id: string; name: string; institution_name: string; mask: string | null }

const PAGE = 100;
type Sort = "date-desc" | "date-asc" | "amount-desc" | "amount-asc";
/** Dates in the current year drop the year, older ones keep it. */
const THIS_YEAR = String(new Date().getFullYear());

/** Filter values read from the URL on load: `account`, `cat` (a primary, or "none") and `transfers=1`. */
export interface TableInit { account?: string; cat?: string; transfers?: boolean; sort?: string }

/** Writes 1 search param in place (no navigation), so filters survive reload and Back. */
const setParam = (k: string, v: string | null) => {
  const u = new URL(window.location.href);
  if (v) u.searchParams.set(k, v);
  else u.searchParams.delete(k);
  window.history.replaceState(null, "", u);
};

/** The row's state before a decision, which Undo restores. */
const before = (r: TxnRow): PaymentState => ({
  id: r.id, category_id: r.category_id, category_confidence: r.category_confidence, needs_review: r.needs_review,
  category_source: r.category_source as PaymentState["category_source"],
});

export function TransactionsTable({ rows, categories, accounts, reviewOnly, initialQ = "", init = {} }: {
  rows: TxnRow[]; categories: Category[]; accounts: Account[]; reviewOnly: boolean; initialQ?: string;
  init?: TableInit;
}) {
  const router = useRouter();
  const [search, setSearch] = useState(initialQ);
  const [accountId, setAccountId] = useState<string>(init.account ?? "all");
  const [primary, setPrimary] = useState<string>(init.cat ?? "all");
  const [showTransfers, setShowTransfers] = useState(!!init.transfers);
  const [sort, setSort] = useState<Sort>((["date-asc", "amount-desc", "amount-asc"] as const)
    .find((x) => x === init.sort) ?? "date-desc");
  const [page, setPage] = useState(0);
  const [local, setLocal] = useState<Record<string, Partial<TxnRow>>>({});
  const [cursor, setCursor] = useState(-1);
  const [picker, setPicker] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const body = useRef<HTMLTableSectionElement>(null);

  const catById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const primaries = useMemo(() => categories.filter((c) => c.parent_id === null), [categories]);

  const filtered = useMemo(() => {
    const s = search.trim().toUpperCase();
    const out = rows
      .map((r) => ({ ...r, ...(local[r.id] ?? {}) }))
      .filter((r) => (showTransfers ? true : !r.is_transfer))
      .filter((r) => accountId === "all" || r.account_id === accountId)
      .filter((r) => {
        if (primary === "all") return true;
        const c = r.category_id ? catById.get(r.category_id) : undefined;
        const p = c ? (c.parent_id ?? c.id) : null;
        return primary === "none" ? !c : p === primary;
      })
      .filter((r) => !s || r.merchant_norm.includes(s) || r.raw_description.toUpperCase().includes(s) ||
        r.account_label.toUpperCase().includes(s));
    // Rows arrive newest first, so only the other orders sort; ties keep that order.
    if (sort === "date-asc") out.reverse();
    else if (sort !== "date-desc") out.sort((a, b) => (sort === "amount-asc" ? a.amount - b.amount : b.amount - a.amount));
    return out;
  }, [rows, local, search, accountId, primary, showTransfers, catById, sort]);

  const pageRows = filtered.slice(page * PAGE, (page + 1) * PAGE);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const cur = pageRows[cursor];

  /** Resets the page, cursor and selection after a filter or sort change. */
  const reset = () => {
    setPage(0);
    setCursor(-1);
    setSelected(new Set());
  };

  const patch = useCallback((id: string, p: Partial<TxnRow>) => setLocal((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), ...p } })), []);
  const [, startAccept] = useTransition();
  const canAccept = (r: TxnRow) => r.needs_review && !!r.category_id && !r.is_transfer;
  // Review mode: a row with a category and the review flag carries a suggestion the owner can accept as is.
  const suggested = reviewOnly ? pageRows.filter(canAccept) : [];

  /**
   * Files rows under a category (their own suggestion when `category` is omitted) as the owner's choice, which
   * the engine learns from, patches them at once, and offers Undo.
   */
  const file = (list: TxnRow[], category?: string) => {
    if (!list.length) return;
    const prev = list.map(before);
    const to = (r: TxnRow) => category ?? r.category_id!;
    for (const r of list) patch(r.id, { category_id: to(r), category_source: "user", needs_review: false });
    startAccept(async () => {
      const res = await sortPayments({ items: list.map((r) => ({ id: r.id, category: to(r) })), bulk: list.length > 1 });
      if (!res.ok) {
        for (const p of prev) patch(p.id, p);
        toast.error(res.error);
        return;
      }
      const n = list.length;
      const what = category ? `Filed ${n} under ${catById.get(category)?.name ?? category}` : `Accepted ${n} suggestion${n > 1 ? "s" : ""}`;
      done(n > 1 || category ? what : "Accepted suggestion", () => startAccept(async () => {
        const u = await restorePayments({ items: prev });
        if (!u.ok) toast.error(u.error);
        else for (const p of prev) patch(p.id, p);
      }));
    });
  };

  /** Moves the cursor by `step` rows (clamped) and scrolls it into view. */
  const move = (step: number) => {
    const at = Math.max(0, Math.min(pageRows.length - 1, (cursor < 0 && step < 0 ? 0 : cursor) + step));
    setCursor(at);
    body.current?.querySelectorAll("tr")[at]?.scrollIntoView({ block: "nearest" });
  };
  const toggleSel = (id: string) => setSelected((s) => {
    const n = new Set(s);
    if (!n.delete(id)) n.add(id);
    return n;
  });
  const flip = (p: number) => {
    setPage(p);
    setCursor(-1);
  };

  useKeys((k) => {
    if (k === "j" || k === "ArrowDown") move(1);
    else if (k === "k" || k === "ArrowUp") move(-1);
    // Enter belongs to a focused link or button; only on the bare page does it open the cursor row's picker.
    else if ((k === "c" || (k === "Enter" && document.activeElement === document.body)) && cur) setPicker(cur.id);
    else if (k === "a" && cur && canAccept(cur)) {
      file([cur]);
      move(1);
    } else if (k === "x" && cur) toggleSel(cur.id);
    else if (k === "o" && cur) router.push(`/transactions?merchant=${encodeURIComponent(cur.merchant_norm)}`);
    else if (k === "[" && page > 0) flip(page - 1);
    else if (k === "]" && page < pages - 1) flip(page + 1);
    else if (k === "Escape" && (selected.size || cursor >= 0)) {
      if (selected.size) setSelected(new Set());
      else setCursor(-1);
    } else return false;
    return true;
  });

  const picked = filtered.filter((r) => selected.has(r.id));
  const sortHead = (col: "date" | "amount", label: string, className: string) => {
    const on = sort.startsWith(col);
    const next: Sort = on ? (sort.endsWith("desc") ? `${col}-asc` : `${col}-desc`) : `${col}-desc`;
    return (
      <TableHead className={className} aria-sort={on ? (sort.endsWith("asc") ? "ascending" : "descending") : "none"}>
        <button
          type="button"
          className={cn("inline-flex items-center gap-0.5 hover:text-foreground", on && "text-foreground")}
          onClick={() => {
            setSort(next);
            setParam("sort", next === "date-desc" ? null : next);
            reset();
          }}
        >
          {label}
          {on ? (sort.endsWith("asc") ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />) : null}
        </button>
      </TableHead>
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <form
          onSubmit={(e) => {
            // Enter searches every row on the server; typing filters the rows already loaded.
            e.preventDefault();
            const p = new URLSearchParams(window.location.search);
            if (search.trim()) p.set("q", search.trim());
            else p.delete("q");
            router.push(`/transactions${p.size ? `?${p}` : ""}`);
          }}
        >
          <div className="relative">
            <Input
              data-search placeholder="Search, Enter for all history" value={search} className="h-8 w-64 pr-7 text-sm"
              aria-keyshortcuts="/"
              onChange={(e) => { setSearch(e.target.value); reset(); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") e.currentTarget.blur();
              }}
            />
            <Keys keys={["/"]} className="pointer-events-none absolute right-1.5 top-1.5 hidden md:inline-flex" />
          </div>
        </form>
        <Select value={accountId} onValueChange={(v) => { setAccountId(v); setParam("account", v === "all" ? null : v); reset(); }}>
          <SelectTrigger className="h-8 w-56 text-sm"><SelectValue placeholder="Account" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All accounts</SelectItem>
            {accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.institution_name} · {a.name}{a.mask ? ` ••${a.mask}` : ""}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={primary} onValueChange={(v) => { setPrimary(v); setParam("cat", v === "all" ? null : v); reset(); }}>
          <SelectTrigger className="h-8 w-48 text-sm"><SelectValue placeholder="Category" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All categories</SelectItem>
            <SelectItem value="none">Uncategorized</SelectItem>
            {primaries.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="flex items-center gap-2 ml-1">
          <Switch
            id="transfers" checked={showTransfers}
            onCheckedChange={(v) => { setShowTransfers(v); setParam("transfers", v ? "1" : null); reset(); }}
          />
          <Label htmlFor="transfers" className="text-xs text-muted-foreground">Show transfers</Label>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button asChild variant={reviewOnly ? "default" : "outline"} size="sm">
            <Link href={reviewOnly ? "/transactions" : "/transactions?review=1"}>{reviewOnly ? "Exit review" : "Review queue"}</Link>
          </Button>
        </div>
      </div>

      {reviewOnly ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="tabular-nums">{suggested.length} rows on this page have a suggested category.</span>
          <Button size="xs" variant="outline" disabled={!suggested.length} onClick={() => file(suggested)}>
            Accept all {suggested.length}
          </Button>
          <Link href="/reimbursements" className="ml-auto underline underline-offset-2">
            Payments to people sort faster in the review workspace
          </Link>
        </div>
      ) : null}
      <div className="rounded-lg border border-border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-8 pr-0">
                <input
                  type="checkbox" aria-label="Select every row on this page" className="size-3.5 accent-primary align-middle"
                  checked={pageRows.length > 0 && pageRows.every((r) => selected.has(r.id))}
                  ref={(el) => {
                    if (el) el.indeterminate = pageRows.some((r) => selected.has(r.id)) && !pageRows.every((r) => selected.has(r.id));
                  }}
                  onChange={(e) => setSelected(e.target.checked ? new Set(pageRows.map((r) => r.id)) : new Set())}
                />
              </TableHead>
              {sortHead("date", "Date", "w-24 text-xs")}
              <TableHead className="text-xs">Merchant</TableHead>
              <TableHead className="hidden lg:table-cell text-xs">Account</TableHead>
              <TableHead className="w-48 text-xs">Category</TableHead>
              {sortHead("amount", "Amount", "w-28 text-right text-xs [&>button]:ml-auto [&>button]:flex")}
            </TableRow>
          </TableHeader>
          <TableBody ref={body}>
            {pageRows.map((r, i) => {
              const c = r.category_id ? catById.get(r.category_id) : undefined;
              const sel = selected.has(r.id);
              return (
                <TableRow
                  key={r.id} data-state={sel ? "selected" : undefined} aria-current={i === cursor ? "true" : undefined}
                  onClick={() => setCursor(i)}
                  className={cn("text-[13.5px] scroll-mt-10", r.pending && "opacity-60", r.is_transfer && "text-muted-foreground",
                    i === cursor && "bg-muted/60 shadow-[inset_2px_0_0_var(--color-primary)]")}
                >
                  <TableCell className="pr-0">
                    <input
                      type="checkbox" aria-label={`Select ${r.merchant_norm}`} className="size-3.5 accent-primary align-middle"
                      checked={sel} onChange={() => toggleSel(r.id)} onClick={(e) => e.stopPropagation()}
                    />
                  </TableCell>
                  <TableCell className="tabular-nums text-muted-foreground whitespace-nowrap">{r.posted_date.slice(0, 4) === THIS_YEAR ? shortDate(r.posted_date) : longDate(r.posted_date)}</TableCell>
                  <TableCell className="max-w-[320px]">
                    <div className="flex items-center gap-2 min-w-0">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {r.logo_url ? <img src={r.logo_url} alt="" className="size-5 rounded-sm shrink-0" /> : <span className="size-5 rounded-sm bg-muted shrink-0" />}
                      <div className="min-w-0">
                        <Link
                          href={`/transactions?merchant=${encodeURIComponent(r.merchant_norm)}`}
                          className="block truncate hover:underline underline-offset-2" title="Every row from this merchant (o)"
                        >
                          {r.merchant_raw ?? titleCase(r.merchant_norm)}
                        </Link>
                        <p className="truncate text-xs text-muted-foreground">{r.raw_description}{r.pending ? " · pending" : ""}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="hidden lg:table-cell text-xs text-muted-foreground truncate max-w-[220px]">{r.account_label}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-1">
                      {reviewOnly && canAccept(r) ? (
                        <Button
                          size="icon-xs" variant="ghost" aria-label="Accept suggested category" title="Accept suggestion (a)"
                          onClick={() => file([r])}
                        >
                          <Check />
                        </Button>
                      ) : null}
                      <CategoryPicker
                        row={r}
                        category={c}
                        categories={categories}
                        open={picker === r.id}
                        onOpenChange={(o) => setPicker(o ? r.id : null)}
                        onChange={(categoryId, applyToMerchant) => {
                          const prev = before(r);
                          patch(r.id, { category_id: categoryId, category_source: "user", needs_review: false });
                          return setTransactionCategory({ transactionId: r.id, categoryId, applyToMerchant }).then((res) => {
                            if (!res.ok) patch(r.id, prev);
                            // A merchant-wide change also saved a rule, which 1 row's undo cannot take back.
                            else if (!applyToMerchant) {
                              done(`Filed under ${catById.get(categoryId ?? "")?.name ?? "no category"}`, () => {
                                patch(r.id, prev);
                                void restorePayments({ items: [prev] });
                              });
                            }
                            return res;
                          });
                        }}
                        onToggleTransfer={(v) => {
                          patch(r.id, { is_transfer: v });
                          return toggleTransfer({ transactionId: r.id, isTransfer: v });
                        }}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="text-right"><Amount value={r.amount} /></TableCell>
                </TableRow>
              );
            })}
            {pageRows.length === 0 ? (
              <TableRow><TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">No transactions match.</TableCell></TableRow>
            ) : null}
          </TableBody>
        </Table>
      </div>

      {selected.size ? (
        <div
          role="toolbar" aria-label="Bulk actions"
          className="sticky bottom-20 z-30 mx-auto flex w-fit items-center gap-2 rounded-lg border border-border bg-popover px-3 py-1.5 text-xs shadow-md md:bottom-4"
        >
          <span className="tabular-nums font-medium">{selected.size} selected</span>
          <Popover open={bulkOpen} onOpenChange={setBulkOpen}>
            <PopoverTrigger asChild><Button size="xs" variant="outline">Categorize…</Button></PopoverTrigger>
            <PopoverContent className="w-80 p-0" align="center" side="top">
              <CategoryList
                categories={categories}
                onPick={(id) => {
                  setBulkOpen(false);
                  file(picked.filter((r) => !r.is_transfer), id);
                  setSelected(new Set());
                }}
              />
            </PopoverContent>
          </Popover>
          {picked.some(canAccept) ? (
            <Button size="xs" variant="outline" onClick={() => { file(picked.filter(canAccept)); setSelected(new Set()); }}>
              Accept {picked.filter(canAccept).length} suggestion{picked.filter(canAccept).length > 1 ? "s" : ""}
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={() => setSelected(new Set())}>Clear <Keys keys={["esc"]} /></Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums">{filtered.length} transactions</span>
        <span className="hidden items-center gap-2 lg:flex">
          <Keys keys={["j", "k"]} /> move <Keys keys={["c"]} /> categorize <Keys keys={["x"]} /> select
          <Keys keys={["o"]} /> merchant <Keys keys={["?"]} /> all
        </span>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={page === 0} onClick={() => flip(page - 1)} title="Previous page ([)">Prev</Button>
          <span className="tabular-nums">{page + 1} / {pages}</span>
          <Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => flip(page + 1)} title="Next page (])">Next</Button>
        </div>
      </div>
    </div>
  );
}

/** Searchable list of every category, grouped under its primary; `current` gets a check. */
function CategoryList({ categories, current, onPick }: {
  categories: Category[]; current?: string | null; onPick: (id: string) => void;
}) {
  const grouped = useMemo(() => {
    const byParent = new Map<string, Category[]>();
    for (const c of categories) if (c.parent_id) byParent.set(c.parent_id, [...(byParent.get(c.parent_id) ?? []), c]);
    return categories.filter((c) => !c.parent_id).map((p) => ({ parent: p, children: byParent.get(p.id) ?? [] }));
  }, [categories]);
  return (
    <Command>
      <CommandInput placeholder="Search categories…" autoFocus />
      <CommandList className="max-h-72">
        <CommandEmpty>No category.</CommandEmpty>
        {grouped.map(({ parent, children }) => (
          <CommandGroup key={parent.id} heading={parent.name}>
            {[parent, ...children].map((c) => (
              <CommandItem key={c.id} value={`${parent.name} ${c.name} ${c.id}`} onSelect={() => onPick(c.id)}>
                <span className="size-2 rounded-full" style={{ backgroundColor: c.color }} />
                {c.name}
                {c === parent ? <span className="text-muted-foreground text-xs">(general)</span> : null}
                {current === c.id ? <Check className="ml-auto size-4" /> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </Command>
  );
}

function CategoryPicker({ row, category, categories, open, onOpenChange: setOpen, onChange, onToggleTransfer }: {
  row: TxnRow;
  category: Category | undefined;
  categories: Category[];
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onChange: (categoryId: string | null, applyToMerchant: boolean) => Promise<{ ok: boolean; error?: string; merchantUpdated?: number }>;
  onToggleTransfer: (v: boolean) => Promise<{ ok: boolean; error?: string }>;
}) {
  const [applyAll, setApplyAll] = useState(true);
  const [owed, setOwed] = useState("");
  const [pending, startTransition] = useTransition();

  const pick = (id: string) => {
    setOpen(false);
    startTransition(async () => {
      const res = await onChange(id, applyAll);
      if (!res.ok) toast.error(res.error ?? "Update failed");
      else if (res.merchantUpdated && res.merchantUpdated > 1) toast.success(`Updated ${res.merchantUpdated} transactions for ${titleCase(row.merchant_norm)}`);
    });
  };

  const sourceLabel = row.category_source === "user" ? <Lock className="size-3" /> : row.category_source;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className={cn("flex w-full items-center justify-between gap-2 rounded-md px-1 py-0.5 hover:bg-muted/60 text-left", pending && "opacity-60")}>
          <span className="flex items-center gap-1.5 min-w-0">
            {row.is_transfer ? <Badge variant="secondary" className="text-[10px]">transfer</Badge> : <CategoryBadge name={category?.name} color={category?.color} />}
            {row.needs_review ? <Badge variant="outline" className="text-[10px] border-warn/60 text-warn">review</Badge> : null}
          </span>
          <span className="flex items-center gap-1 text-[10px] text-muted-foreground shrink-0">{sourceLabel}<ChevronsUpDown className="size-3" /></span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-80 p-0" align="start">
        <CategoryList categories={categories} current={row.category_id} onPick={pick} />
        <div className="border-t border-border p-2 space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor={`apply-${row.id}`} className="text-xs">Apply to all “{titleCase(row.merchant_norm)}”</Label>
            <Switch id={`apply-${row.id}`} checked={applyAll} onCheckedChange={setApplyAll} />
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor={`transfer-${row.id}`} className="text-xs">Mark as transfer</Label>
            <Switch id={`transfer-${row.id}`} checked={row.is_transfer} onCheckedChange={(v) => { setOpen(false); startTransition(async () => { const res = await onToggleTransfer(v); if (!res.ok) toast.error(res.error ?? "Update failed"); }); }} />
          </div>
          {row.amount < 0 && !row.is_transfer ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                setOpen(false);
                const total = /^\$?\d+(\.\d{1,2})?$/.test(owed.trim()) ? Number(owed.trim().replace("$", "")) : null;
                startTransition(async () => {
                  const res = await saveShared({ transactionId: row.id, expectedBack: total, shares: total === null ? owed : "", writtenOff: false });
                  if (!res.ok) toast.error(res.error);
                  else toast.success("Tracking what friends owe on Reimbursements");
                });
              }}
            >
              <Input value={owed} onChange={(e) => setOwed(e.target.value)} placeholder="Friends owe: 75, or Alex 25, Sam 50" aria-label="Friends owe you" className="h-7 text-xs" />
              <Button type="submit" size="xs" variant="outline" disabled={!owed.trim()}>Save</Button>
            </form>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/\b\w/g, (m) => m.toUpperCase());
}
