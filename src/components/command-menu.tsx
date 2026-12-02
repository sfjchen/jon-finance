/**
 * ⌘K menu and keyboard navigation for the dashboard. ⌘K (or Ctrl+K) opens a palette that jumps to any page or
 * ticker, searches transactions for the typed text, opens any typed ticker, and runs actions (sync, theme).
 * Outside text fields, "g" then a page letter jumps straight there (g t = Transactions) and "?" opens the palette
 * on its shortcut list. Tickers load on first open, so the menu costs nothing until used.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { LineChart, Moon, RefreshCw, Search } from "lucide-react";
import {
  Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut,
} from "@/components/ui/command";
import { NAV } from "@/components/app-sidebar";
import { syncAll } from "@/app/(dashboard)/accounts/sync-button";
import { listTickers } from "@/app/(dashboard)/investments/[ticker]/actions";

const TICKER = /^[A-Za-z][A-Za-z0-9.-]{0,9}$/;

/** True when the key event comes from a field that takes typing, where shortcuts must stay out of the way. */
const typing = (e: KeyboardEvent) =>
  e.metaKey || e.ctrlKey || e.altKey ||
    !!(e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable], [role=dialog]");

/** Renders the palette and installs the global shortcuts. */
export function CommandMenu() {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [tickers, setTickers] = useState<Array<{ ticker: string; name: string }> | null>(null);
  const pendingG = useRef(0);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
        return;
      }
      if (typing(e)) return;
      if (e.key === "?") {
        e.preventDefault();
        setOpen(true);
      } else if (e.key === "g") pendingG.current = Date.now();
      else if (Date.now() - pendingG.current < 1000) {
        const page = NAV.find((n) => n.key === e.key);
        pendingG.current = 0;
        if (page) router.push(page.href);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [router]);

  useEffect(() => {
    if (open && tickers === null) listTickers().then(setTickers, () => setTickers([]));
  }, [open, tickers]);

  const go = useCallback((fn: () => void) => {
    setOpen(false);
    setText("");
    fn();
  }, []);
  const to = (href: string) => go(() => router.push(href));
  const q = text.trim();
  const typed = q.toUpperCase();

  return (
    <CommandDialog open={open} onOpenChange={setOpen} title="Go to" description="Jump to a page, ticker or action">
      <Command>
        <CommandInput value={text} onValueChange={setText} placeholder="Page, ticker, or search transactions…" />
        <CommandList>
          <CommandEmpty>No match.</CommandEmpty>
          {q ? (
            <CommandGroup heading="Search">
              <CommandItem value={`search ${q}`} onSelect={() => to(`/transactions?q=${encodeURIComponent(q)}`)}>
                <Search /> Transactions matching &ldquo;{q}&rdquo;
              </CommandItem>
              {TICKER.test(q) && !tickers?.some((t) => t.ticker === typed) ? (
                <CommandItem value={`ticker ${typed} open`} onSelect={() => to(`/investments/${typed}`)}>
                  <LineChart /> Open {typed}
                </CommandItem>
              ) : null}
            </CommandGroup>
          ) : null}
          <CommandGroup heading="Pages">
            {NAV.map((n) => (
              <CommandItem key={n.href} value={`page ${n.label}`} onSelect={() => to(n.href)}>
                <n.icon /> {n.label}
                <CommandShortcut>g {n.key}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
          {tickers?.length ? (
            <CommandGroup heading="Tickers">
              {tickers.map((t) => (
                <CommandItem
                  key={t.ticker} value={`ticker ${t.ticker} ${t.name}`}
                  onSelect={() => to(`/investments/${encodeURIComponent(t.ticker)}`)}
                >
                  <span className="w-14 font-mono font-medium">{t.ticker}</span>
                  <span className="truncate text-muted-foreground">{t.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null}
          <CommandGroup heading="Actions">
            <CommandItem value="action sync all accounts" onSelect={() => go(() => syncAll(() => router.refresh()))}>
              <RefreshCw /> Sync all accounts
            </CommandItem>
            <CommandItem
              value="action toggle dark light theme"
              onSelect={() => go(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}
            >
              <Moon /> Toggle dark mode
            </CommandItem>
          </CommandGroup>
        </CommandList>
        <p className="border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
          ⌘K open · g + letter jump · 1-5 chart range · n new note · ⌘↵ save · Esc close
        </p>
      </Command>
    </CommandDialog>
  );
}
