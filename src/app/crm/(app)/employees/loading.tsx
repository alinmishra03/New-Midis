import { Skeleton } from "@/components/crm/ui";

/**
 * Employees has no stat cards (the portal-wide loading.tsx shows four), so it
 * gets a skeleton in its own shape: header, one card with the filter bar and
 * directory rows. The list then replaces it in place, without a jump.
 */
export default function EmployeesLoading() {
  return (
    <div role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="mb-6 space-y-2">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>
      <div className="c-glass overflow-hidden rounded-xl border border-c-border bg-c-surface shadow-c">
        <div className="flex flex-col gap-2 border-b border-c-divider bg-c-surface-2/60 px-5 py-3 sm:flex-row sm:items-center">
          <Skeleton className="h-9 w-full sm:max-w-80" />
          <Skeleton className="h-9 w-full sm:w-48" />
        </div>
        <div className="divide-y divide-c-divider">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="flex items-center gap-3 px-5 py-3">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-3.5" style={{ width: `${46 - i * 4}%` }} />
                <Skeleton className="h-3 w-24 max-w-full" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
