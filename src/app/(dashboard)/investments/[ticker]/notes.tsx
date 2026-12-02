/**
 * Thesis and journal for one ticker: my notes newest first with their stance, an inline editor to add or edit
 * one (press N to add, ⌘/Ctrl+Enter to save, Esc to cancel), and delete with an undo-free confirm.
 */
"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { isoDate, longDate } from "@/lib/format";
import type { Note, Stance } from "@/lib/analytics/stock";
import { deleteNote, saveNote } from "./actions";

export const STANCE: Record<Stance, string> = {
  long: "text-up border-up/40 bg-up/10",
  short: "text-down border-down/40 bg-down/10",
  watch: "text-chart-2 border-chart-2/40 bg-chart-2/10",
  hold: "text-muted-foreground border-border bg-muted",
};

/** Renders a stance as a small colored chip. */
export function StanceChip({ stance }: { stance: Stance }) {
  return (
    <span className={cn("rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize", STANCE[stance])}>
      {stance}
    </span>
  );
}

type Draft = Pick<Note, "stance" | "title" | "body" | "as_of"> & { id?: string };

/** Renders the notes list and the editor. `ticker` null lists and adds portfolio-wide notes, which have no stance. */
export function Notes({ ticker, notes }: { ticker: string | null; notes: Note[] }) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, start] = useTransition();
  const title = useRef<HTMLInputElement>(null);
  const blank = (): Draft => ({ stance: ticker ? notes[0]?.stance ?? "watch" : null, title: "", body: "", as_of: isoDate() });

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "n" || e.metaKey || e.ctrlKey || t?.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      setDraft((d) => d ?? blank());
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });
  useEffect(() => {
    if (draft && !draft.id) title.current?.focus();
  }, [draft]);

  const save = () => draft && start(async () => {
    const r = await saveNote({ ...draft, ticker });
    if (r.ok) {
      toast.success(draft.id ? "Note updated" : "Note added");
      setDraft(null);
    } else toast.error(r.error);
  });

  return (
    <div className="divide-y divide-border">
      {draft ? (
        <form
          className="space-y-2 p-4 animate-in fade-in slide-in-from-top-1 duration-200"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setDraft(null);
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            {ticker && (["long", "short", "watch", "hold"] as const).map((s) => (
              <button
                key={s} type="button" onClick={() => setDraft({ ...draft, stance: s })}
                className={cn("rounded-full transition-opacity", draft.stance === s ? "" : "opacity-40 hover:opacity-80")}
              >
                <StanceChip stance={s} />
              </button>
            ))}
            <Input
              type="date" value={draft.as_of} onChange={(e) => setDraft({ ...draft, as_of: e.target.value })}
              className="ml-auto h-8 w-36" aria-label="As of"
            />
          </div>
          <Input
            ref={title} value={draft.title}
            placeholder={ticker ? "Thesis, catalyst, or what changed" : "Goal or constraint"}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })} maxLength={120}
          />
          <Textarea
            value={draft.body} rows={5} placeholder="Why, what would prove it wrong, price levels..."
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
          />
          <div className="flex items-center justify-end gap-2">
            <span className="mr-auto text-xs text-muted-foreground">⌘↵ save · Esc cancel</span>
            <Button type="button" variant="ghost" size="sm" onClick={() => setDraft(null)}>Cancel</Button>
            <Button type="submit" size="sm" disabled={pending}>{pending ? "Saving…" : "Save"}</Button>
          </div>
        </form>
      ) : (
        <button
          type="button" onClick={() => setDraft(blank())}
          className="flex w-full items-center gap-2 px-4 py-2.5 text-sm text-muted-foreground hover:bg-muted/50"
        >
          <Plus className="size-4" /> Add note <kbd className="ml-auto text-[11px]">N</kbd>
        </button>
      )}
      {notes.length === 0 && !draft ? (
        <p className="px-4 py-6 text-sm text-muted-foreground">
          {ticker ? `No thesis yet. Write why you own or watch ${ticker} and what would change your mind.`
            : "No portfolio notes yet. Goals, constraints and how you judge ideas go here."}
        </p>
      ) : null}
      {notes.map((n) => (
        <article key={n.id} className="group px-4 py-3">
          <header className="flex items-center gap-2">
            {n.stance ? <StanceChip stance={n.stance} /> : null}
            <h3 className="truncate text-sm font-medium">{n.title}</h3>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{longDate(n.as_of)}</span>
            <span className="flex opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              <Button
                variant="ghost" size="icon-sm" aria-label="Edit note"
                onClick={() => setDraft({ id: n.id, stance: n.stance, title: n.title, body: n.body, as_of: n.as_of })}
              >
                <Pencil className="size-3.5" />
              </Button>
              <Button
                variant="ghost" size="icon-sm" aria-label="Delete note" disabled={pending}
                onClick={() => {
                  if (!confirm(`Delete "${n.title}"?`)) return;
                  start(async () => {
                    const r = await deleteNote(n.id, ticker);
                    if (r.ok) toast.success("Note deleted");
                    else toast.error(r.error);
                  });
                }}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </span>
          </header>
          {n.body ? <p className="mt-1.5 whitespace-pre-wrap text-sm text-foreground/85">{n.body}</p> : null}
          {n.source ? <p className="mt-1 text-xs text-muted-foreground">From {n.source}</p> : null}
        </article>
      ))}
    </div>
  );
}
