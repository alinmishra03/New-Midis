import type { Metadata } from "next";
import { and, eq, gte, lte } from "drizzle-orm";
import { CalendarDays, CalendarOff, Check, ChevronLeft, ChevronRight, CircleCheck, CircleDashed, Clock, Coffee, Download, House, Timer, UserCheck, Users, X } from "lucide-react";
import { BreakCorrectionDialog, CorrectionDialog, HrEditDialog } from "@/components/crm/attendance-forms";
import { ConfirmAction } from "@/components/crm/forms";
// From ui.tsx, not forms.tsx: forms.tsx is a client module, so a server page importing a value from it gets a stub, not the class string.
import { inputClass } from "@/components/crm/ui";
import { AutoCheckoutBadge, Badge, ButtonLink, Card, CardBody, CardHeader, EmptyState, PageHeader, PersonCell, StatCard, StatusBadge, Table, TBody, THead, Tabs, buttonClass } from "@/components/crm/ui";
import { can, requireViewer, scopeFor } from "@/crm/auth/dal";
import { isIsoDate, yearMonthOr } from "@/crm/lib/params";
import { db } from "@/crm/db";
import { employees, leaveRequests, wfhRequests } from "@/crm/db/schema";
import { addDays, daysBetweenInclusive, endOfMonth, formatDate, formatDateShort, formatDateTime, formatMinutes, formatMonth, formatTime, isoWeekday, shiftLabel, startOfMonth, todayIn } from "@/crm/lib/time";
import { attendanceForDay, monthSummary, recordsBetween } from "@/crm/services/attendance";
import { correctionConflict, listCorrections, mayReviewOwnCorrection } from "@/crm/services/attendance-corrections";
import { listBreakCorrections, listOwnBreaks } from "@/crm/services/break-corrections";
import { getCompany, getHolidaysBetween, getScheduleForEmployee } from "@/crm/services/company";
import { reviewBreakCorrectionAction, reviewCorrectionAction } from "./actions";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Attendance" };

