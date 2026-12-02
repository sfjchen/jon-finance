/**
 * Placeholder shown while a dashboard page's server queries run: a title bar, a KPI row and 2 panels in the
 * shape most pages share, so navigation answers at once instead of waiting on the slowest query.
 */
import { Skeleton } from "@/components/ui/skeleton";

/** Renders the shared page skeleton. */
export default function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-7 w-40" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[84px] rounded-lg" />)}
      </div>
      <Skeleton className="h-64 rounded-lg" />
      <Skeleton className="h-40 rounded-lg" />
    </div>
  );
}
