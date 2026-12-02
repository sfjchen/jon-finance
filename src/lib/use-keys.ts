/**
 * Shared single-key shortcut hook for pages (chart ranges, new note, month switching). Keys typed into a field,
 * pressed with a modifier, or already taken by the global ⌘K menu (which listens first and marks the event
 * handled) never reach a page shortcut, so "g n" jumps to Net worth instead of also opening a note.
 */
"use client";

import { useEffect, useRef } from "react";

/** True when a key event belongs to a text field, a dialog, a modifier chord, or an earlier handler. */
export function taken(e: KeyboardEvent): boolean {
  return e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey ||
    !!(e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable], [role=dialog]");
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
