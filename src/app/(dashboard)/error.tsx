/**
 * Error boundary for dashboard pages: keeps the sidebar, says what failed in 1 line and offers a retry, instead
 * of Next's blank error screen. The message is the server's digest only, never row data.
 */
"use client";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

/** Renders the failure card with a retry that re-runs the page's server render. */
export default function DashboardError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <Card className="p-6 shadow-none">
      <h1 className="font-medium">This page failed to load</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Usually a database or network hiccup. {error.digest ? `Error ${error.digest}.` : null}
      </p>
      <Button className="mt-4" size="sm" onClick={reset}>Try again</Button>
    </Card>
  );
}
