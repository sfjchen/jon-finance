/**
 * Small button on a Recurring row that marks the subscription cancelled, or undoes that mark.
 */
"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { setCancelled } from "./actions";

/** Renders "Cancelled" (or "Undo" when `undo`), disabled while saving, and toasts the outcome. */
export function CancelButton({ merchant, undo = false }: { merchant: string; undo?: boolean }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={pending}
      title={undo ? "Move it back to active" : "I cancelled this: list it as stopped and flag any later charge"}
      onClick={() => start(async () => {
        const res = await setCancelled({ merchant, cancelled: !undo });
        if (res.ok) toast.success(res.note);
        else toast.error(res.error);
      })}
    >
      {undo ? "Undo" : "Cancelled"}
    </Button>
  );
}
