/**
 * The "?" dialog: every shortcut from `SHORTCUTS` plus the "g" page jumps from the sidebar, in 2 columns, and a
 * switch that turns single-key shortcuts off (WCAG 2.1.4); ⌘K, ⌘/ and the dialog itself stay available.
 */
"use client";

import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Keys } from "@/components/ui/kbd";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { NAV } from "@/components/app-sidebar";
import { SHORTCUTS } from "@/lib/shortcuts";
import { KEYS_PREF, keysOff } from "@/lib/use-keys";

const GROUPS = [
  SHORTCUTS[0]!,
  { title: "Go to", items: NAV.map((n) => ({ keys: ["g", n.key], label: n.label, seq: true })) },
  ...SHORTCUTS.slice(1),
];

/** Renders the dialog; `open` and `onOpenChange` come from the global key handler. */
export function ShortcutHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [on, setOn] = useState(() => !keysOff());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Single keys work outside text fields. Press <Keys keys={["mod", "/"]} className="align-middle" /> any time
            to see this list.
          </DialogDescription>
        </DialogHeader>
        <div className="columns-1 gap-6 sm:columns-2">
          {GROUPS.map((g) => (
            <section key={g.title} className="mb-4 break-inside-avoid">
              <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {g.title}
              </h3>
              <ul className="space-y-1">
                {g.items.map((s) => (
                  <li key={s.label} className="flex items-center justify-between gap-3 text-[13px]">
                    <span>{s.label}</span>
                    <Keys keys={s.keys} seq={"seq" in s && s.seq} className="shrink-0" />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <div className="flex items-center justify-between border-t border-border pt-3">
          <Label htmlFor="single-keys" className="text-[13px]">Single-key shortcuts</Label>
          <Switch
            id="single-keys" checked={on}
            onCheckedChange={(v) => {
              setOn(v);
              if (v) localStorage.removeItem(KEYS_PREF);
              else localStorage.setItem(KEYS_PREF, "off");
            }}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
