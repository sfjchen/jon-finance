/**
 * Keyboard month navigation for month-based pages: "[" opens the previous month and "]" the next, outside text
 * fields. Renders nothing.
 */
"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Installs the [ and ] shortcuts for the given links; a null `next` means there is no later month. */
export function MonthKeys({ prev, next }: { prev: string; next: string | null }) {
  const router = useRouter();
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || t?.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "[") router.push(prev);
      else if (e.key === "]" && next) router.push(next);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [router, prev, next]);
  return null;
}
