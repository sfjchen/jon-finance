"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTheme } from "next-themes";
import {
  LayoutDashboard, ArrowLeftRight, Waves, CreditCard, HandCoins, TrendingUp, Landmark, Repeat, Settings, Search, Wallet, Moon, Sun, LogOut, Menu,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Keys } from "@/components/ui/kbd";

/**
 * Sidebar sections, in the order money questions come up: what happened, what it means, where it lives. `key` is
 * the letter after "g" that jumps to the page (g h = Home), shared with the ⌘K menu.
 */
export const GROUPS = [
  { title: "Overview", items: [
    { href: "/", label: "Home", icon: LayoutDashboard, key: "h" },
    { href: "/transactions", label: "Transactions", icon: ArrowLeftRight, key: "t" },
    { href: "/reimbursements", label: "Reimbursements", icon: HandCoins, key: "r" },
  ] },
  { title: "Analysis", items: [
    { href: "/cash-flow", label: "Cash flow", icon: Waves, key: "c" },
    { href: "/recurring", label: "Recurring", icon: Repeat, key: "u" },
    { href: "/cards", label: "Cards", icon: CreditCard, key: "d" },
    { href: "/investments", label: "Investments", icon: TrendingUp, key: "i" },
    { href: "/net-worth", label: "Net worth", icon: Landmark, key: "n" },
  ] },
  { title: "Manage", items: [
    { href: "/accounts", label: "Accounts", icon: Wallet, key: "a" },
    { href: "/settings", label: "Settings", icon: Settings, key: "s" },
  ] },
] as const;
export const NAV = GROUPS.flatMap((g) => [...g.items]);

const MOBILE = ["/", "/transactions", "/cash-flow", "/investments"];

/** Opens the ⌘K menu, which lists every page, for the sidebar search box and the phone bar's More button. */
const openPalette = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));

export function AppSidebar({ email }: { email: string }) {
  const pathname = usePathname();
  const { resolvedTheme, setTheme } = useTheme();
  const isActive = (href: string) => (href === "/" ? pathname === "/" : pathname.startsWith(href));

  return (
    <>
      <aside className="hidden md:flex w-56 shrink-0 flex-col border-r border-border bg-sidebar text-sidebar-foreground sticky top-0 h-screen">
        <div className="px-5 py-4 border-b border-sidebar-border">
          <Link href="/" className="flex items-center gap-2 text-[16px] font-semibold tracking-tight">
            <span className="size-5 rounded-sm bg-primary text-primary-foreground text-[11px] font-bold grid place-items-center">$</span>
            personal-finance
          </Link>
          <p className="text-xs text-muted-foreground mt-1 truncate">{email}</p>
        </div>
        <nav className="flex-1 px-3 py-3 space-y-4 overflow-y-auto">
          <button
            type="button"
            onClick={openPalette}
            className="flex w-full items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Search className="size-4" strokeWidth={1.75} /> Search
            <Keys keys={["mod", "k"]} className="ml-auto" />
          </button>
          {GROUPS.map((g) => (
            <div key={g.title} className="space-y-0.5">
              <p className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground/80">{g.title}</p>
              {g.items.map(({ href, label, icon: Icon, key }) => (
                <Link
                  key={href}
                  href={href}
                  title={`${label} (g then ${key})`}
                  aria-keyshortcuts={`g ${key}`}
                  aria-current={isActive(href) ? "page" : undefined}
                  className={cn(
                    "flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors",
                    isActive(href) ?
                        "bg-sidebar-accent text-sidebar-accent-foreground font-semibold" :
                        "text-foreground/75 hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Icon className="size-4" strokeWidth={1.75} />
                  {label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <div className="px-3 py-3 border-t border-border flex items-center justify-between">
          <Button variant="ghost" size="icon-sm" aria-label="Toggle theme" onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
            {resolvedTheme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </Button>
          <form action="/auth/signout" method="post">
            <Button variant="ghost" size="sm" type="submit" className="text-muted-foreground">
              <LogOut className="size-4" /> Sign out
            </Button>
          </form>
        </div>
      </aside>

      <nav className="md:hidden fixed bottom-3 inset-x-3 z-40 rounded-xl border border-border bg-background/95 backdrop-blur shadow-sm flex justify-around py-1.5">
        {NAV.filter((n) => MOBILE.includes(n.href)).map(({ href, label, icon: Icon }) => (
          <Link key={href} href={href} aria-label={label} className={cn("flex flex-col items-center gap-0.5 px-3 py-1.5 min-w-11 text-[10px]", isActive(href) ? "text-primary font-semibold" : "text-muted-foreground")}>
            <Icon className="size-5" strokeWidth={1.75} />
            {label}
          </Link>
        ))}
        <button
          type="button" onClick={openPalette}
          className="flex min-w-11 flex-col items-center gap-0.5 px-3 py-1.5 text-[10px] text-muted-foreground"
        >
          <Menu className="size-5" strokeWidth={1.75} />
          More
        </button>
      </nav>
    </>
  );
}
