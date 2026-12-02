/**
 * Reloads the server-rendered accounts page every few seconds while a background sync is running, so a
 * newly linked bank's accounts and "Syncing" badge update without a manual reload.
 */
"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/** Renders nothing. Refreshes the route every 5 seconds while `active`. */
export function AutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(id);
  }, [active, router]);
  return null;
}
