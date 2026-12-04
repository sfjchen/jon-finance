/**
 * Keyboard month navigation for month-based pages: "[" opens the previous month, "]" the next and "t" this month.
 * Renders nothing.
 */
"use client";

import { useRouter } from "next/navigation";
import { useKeys } from "@/lib/use-keys";

/**
 * Installs the [, ] and t shortcuts for the given links; a null `next` means there is no later month and a null
 * `today` that the page already shows this month.
 */
export function MonthKeys({ prev, next, today = null }: { prev: string; next: string | null; today?: string | null }) {
  const router = useRouter();
  useKeys((k) => {
    const to = k === "[" ? prev : k === "]" ? next : k === "t" ? today : null;
    if (to) router.push(to);
    return !!to;
  });
  return null;
}
