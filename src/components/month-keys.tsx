/**
 * Keyboard month navigation for month-based pages: "[" opens the previous month and "]" the next. Renders nothing.
 */
"use client";

import { useRouter } from "next/navigation";
import { useKeys } from "@/lib/use-keys";

/** Installs the [ and ] shortcuts for the given links; a null `next` means there is no later month. */
export function MonthKeys({ prev, next }: { prev: string; next: string | null }) {
  const router = useRouter();
  useKeys((k) => {
    const to = k === "[" ? prev : k === "]" ? next : null;
    if (to) router.push(to);
    return !!to;
  });
  return null;
}
