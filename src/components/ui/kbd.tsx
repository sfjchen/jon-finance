/**
 * Keyboard key chip (shadcn's Kbd): one key per chip, grouped with KbdGroup. "mod" shows as ⌘ on Apple devices
 * and Ctrl elsewhere, so hints match the key the shortcut handlers accept.
 */
"use client";

import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";

/** Reads whether the device is an Apple one once on the client; the server renders ⌘. */
function useApple(): boolean {
  return useSyncExternalStore(() => () => {}, () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent),
    () => true);
}

const GLYPH: Record<string, string> = { enter: "↵", shift: "⇧", alt: "⌥", up: "↑", down: "↓", left: "←", right: "→",
  esc: "Esc" };

/** Renders 1 key; `mod` becomes ⌘ or Ctrl. */
export function Kbd({ k, className }: { k: string; className?: string }) {
  const apple = useApple();
  const label = k === "mod" ? (apple ? "⌘" : "Ctrl") : GLYPH[k] ?? (k.length === 1 ? k.toUpperCase() : k);
  return (
    <kbd
      data-slot="kbd"
      className={cn("pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center rounded " +
        "border border-border bg-muted px-1 font-sans text-[11px] font-medium text-muted-foreground", className)}
    >
      {label}
    </kbd>
  );
}

/**
 * Renders a shortcut such as ["mod", "k"] (pressed together) or ["g", "t"] (pressed in turn, joined by "then").
 */
export function Keys({ keys, seq = false, className }: { keys: readonly string[]; seq?: boolean; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-0.5", className)}>
      {keys.map((k, i) => (
        <span key={i} className="inline-flex items-center gap-0.5">
          {seq && i > 0 ? <span className="px-0.5 text-[10px] text-muted-foreground">then</span> : null}
          <Kbd k={k} />
        </span>
      ))}
    </span>
  );
}
