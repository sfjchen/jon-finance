/**
 * One app-wide undo slot. An action that can be reversed reports through `done`, which shows the success toast
 * with an Undo button and keeps the reversal so the "z" shortcut (or ⌘Z outside a text field) can run it too.
 * Only the latest action is kept, as in Gmail; running it or showing a newer action clears the older one.
 */
"use client";

import { toast } from "sonner";

let last: (() => void) | null = null;

/** Shows `message` as a success toast for 8 seconds, with Undo running `undo` when one is given. */
export function done(message: string, undo?: () => void): void {
  last = undo ?? null;
  toast.success(message, {
    duration: 8000,
    action: undo ? { label: "Undo", onClick: () => undoLast() } : undefined,
  });
}

/** Runs the latest reversal once; returns false when there is nothing to undo. */
export function undoLast(): boolean {
  const u = last;
  last = null;
  u?.();
  return !!u;
}
