/**
 * Small button on a Recurring row that marks the subscription cancelled, or undoes that mark.
 */
"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { setCancelled } from "./actions";

/** Renders "Mark cancelled" (or "Undo" when `undo`), disabled while saving, and toasts the outcome with an undo. */
export function CancelButton({ merchant, undo = false }: { merchant: string; undo?: boolean }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={pending}
      title={undo ? "Move it back to active" : "I cancelled this: list it as stopped and flag any later charge"}
      onClick={() => start(async () => {
        const res = await setCancelled({ merchant, cancelled: !undo });
        if (!res.ok) return void toast.error(res.error);
        toast.success(`${merchant}: ${res.note}`, undo ? undefined : {
          action: { label: "Undo", onClick: () => void setCancelled({ merchant, cancelled: false }) },
        });
      })}
    >
      {undo ? "Undo" : "Mark cancelled"}
    </Button>
  );
}