export default async function AttendancePage({ searchParams }: PageProps<"/crm/attendance">) {
  const viewer = await requireViewer();
  const sp = await searchParams;
  const company = await getCompany();
  const tz = company.timezone;
  const today = todayIn(tz);

  const teamScope = await scopeFor(viewer, "attendance.view_all", "attendance.view_team");
  const canTeam = teamScope.kind !== "self";
  const canReview = can(viewer, "attendance.manage", "attendance.approve_team");
  const tabs = [
    { key: "mine", label: "My attendance", href: "/crm/attendance" },
    ...(canTeam ? [{ key: "team", label: can(viewer, "attendance.view_all") ? "Everyone" : "My team", href: "/crm/attendance?tab=team" }] : []),
    ...(canReview ? [{ key: "corrections", label: "Corrections", href: "/crm/attendance?tab=corrections" }] : []),
  ];
  const tab = tabs.some((t) => t.key === sp.tab) ? (sp.tab as string) : "mine";

  return (
    <>
      <PageHeader
        title="Attendance"
        description={`Times are recorded by the server in ${tz.replace("_", " ")}. Ask for a correction if something's wrong — records can't be edited directly.`}
        actions={viewer.employee ? <CorrectionDialog today={today} /> : undefined}
      />
      <Tabs tabs={tabs} active={tab} />
      {tab === "mine" && <MyAttendance month={yearMonthOr(sp.month, today.slice(0, 7))} />}
      {tab === "team" && canTeam && <TeamDay date={isIsoDate(sp.date) && sp.date <= today ? sp.date : today} />}
      {tab === "corrections" && canReview && (
        <div className="space-y-6">
          <Corrections />
          <BreakCorrections />
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------ mine */

async function MyAttendance({ month }: { month: string }) {
  const viewer = await requireViewer();
  if (!viewer.employee) return <Card><EmptyState title="Your account isn't linked to an employee record" /></Card>;
  const company = await getCompany();
  const tz = company.timezone;
  const today = todayIn(tz);
  const from = `${month}-01`;
  const to = endOfMonth(from);
  const empId = viewer.employee.id;

  const [summary, recs, holidays, schedule, leaves, wfh, mine, employment, breaks, breakRequests] = await Promise.all([
    monthSummary(empId, from, to),
    recordsBetween([empId], from, to),
    getHolidaysBetween(from, to),
    getScheduleForEmployee(empId),
    db.select().from(leaveRequests).where(and(eq(leaveRequests.employeeId, empId), eq(leaveRequests.status, "approved"), lte(leaveRequests.startDate, to), gte(leaveRequests.endDate, from))),
    db.select().from(wfhRequests).where(and(eq(wfhRequests.employeeId, empId), eq(wfhRequests.status, "approved"), lte(wfhRequests.startDate, to), gte(wfhRequests.endDate, from))),
    listCorrections(viewer, "mine"),
    db.query.employees.findFirst({ where: eq(employees.id, empId), columns: { joiningDate: true, exitDate: true } }),
    listOwnBreaks(empId, from, to),
    listBreakCorrections(viewer, "mine"),
  ]);
  const byDate = new Map(recs.map((r) => [r.workDate, r]));
  const prev = startOfMonth(addDays(from, -1)).slice(0, 7);
  const next = addDays(to, 1).slice(0, 7);
  const days = daysBetweenInclusive(from, to);
  const lead = isoWeekday(from) - 1;

  const cell = (d: string) => {
    // Days outside the employment period are neither present nor absent.
    if (employment && (d < employment.joiningDate || (employment.exitDate && d > employment.exitDate))) return { label: "", tone: "muted" };
    const r = byDate.get(d);
    const hol = holidays.find((h) => h.date === d);
    const leave = leaves.find((l) => l.startDate <= d && l.endDate >= d);
    const remote = wfh.some((w) => w.startDate <= d && w.endDate >= d);
    const working = schedule.workingDays.includes(isoWeekday(d)) && !(hol && hol.type === "public");
    if (r?.checkInAt) return { label: r.status === "incomplete" ? (d === today ? "Working" : summary.exempt ? "Checked in" : "No check-out") : r.status === "half_day" ? "Half day" : r.status === "absent" ? "Short day" : "Present", tone: r.status === "present" ? "success" : r.status === "half_day" || r.status === "incomplete" ? "warning" : "danger", r, remote: r.workMode === "remote" };
    if (leave) return { label: leave.halfDay === "none" ? "Leave" : "Half leave", tone: "info" };
    // Only a mandatory holiday is a day off. An optional (restricted) holiday is an ordinary
    // working day, so it never hides an absence; it is only named on days with nothing else to show.
    if (hol && hol.type === "public") return { label: hol.name, tone: "accent" };
    if (!working) return { label: "Off", tone: "muted" };
    if (d < today && !summary.exempt) return { label: "Absent", tone: "danger" };
    if (remote) return { label: "WFH", tone: "muted" };
    return { label: hol ? `${hol.name} (optional)` : "", tone: "muted" };
  };
  const toneCls: Record<string, string> = {
    success: "bg-c-success-soft text-c-success",
    warning: "bg-c-warning-soft text-c-warning",
    danger: "bg-c-danger-soft text-c-danger",
    info: "bg-c-info-soft text-c-info",
    accent: "bg-c-accent-soft text-c-accent-text",
    muted: "text-c-subtle",
  };
  // Phones: a day cell is ~22px wide inside, so the status shows as a solid bar in the same colour (the legend names
  // each one) and the label is kept for screen readers; holiday names are listed under the grid.
  const toneBar: Record<string, string> = {
    success: "bg-c-success",
    warning: "bg-c-warning",
    danger: "bg-c-danger",
    info: "bg-c-info",
    accent: "bg-c-accent",
    muted: "bg-c-border-strong",
  };

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Working days" value={summary.workingDays} hint="So far this month" icon={<CalendarDays />} />
        <StatCard label="Present" value={summary.present} tone="success" icon={<CircleCheck />} />
        <StatCard label="Half days" value={summary.halfDays} tone="warning" icon={<CircleDashed />} />
        <StatCard label="Late arrivals" value={summary.late} tone="warning" icon={<Timer />} />
        <StatCard label="Leave" value={summary.leaveDays} tone="info" icon={<CalendarOff />} />
        <StatCard label="Hours worked" value={formatMinutes(summary.workedMinutes)} icon={<Clock />} />
      </div>

      <Card>
        <CardHeader
          title={formatMonth(from)}
          description={summary.exempt ? "Attendance isn't recorded for your role — no check-in or check-out needed." : `${shiftLabel(schedule)} · late after ${schedule.lateGraceMinutes} min`}
          action={
            <div className="flex gap-1">
              <ButtonLink href={`/crm/attendance?month=${prev}`} size="icon" variant="ghost" aria-label="Previous month">
                <ChevronLeft />
              </ButtonLink>
              <ButtonLink href={`/crm/attendance?month=${today.slice(0, 7)}`} size="sm" variant="ghost">
                Today
              </ButtonLink>
              {next <= today.slice(0, 7) && (
                <ButtonLink href={`/crm/attendance?month=${next}`} size="icon" variant="ghost" aria-label="Next month">
                  <ChevronRight />
                </ButtonLink>
              )}
            </div>
          }
        />
        <CardBody className="p-3 sm:p-5">
          <div className="grid grid-cols-7 gap-1 text-center text-2xs font-medium text-c-subtle sm:gap-2">
            {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
              <div key={d} className="pb-1">
                {d}
              </div>
            ))}
            {Array.from({ length: lead }).map((_, i) => (
              <div key={`pad-${i}`} />
            ))}
            {days.map((d) => {
              const c = cell(d);
              return (
                <div
                  key={d}
                  title={c.label ? `${formatDate(d)}: ${c.label}` : undefined}
                  className={cn(
                    "flex min-h-14 flex-col rounded-lg border border-c-border p-1.5 text-left transition-colors sm:min-h-20 sm:p-2",
                    c.label === "Off" && "bg-c-surface-2",
                    d === today && "border-c-accent ring-2 ring-c-accent/25",
                    // Days still to come: a dashed edge and quieter date, at full contrast (no fading).
                    d > today && "border-dashed",
                  )}
                >
                  <span className={cn("tabular text-xs font-semibold", d === today ? "text-c-accent-text" : d > today ? "text-c-muted" : "text-c-fg")}>
                    {Number(d.slice(8))}
                    {d === today && <span className="sr-only"> (today)</span>}
                  </span>
                  {c.label && c.label !== "Off" && (
                    <span aria-hidden className={cn("mt-auto h-1.5 w-full rounded-full sm:hidden", toneBar[c.tone])} />
                  )}
                  {c.label && (
                    <span className={cn("mt-auto truncate rounded px-1 py-0.5 text-2xs leading-tight font-medium max-sm:sr-only", toneCls[c.tone])}>{c.label}</span>
                  )}
                  {"r" in c && c.r && (
                    <span className="tabular mt-0.5 hidden truncate text-2xs text-c-muted sm:block">
                      {formatTime(c.r.checkInAt, tz)}–{c.r.checkOutAt ? formatTime(c.r.checkOutAt, tz) : "…"}
                      {c.r.checkOutSource === "auto" && " · auto"}
                      {c.remote && " · remote"}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
          {/* Phones show holidays as a bar only, so their names are listed here. */}
          {holidays.length > 0 && (
            <ul className="mt-3 space-y-1 text-xs sm:hidden" aria-label="Holidays this month">
              {holidays.map((h) => (
                <li key={h.id} className="flex gap-2">
                  <span className="tabular w-12 shrink-0 font-medium text-c-accent-text">{formatDateShort(h.date)}</span>
                  <span className="min-w-0 wrap-break-word text-c-fg">{h.name}{h.type === "optional" && " (optional)"}</span>
                </li>
              ))}
            </ul>
          )}
          {/* Legend: the same labels and colours the calendar cells use. */}
          <ul className="mt-4 flex flex-wrap gap-x-4 gap-y-2 border-t border-c-border pt-3 text-xs text-c-muted">
            {[
              { label: "Present", tone: "success" },
              { label: "Half day / no check-out", tone: "warning" },
              { label: "Absent / short day", tone: "danger" },
              { label: "Leave", tone: "info" },
              { label: "Holiday", tone: "accent" },
              { label: "Work from home", tone: "muted" },
            ].map((l) => (
              <li key={l.label} className="flex items-center gap-1.5">
                {/* Desktop cells use the soft tint, phones the solid bar; the ring in the status colour keeps the swatch visible in dark mode. */}
                <span aria-hidden className={cn("size-2.5 rounded-sm ring-1 ring-current ring-inset", toneCls[l.tone])} />
                {l.label}
              </li>
            ))}
            <li className="flex items-center gap-1.5">
              <span aria-hidden className="size-2.5 rounded-sm border border-c-border-strong bg-c-surface-2" />
              Day off
            </li>
            <li className="flex items-center gap-1.5">
              <span aria-hidden className="size-2.5 rounded-sm border border-c-accent" />
              Today
            </li>
          </ul>
        </CardBody>
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Daily log" />
          {recs.length ? (
            <Table>
              <THead>
                <tr>
                  <th>Date</th>
                  <th>In</th>
                  <th>Out</th>
                  <th className="hidden sm:table-cell">Breaks</th>
                  <th>Worked</th>
                  <th>Status</th>
                </tr>
              </THead>
              <TBody>
                {[...recs].reverse().map((r) => (
                  <tr key={r.id}>
                    <td className="tabular whitespace-nowrap">
                      {formatDate(r.workDate)}
                      {r.correctedAt && <Badge className="ml-2">Corrected</Badge>}
                    </td>
                    <td className="tabular">
                      {formatTime(r.checkInAt, tz)}
                      {r.lateMinutes > 0 && <span className="ml-1 text-xs text-c-warning">+{r.lateMinutes}m</span>}
                    </td>
                    <td className="tabular">
                      {formatTime(r.checkOutAt, tz)}
                      {r.checkOutSource === "auto" && <AutoCheckoutBadge />}
                      {r.earlyLeaveMinutes > 0 && <span className="ml-1 text-xs text-c-warning">−{r.earlyLeaveMinutes}m</span>}
                    </td>
                    <td className="tabular hidden sm:table-cell">{formatMinutes(r.breakMinutes)}</td>
                    <td className="tabular">{formatMinutes(r.workedMinutes)}</td>
                    <td>
                      <StatusBadge status={r.status} label={r.status === "absent" ? "Short day" : undefined} />
                    </td>
                  </tr>
                ))}
              </TBody>
            </Table>
          ) : (
            <EmptyState icon={<Clock />} title="No attendance this month" />
          )}
        </Card>
        <Card>
          <CardHeader title="My correction requests" />
          {mine.length ? (
            <ul className="divide-y divide-c-divider">
              {mine.map((c) => (
                <li key={c.id} className="space-y-1 px-5 py-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{formatDate(c.workDate)}</span>
                    <StatusBadge status={c.status} />
                  </div>
                  <p className="text-xs text-c-muted">
                    In {c.requestedCheckInAt ? formatTime(c.requestedCheckInAt, tz) : "unchanged"} · Out {c.requestedCheckOutAt ? formatTime(c.requestedCheckOutAt, tz) : "unchanged"}
                  </p>
                  <p className="text-xs text-c-muted">{c.reason}</p>
                  {c.reviewedAt && (
                    <p className="text-xs text-c-subtle">
                      {c.status === "approved" ? "Approved" : c.status === "rejected" ? "Rejected" : "Decided"}
                      {c.reviewerEmail ? ` by ${c.reviewerEmail}` : ""} · {formatDateTime(c.reviewedAt, tz)}
                    </p>
                  )}
                  {c.reviewComment && <p className="text-xs text-c-subtle">Reviewer: {c.reviewComment}</p>}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<Timer />} title="No correction requests" description="Use “Request correction” if a time is wrong." />
          )}
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Breaks" description="Forgot to end a break? Ask for it to be corrected; your record changes only once it's approved." />
          {breaks.length ? (
            // A list, not a table: each break and its button stay together and fit a phone without sideways scrolling.
            <ul aria-label="Breaks this month" className="divide-y divide-c-divider">
              {breaks.map((b) => (
                <li key={b.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-5 py-3 text-sm">
                  <div className="min-w-0">
                    <p className="font-medium">{formatDate(b.workDate)}</p>
                    <p className="tabular mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-c-muted">
                      <span>
                        {formatTime(b.startAt, tz)}–{b.endAt ? formatTime(b.endAt, tz) : ""}
                      </span>
                      {!b.endAt && <Badge tone="warning">Not ended</Badge>}
                      <span aria-hidden>·</span>
                      <span>
                        {formatMinutes(b.minutes)}
                        {!b.endAt && " so far"}
                      </span>
                    </p>
                  </div>
                  {b.pending ? (
                    <StatusBadge status="pending" label="Correction pending" />
                  ) : b.correctable ? (
                    <BreakCorrectionDialog breakId={b.id} dateLabel={formatDate(b.workDate)} start={formatTime(b.startAt, tz)} end={b.endAt ? formatTime(b.endAt, tz) : null} recordedMinutes={b.minutes} overnight={b.overnight} />
                  ) : (
                    <span className="text-xs text-c-subtle">Ask HR</span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<Coffee />} title="No breaks this month" />
          )}
        </Card>
        <Card>
          <CardHeader title="My break correction requests" />
          {breakRequests.length ? (
            <ul className="divide-y divide-c-divider">
              {breakRequests.map((c) => (
                <li key={c.id} className="space-y-1 px-5 py-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{formatDate(c.workDate)}</span>
                    <StatusBadge status={c.status} />
                  </div>
                  <p className="tabular text-xs text-c-muted">
                    Recorded {formatTime(c.originalStartAt, tz)}–{c.originalEndAt ? formatTime(c.originalEndAt, tz) : "not ended"}
                    {c.recordedMinutes !== null && ` (${formatMinutes(c.recordedMinutes)})`}
                  </p>
                  <p className="tabular text-xs text-c-muted">
                    Requested {formatTime(c.requestedStartAt ?? c.originalStartAt, tz)}–{formatTime(c.requestedEndAt, tz)} ({formatMinutes(c.requestedMinutes)})
                  </p>
                  <p className="text-xs text-c-muted">{c.reason}</p>
                  {c.reviewedAt && (
                    <p className="text-xs text-c-subtle">
                      {c.status === "approved" ? "Approved" : c.status === "rejected" ? "Rejected" : "Decided"}
                      {c.reviewerEmail ? ` by ${c.reviewerEmail}` : ""} · {formatDateTime(c.reviewedAt, tz)}
                    </p>
                  )}
                  {c.reviewComment && <p className="text-xs text-c-subtle">Reviewer: {c.reviewComment}</p>}
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<Coffee />} title="No break correction requests" description="Use “Request break correction” beside a break." />
          )}
        </Card>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ team */

async function TeamDay({ date }: { date: string }) {
  const viewer = await requireViewer();
  const scope = await scopeFor(viewer, "attendance.view_all", "attendance.view_team");
  const company = await getCompany();
  const tz = company.timezone;
  const today = todayIn(tz);
  const ids = scope.kind === "all" ? "all" : scope.employeeIds;
  const rows = await attendanceForDay(ids, date);
  const hrEdit = can(viewer, "attendance.manage");
  const present = rows.filter((r) => r.record?.checkInAt).length;
  const late = rows.filter((r) => (r.record?.lateMinutes ?? 0) > 0).length;
  const leave = rows.filter((r) => r.onLeave).length;
  const remote = rows.filter((r) => r.record?.workMode === "remote" || (r.wfh && !r.record)).length;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <form className="flex items-end gap-2">
          <input type="hidden" name="tab" value="team" />
          <label className="text-ui font-medium">
            <span className="mb-1.5 block">Date</span>
            <input type="date" name="date" defaultValue={date} max={today} className={inputClass} />
          </label>
          <button type="submit" className={buttonClass("secondary")}>
            Show
          </button>
        </form>
        {can(viewer, "reports.view_all", "reports.view_team") && (
          <a href={`/crm/api/reports/attendance?from=${startOfMonth(date)}&to=${date}`} className={buttonClass("secondary")}>
            <Download /> Export month to date
          </a>
        )}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Checked in" value={`${present}/${rows.length}`} tone="success" icon={<UserCheck />} />
        <StatCard label="Late" value={late} tone="warning" icon={<Timer />} />
        <StatCard label="On leave" value={leave} tone="info" icon={<CalendarOff />} />
        <StatCard label="Remote" value={remote} icon={<House />} />
      </div>
      <Card>
        <CardHeader title={formatDate(date)} description={`${rows.length} people`} />
        {rows.length ? (
          <Table>
            <THead>
              <tr>
                <th>Employee</th>
                <th>Status</th>
                <th>In</th>
                <th>Out</th>
                <th className="hidden md:table-cell">Worked</th>
                {hrEdit && <th className="w-10"><span className="sr-only">Edit</span></th>}
              </tr>
            </THead>
            <TBody>
              {rows.map((r) => {
                const rec = r.record;
                return (
                  <tr key={r.id}>
                    <td>
                      <PersonCell name={r.name} sub={`${r.employeeCode} · ${r.shift}`} photoFileId={r.photoFileId} href={`/crm/employees/${r.id}?tab=attendance`} />
                    </td>
                    <td>
                      {rec?.checkInAt ? (
                        <span className="flex flex-wrap gap-1">
                          <StatusBadge status={rec.status === "incomplete" ? (date === today ? "in_progress" : "incomplete") : rec.status} label={rec.status === "incomplete" ? (date === today ? (rec.workMode === "remote" ? "Working remotely" : "In office") : "No check-out") : rec.status === "absent" ? "Short day" : undefined} />
                          {rec.lateMinutes > 0 && <Badge tone="warning">Late {rec.lateMinutes}m</Badge>}
                        </span>
                      ) : r.onLeave ? (
                        <Badge tone="info">{r.onLeave === "none" ? "On leave" : "Half-day leave"}</Badge>
                      ) : r.wfh ? (
                        <Badge>WFH · not in</Badge>
                      ) : (
                        <Badge>Not checked in</Badge>
                      )}
                    </td>
                    <td className="tabular">{formatTime(rec?.checkInAt, tz)}</td>
                    <td className="tabular">
                      {formatTime(rec?.checkOutAt, tz)}
                      {rec?.checkOutSource === "auto" && <AutoCheckoutBadge />}
                    </td>
                    <td className="tabular hidden md:table-cell">{rec ? formatMinutes(rec.workedMinutes) : "—"}</td>
                    {hrEdit && (
                      <td>
                        {(r.id !== viewer.employee?.id || mayReviewOwnCorrection(viewer)) && (
                          <HrEditDialog employeeId={r.id} name={r.name} date={date} checkIn={rec?.checkInAt ? formatTime(rec.checkInAt, tz) : ""} checkOut={rec?.checkOutAt ? formatTime(rec.checkOutAt, tz) : ""} />
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </TBody>
          </Table>
        ) : (
          <EmptyState icon={<Users />} title="No one in scope" />
        )}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------ corrections */

async function Corrections() {
  const viewer = await requireViewer();
  const company = await getCompany();
  const tz = company.timezone;
  const rows = await listCorrections(viewer, "review");
  const everyone = can(viewer, "attendance.manage");
  if (!rows.length) return <Card><EmptyState icon={<Check />} title="No correction requests" description={everyone ? "Requests from all employees appear here." : "Requests from your team appear here."} /></Card>;
  const t = (d: Date | string | null | undefined) => formatTime(d ? new Date(d) : null, tz);
  // A requested time left blank keeps the record's existing time.
  const req = (d: Date | null) => (d ? t(d) : "unchanged");
  const pending = rows.filter((c) => c.status === "pending").length;
  return (
    <Card>
      <CardHeader
        title={everyone ? "All correction requests" : "Team correction requests"}
        description="Pending requests are listed first"
        action={pending ? <Badge tone="warning" dot>{pending} pending</Badge> : <Badge tone="success" dot>All decided</Badge>}
      />
      <Table>
        <THead>
          <tr>
            <th>Employee</th>
            <th>Date</th>
            <th>Record</th>
            <th>Requested</th>
            <th className="hidden lg:table-cell">Reason</th>
            <th>Status</th>
            <th className="text-right">Actions</th>
          </tr>
        </THead>
        <TBody>
          {rows.map((c) => {
            const own = c.employeeId === viewer.employee?.id;
            const name = `${c.firstName} ${c.lastName}`;
            // Before a decision: the record as it is now. After approval: the times it had before.
            const before = c.status === "pending" ? { in: c.currentCheckInAt, out: c.currentCheckOutAt } : c.previousValues ? { in: c.previousValues.checkInAt, out: c.previousValues.checkOutAt } : null;
            // Same check the server makes on approval: e.g. a new check-out earlier than the recorded check-in.
            const conflict = c.status === "pending" ? correctionConflict({ checkInAt: c.currentCheckInAt, checkOutAt: c.currentCheckOutAt }, c.requestedCheckInAt, c.requestedCheckOutAt) : null;
            const details = (
              <span className="block space-y-1 text-left">
                <span className="block">
                  {name} · {formatDate(c.workDate)}
                  {own ? " (your own request)" : ""}
                </span>
                <span className="block">
                  Current record: {before && (before.in || before.out) ? `in ${t(before.in)}, out ${t(before.out)}` : "no attendance recorded"}
                </span>
                <span className="block">
                  Requested: in {req(c.requestedCheckInAt)}, out {req(c.requestedCheckOutAt)}
                </span>
                <span className="block">Reason: {c.reason}</span>
              </span>
            );
            return (
              <tr key={c.id}>
                <td>
                  <PersonCell name={name} photoFileId={c.photoFileId} href={`/crm/employees/${c.employeeId}?tab=attendance`} />
                  <span className="mt-1 block max-w-[16rem] text-xs text-c-muted lg:hidden">{c.reason}</span>
                </td>
                <td className="tabular whitespace-nowrap">
                  {formatDate(c.workDate)}
                  <span className="block text-xs text-c-subtle">Sent {formatDateTime(c.createdAt, tz)}</span>
                </td>
                <td className="tabular text-ui whitespace-nowrap text-c-muted">
                  {before && (before.in || before.out) ? (
                    <>
                      In {t(before.in)}
                      <br />
                      Out {t(before.out)}
                      {c.status !== "pending" && <span className="block text-xs text-c-subtle">before the change</span>}
                    </>
                  ) : c.status === "pending" || c.status === "approved" ? (
                    <span className="text-xs text-c-subtle">No record</span>
                  ) : (
                    "—"
                  )}
                </td>
                <td className="tabular text-ui whitespace-nowrap">
                  In {req(c.requestedCheckInAt)}
                  <br />
                  Out {req(c.requestedCheckOutAt)}
                  {conflict && <span className="mt-1 block max-w-[14rem] text-xs whitespace-normal text-c-danger">Can&apos;t be applied: {conflict}</span>}
                </td>
                <td className="hidden max-w-xs text-ui text-c-muted lg:table-cell">{c.reason}</td>
                <td>
                  <StatusBadge status={c.status} />
                  {c.reviewedAt && (
                    <span className="block text-xs text-c-subtle">
                      {c.reviewerEmail ? `${c.reviewerEmail} · ` : ""}
                      {formatDateTime(c.reviewedAt, tz)}
                    </span>
                  )}
                  {c.reviewComment && <span className="block max-w-[14rem] text-xs text-c-subtle">“{c.reviewComment}”</span>}
                </td>
                <td className="text-right">
                  {c.status === "pending" &&
                    (!own || mayReviewOwnCorrection(viewer) ? (
                      <div className="flex justify-end gap-1.5">
                        {!conflict && <ConfirmAction action={reviewCorrectionAction} fields={{ id: c.id, decision: "approve" }} label="Approve" icon={<Check />} title="Approve this correction?" description={<>{details}<span className="mt-2 block">The record is updated to the requested times; the previous times are kept.</span></>} confirmLabel="Approve" withComment />}
                        <ConfirmAction action={reviewCorrectionAction} fields={{ id: c.id, decision: "reject" }} label="Reject" icon={<X />} variant="ghost" confirmVariant="danger" title="Reject this correction?" description={details} confirmLabel="Reject" withComment commentLabel="Reason" />
                      </div>
                    ) : (
                      <span className="text-xs text-c-subtle">Your request: another reviewer decides</span>
                    ))}
                </td>
              </tr>
            );
          })}
        </TBody>
      </Table>
    </Card>
  );
}

/* ------------------------------------------------------ break corrections */

const DAY_STATUS: Record<string, string> = { present: "Present", half_day: "Half day", absent: "Short day", incomplete: "No check-out" };

async function BreakCorrections() {
  const viewer = await requireViewer();
  const company = await getCompany();
  const tz = company.timezone;
  const rows = await listBreakCorrections(viewer, "review");
  const everyone = can(viewer, "attendance.manage");
  if (!rows.length) return <Card><EmptyState icon={<Coffee />} title="No break correction requests" description={everyone ? "Break corrections from all employees appear here." : "Break corrections from your team appear here."} /></Card>;
  const t = (d: Date | string | null | undefined) => formatTime(d ? new Date(d) : null, tz);
  const day = (s: string) => DAY_STATUS[s] ?? s;
  const pending = rows.filter((c) => c.status === "pending").length;
  return (
    <Card>
      <CardHeader
        title={everyone ? "All break correction requests" : "Team break correction requests"}
        description="Approving changes the break and recalculates that day's attendance"
        action={pending ? <Badge tone="warning" dot>{pending} pending</Badge> : <Badge tone="success" dot>All decided</Badge>}
      />
      <Table>
        <THead>
          <tr>
            <th>Employee</th>
            <th>Date</th>
            <th>Recorded break</th>
            <th>Requested</th>
            <th>Attendance</th>
            <th className="hidden lg:table-cell">Reason</th>
            <th>Status</th>
            <th className="text-right">Actions</th>
          </tr>
        </THead>
        <TBody>
          {rows.map((c) => {
            const own = c.employeeId === viewer.employee?.id;
            const name = `${c.firstName} ${c.lastName}`;
            const recorded = `${t(c.originalStartAt)}–${c.originalEndAt ? t(c.originalEndAt) : "not ended"}${c.recordedMinutes !== null ? ` (${formatMinutes(c.recordedMinutes)})` : ""}`;
            const requested = `${t(c.requestedStartAt ?? c.originalStartAt)}–${t(c.requestedEndAt)} (${formatMinutes(c.requestedMinutes)})`;
            // Pending: the day as it is now and what approval would make it. Approved: what it was and what it became.
            const effect =
              c.status === "pending"
                ? c.projected
                  ? { from: c.dayStatus, to: c.projected.status, worked: c.projected.workedMinutes }
                  : null
                : c.previousValues && c.appliedValues
                  ? { from: c.previousValues.status, to: c.appliedValues.status, worked: c.appliedValues.workedMinutes }
                  : null;
            const details = (
              <span className="block space-y-1 text-left">
                <span className="block">
                  {name} · {formatDate(c.workDate)}
                  {own ? " (your own request)" : ""}
                </span>
                <span className="block">Recorded break: {recorded}</span>
                <span className="block">Requested: {requested}</span>
                {effect && (
                  <span className="block">
                    Attendance: {day(effect.from)} → {day(effect.to)} ({formatMinutes(effect.worked)} worked)
                  </span>
                )}
                <span className="block">Reason: {c.reason}</span>
              </span>
            );
            return (
              <tr key={c.id}>
                <td>
                  <PersonCell name={name} photoFileId={c.photoFileId} href={`/crm/employees/${c.employeeId}?tab=attendance`} />
                  <span className="mt-1 block max-w-[16rem] text-xs text-c-muted lg:hidden">{c.reason}</span>
                </td>
                <td className="tabular whitespace-nowrap">
                  {formatDate(c.workDate)}
                  <span className="block text-xs text-c-subtle">Sent {formatDateTime(c.createdAt, tz)}</span>
                </td>
                <td className="tabular text-ui whitespace-nowrap text-c-muted">
                  {t(c.originalStartAt)}–{c.originalEndAt ? t(c.originalEndAt) : "not ended"}
                  {c.recordedMinutes !== null && <span className="block text-xs text-c-subtle">{formatMinutes(c.recordedMinutes)}</span>}
                </td>
                <td className="tabular text-ui whitespace-nowrap">
                  {t(c.requestedStartAt ?? c.originalStartAt)}–{t(c.requestedEndAt)}
                  <span className="block text-xs text-c-subtle">
                    {formatMinutes(c.requestedMinutes)}
                    {!c.requestedStartAt && " · start unchanged"}
                  </span>
                  {c.conflict && <span className="mt-1 block max-w-[14rem] text-xs whitespace-normal text-c-danger">Can&apos;t be applied: {c.conflict}</span>}
                </td>
                <td className="text-ui whitespace-nowrap">
                  {effect ? (
                    <>
                      {day(effect.from)} → <span className="font-medium">{day(effect.to)}</span>
                      <span className="tabular block text-xs text-c-subtle">
                        {formatMinutes(effect.worked)} worked{c.status === "pending" ? " if approved" : ""}
                      </span>
                    </>
                  ) : c.status === "pending" ? (
                    day(c.dayStatus)
                  ) : (
                    <span className="text-xs text-c-subtle">Unchanged</span>
                  )}
                </td>
                <td className="hidden max-w-xs text-ui text-c-muted lg:table-cell">{c.reason}</td>
                <td>
                  <StatusBadge status={c.status} />
                  {c.reviewedAt && (
                    <span className="block text-xs text-c-subtle">
                      {c.reviewerEmail ? `${c.reviewerEmail} · ` : ""}
                      {formatDateTime(c.reviewedAt, tz)}
                    </span>
                  )}
                  {c.reviewComment && <span className="block max-w-[14rem] text-xs text-c-subtle">“{c.reviewComment}”</span>}
                </td>
                <td>
                  {c.status === "pending" &&
                    (!own || mayReviewOwnCorrection(viewer) ? (
                      <div className="flex justify-end gap-1.5">
                        {!c.conflict && <ConfirmAction action={reviewBreakCorrectionAction} fields={{ id: c.id, decision: "approve" }} label="Approve" icon={<Check />} title="Approve this break correction?" description={<>{details}<span className="mt-2 block">The break is changed to the requested times and the day&apos;s attendance is recalculated; the previous values are kept.</span></>} confirmLabel="Approve" withComment />}
                        <ConfirmAction action={reviewBreakCorrectionAction} fields={{ id: c.id, decision: "reject" }} label="Reject" icon={<X />} variant="ghost" confirmVariant="danger" title="Reject this break correction?" description={details} confirmLabel="Reject" withComment commentLabel="Reason" />
                      </div>
                    ) : (
                      <span className="block text-right text-xs text-c-subtle">Your request: another reviewer decides</span>
                    ))}
                </td>
              </tr>
            );
          })}
        </TBody>
      </Table>
    </Card>
  );
}
