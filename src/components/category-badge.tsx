/**
 * Category chip: the category's color dot and name, truncating with an ellipsis when its row runs out of room.
 */
import { cn } from "@/lib/utils";

/** Renders the chip; a null name reads "Uncategorized" with a grey dot. */
export function CategoryBadge(
  { name, color, className }: { name: string | null | undefined; color?: string | null; className?: string },
) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border px-1.5 py-0.5 text-xs " +
          "text-foreground/90",
        className,
      )}
    >
      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color ?? "#BBBBBB" }} aria-hidden />
      <span className="truncate">{name ?? "Uncategorized"}</span>
    </span>
  );
}
