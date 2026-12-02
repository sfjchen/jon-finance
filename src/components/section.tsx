/**
 * Titled card that wraps a table or list on the dashboard pages. Pass `empty` to show a line of text
 * in place of the children when there is nothing to list.
 */
import { Card } from "@/components/ui/card";

/** Renders the title bar with an optional hint, then the children or the empty-state text. */
export function Section(
  { title, hint, empty, children }: { title: string; hint?: string; empty?: string | false; children: React.ReactNode },
) {
  return (
    <Card className="p-0 gap-0 shadow-none overflow-hidden">
      <div className="px-4 py-2.5 border-b border-border flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium">{title}</h2>
        {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
      </div>
      {empty ? <p className="px-4 py-6 text-sm text-muted-foreground">{empty}</p> : children}
    </Card>
  );
}
