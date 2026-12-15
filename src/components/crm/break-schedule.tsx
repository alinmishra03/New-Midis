import { BreakDialog } from "@/components/crm/break-forms";
import { Badge } from "@/components/crm/ui";
import { formatClock, formatDate, formatDateTime, formatMinutes } from "@/crm/lib/time";
import { breakTypeLabel, type EmployeeBreakSchedule } from "@/crm/services/break-schedules";
import { cn } from "@/lib/utils";

/**
 * An employee's configured break schedule (planned breaks), as shown inside
 * Attendance. This is not the breaks recorded during a working day.
 *
 * `canEdit` only adds the Add/Edit buttons; the save action and the service
 * refuse anyone but a Super Admin on their own, so this is not the control.
 */
export function BreakSchedule({
  employee,
  schedule,
  canEdit,
  timeZone,
  className,
}: {
  employee: { id: string; name: string; code: string };
  schedule: EmployeeBreakSchedule | undefined;
  canEdit: boolean;
  timeZone: string;
  className?: string;
}) {
  const breaks = schedule?.breaks ?? [];
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      {breaks.length ? (
        <ul className="space-y-0.5" aria-label={`Break schedule for ${employee.name}`}>
          {breaks.map((b) => (
            <li key={b.id} className={cn("flex items-start gap-1.5 text-ui", b.isActive ? "text-c-fg" : "text-c-muted")}>
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5">
                <span className="font-medium">
                  {breakTypeLabel(b.breakType)}
                  {b.label ? <span className="font-normal text-c-muted"> · {b.label}</span> : null}
                </span>
                <span className="tabular whitespace-nowrap">
                  {formatClock(b.startTime)} – {formatClock(b.endTime)}
                </span>
                <span className="tabular text-xs text-c-muted">{formatMinutes(b.durationMinutes)}</span>
                {b.effectiveFrom && <span className="text-xs text-c-subtle">from {formatDate(b.effectiveFrom)}</span>}
                <Badge tone={b.isActive ? "success" : "neutral"} dot>
                  {b.isActive ? "Active" : "Inactive"}
                </Badge>
              </div>
              {canEdit && (
                <BreakDialog
                  employee={employee}
                  initial={{ id: b.id, breakType: b.breakType, label: b.label, startTime: b.startTime, endTime: b.endTime, effectiveFrom: b.effectiveFrom, isActive: b.isActive, version: b.updatedAt.toISOString() }}
                />
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-c-subtle">No break schedule set</p>
      )}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <BreakDialog employee={employee} />
          {schedule?.lastUpdatedAt && (
            <span className="text-xs text-c-subtle">
              Updated {formatDateTime(schedule.lastUpdatedAt, timeZone)}
              {schedule.lastUpdatedByName ? ` by ${schedule.lastUpdatedByName}` : ""}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
