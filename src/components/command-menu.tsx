/**
 * ⌘K menu and the global keyboard shortcuts. ⌘K (or Ctrl+K) opens a palette that jumps to any page or ticker,
 * searches transactions for the typed text, opens any typed ticker, and runs actions (sync, theme, shortcuts).
 * Outside text fields: "g" then a page letter jumps there (g t = Transactions, with a "g" chip while it waits),
 * "/" focuses the page's search box (an element marked `data-search`, else the palette), "?" or ⌘/ opens the
 * shortcut list, and "z" or ⌘Z undoes the last change that offered Undo. Tickers load on first open, so the menu
 * costs nothing until used.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { Keyboard, LineChart, Moon, RefreshCw, Search } from "lucide-react";
import {
  Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut,
} from "@/components/ui/command";
import { Keys } from "@/components/ui/kbd";
import { NAV } from "@/components/app-sidebar";
import { ShortcutHelp } from "@/components/shortcut-help";
import { syncAll } from "@/app/(dashboard)/accounts/sync-button";
import { listTickers } from "@/app/(dashboard)/investments/[ticker]/actions";
import { taken, typing } from "@/lib/use-keys";
import { undoLast } from "@/lib/undo";

const TICKER = /^[A-Za-z][A-Za-z0-9.-]{0,9}$/;

/** Renders the palette and installs the global shortcuts. */
export function CommandMenu() {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [tickers, setTickers] = useState<Array<{ ticker: string; name: string }> | null>(null);
  const [help, setHelp] = useState(false);
  const [gWait, setGWait] = useState(false);
  const pendingG = useRef(0);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearG = () => {
      pendingG.current = 0;
      setGWait(false);
    };
    const on = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && k === "k") {
        e.preventDefault();
        setOpen((o) => !o);
        return;
      }
      if (mod && e.key === "/") {
        e.preventDefault();
        setHelp((h) => !h);
        return;
      }
      // ⌘Z belongs to a text field's own undo; elsewhere it reverses the last change, as "z" does.
      if (mod && k === "z" && !e.shiftKey && !typing(e) && undoLast()) {
        e.preventDefault();
        return;
      }
      if (taken(e)) return;
      if (pendingG.current && Date.now() - pendingG.current < 1000) {
        const page = NAV.find((n) => n.key === e.key);
        clearG();
        // Marks the key handled so page shortcuts (n = new note) skip it.
        e.preventDefault();
        if (page) router.push(page.href);
        return;
      }
      if (e.key === "?") setHelp(true);
      else if (e.key === "/") {
        const box = [...document.querySelectorAll<HTMLElement>("[data-search]")].find((x) => x.offsetParent);
        if (box) box.focus();
        else setOpen(true);
      } else if (e.key === "z") {
        if (!undoLast()) return;
      } else if (e.key === "g") {
        pendingG.current = Date.now();
        setGWait(true);
        clearTimeout(timer);
        timer = setTimeout(clearG, 1000);
      } else return;
      e.preventDefault();
    };
    // Capture runs before the pages' own listeners on window.
    window.addEventListener("keydown", on, true);
    return () => {
      window.removeEventListener("keydown", on, true);
      clearTimeout(timer);
    };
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
    <>
    {gWait ? (
      <div
        aria-live="polite"
        className="fixed bottom-20 right-4 z-50 flex items-center gap-1.5 rounded-md border border-border bg-popover px-2 py-1 text-xs text-muted-foreground shadow-sm md:bottom-4"
      >
        <Keys keys={["g"]} /> then a page letter
      </div>
    ) : null}
    <ShortcutHelp open={help} onOpenChange={setHelp} />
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
                <CommandShortcut><Keys keys={["g", n.key]} /></CommandShortcut>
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
            <CommandItem value="action keyboard shortcuts help" onSelect={() => go(() => setHelp(true))}>
              <Keyboard /> Keyboard shortcuts
              <CommandShortcut><Keys keys={["?"]} /></CommandShortcut>
            </CommandItem>
            <CommandItem
              value="action toggle dark light theme"
              onSelect={() => go(() => setTheme(resolvedTheme === "dark" ? "light" : "dark"))}
            >
              <Moon /> Toggle dark mode
            </CommandItem>
          </CommandGroup>
        </CommandList>
        <p className="flex items-center gap-3 border-t border-border px-3 py-2 text-[11px] text-muted-foreground">
          <span className="flex items-center gap-1"><Keys keys={["enter"]} /> open</span>
          <span className="flex items-center gap-1"><Keys keys={["esc"]} /> close</span>
          <span className="ml-auto flex items-center gap-1"><Keys keys={["?"]} /> all shortcuts</span>
        </p>
      </Command>
    </CommandDialog>
    </>
  );
}
