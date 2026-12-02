/**
 * Button that asks for a written summary of one month. It is the only thing on the Cash flow page
 * that calls the LLM; nothing is generated when the page loads.
 */
"use client";

import { useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { writeSummary } from "./actions";

/** Renders the button, disabled while the summary is being written, and toasts the outcome. */
export function WriteButton({ month, again }: { month: string; again: boolean }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline" size="sm" disabled={pending}
      onClick={() => start(async () => {
        const res = await writeSummary(month);
        if (res.ok) toast.success(res.note ?? "Saved");
        else toast.error(res.error);
      })}
    >
      {pending ? "Writing..." : again ? "Rewrite summary" : "Write summary"}
    </Button>
  );
}
