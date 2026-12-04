/**
 * Cancel control on a Recurring row. On an active series it opens a small form: the day it was cancelled
 * (today by default) or, when only that is known, the month. On a cancelled series (stopped, or charged again
 * after the cancel) it edits that date or moves the series back to active. Every change offers Undo.
 */
"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { isoDate } from "@/lib/format";
import { done } from "@/lib/undo";
import { setCancelled } from "./actions";

/** The last day of month `ym` (YYYY-MM), or today when that is earlier, for a cancel known only by month. */
const monthEnd = (ym: string, today: string) => {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const last = isoDate(new Date(Date.UTC(y, m, 0)));
  return last > today ? today : last;
};

/** Renders the control; `cancelled` (the stored day, and whether only its month is known) makes it an editor. */
export function CancelButton({ merchant, cancelled }: { merchant: string; cancelled?: { on: string; approx: boolean } }) {
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const today = isoDate();
  const [day, setDay] = useState(cancelled?.on ?? today);
  const [monthOnly, setMonthOnly] = useState(cancelled?.approx ?? false);

  /** Saves `next` (a cancel, or null for back to active) and offers Undo that restores `cancelled`. */
  const save = (next: { on: string; approx: boolean } | null) => start(async () => {
    const res = await setCancelled(next ? { merchant, cancelled: true, ...next } : { merchant, cancelled: false });
    if (!res.ok) return void toast.error(res.error);
    setOpen(false);
    done(`${merchant}: ${next && cancelled ? "Cancel date saved" : res.note}`, () => void setCancelled(cancelled ?
      { merchant, cancelled: true, ...cancelled } : { merchant, cancelled: false })
      .then((u) => (u.ok ? undefined : toast.error(u.error))));
  });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={pending}
          title={cancelled ? "Change the cancel date, or move it back to active" :
            "I cancelled this: list it as stopped and flag any later charge"}
        >
          {cancelled ? "Edit" : "Mark cancelled"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 space-y-3 p-3">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            save({ on: monthOnly ? monthEnd(day.slice(0, 7), today) : day, approx: monthOnly });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={`cancel-${merchant}`} className="text-xs">Cancelled {monthOnly ? "in" : "on"}</Label>
            <Input
              id={`cancel-${merchant}`} type={monthOnly ? "month" : "date"} className="h-8 text-sm" autoFocus
              value={monthOnly ? day.slice(0, 7) : day} max={monthOnly ? today.slice(0, 7) : today}
              onChange={(e) => setDay(monthOnly ? `${e.target.value}-01` : e.target.value)}
            />
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor={`approx-${merchant}`} className="text-xs text-muted-foreground">Only the month is known</Label>
            <Switch id={`approx-${merchant}`} checked={monthOnly} onCheckedChange={setMonthOnly} />
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" size="sm" className="h-7 flex-1 text-xs" disabled={pending || !day}>Save</Button>
            {cancelled ? (
              <Button
                type="button" variant="outline" size="sm" className="h-7 text-xs" disabled={pending}
                onClick={() => save(null)}
              >
                Back to active
              </Button>
            ) : null}
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
