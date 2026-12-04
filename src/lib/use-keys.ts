/**
 * Shared single-key shortcut hook for pages (chart ranges, new note, month switching, list cursors). Keys typed
 * into a field or during IME composition, pressed with a modifier, or already taken by the global ⌘K menu (which
 * listens first and marks the event handled) never reach a page shortcut, so "g n" jumps to Net worth instead of
 * also opening a note. The owner can turn single-key shortcuts off in the "?" dialog (WCAG 2.1.4); ⌘K stays on.
 */
"use client";

import { useEffect, useRef } from "react";

/** localStorage key that turns single-key shortcuts off when set to "off". */
export const KEYS_PREF = "pf-single-keys";

/** True when the owner turned single-key shortcuts off. */
export const keysOff = (): boolean => typeof window !== "undefined" && localStorage.getItem(KEYS_PREF) === "off";

/** True when the key press is in a text field (which takes typed keys first). */
export const typing = (e: KeyboardEvent): boolean =>
  !!(e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]");

/**
 * True when a key event belongs to a text field, a dialog or menu, a modifier chord, IME composition or an earlier
 * handler, or single-key shortcuts are off.
 */
export function taken(e: KeyboardEvent): boolean {
  return e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || typing(e) ||
    !!(e.target as HTMLElement | null)?.closest("[role=dialog], [role=menu], [role=listbox]") || keysOff();
}

/**
 * Calls `on` with each free key press; when it returns true the key counts as handled and its default is
 * prevented. The latest `on` is always used, so callers need no memoizing.
 */
export function useKeys(on: (key: string) => boolean | void): void {
  const ref = useRef(on);
  useEffect(() => {
    ref.current = on;
  });
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!taken(e) && ref.current(e.key)) e.preventDefault();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
}
