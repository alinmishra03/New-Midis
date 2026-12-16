import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { Briefcase, CalendarOff, Clock, FileText, History, House, KeyRound, ListChecks, Settings, ShieldCheck, TriangleAlert, UserCheck, UserPlus, Users, Wallet } from "lucide-react";
import { BarList, ColumnChart, SegmentedBar } from "@/components/crm/charts";
import { CheckInCard, type CheckInState } from "@/components/crm/CheckInCard";
import {
  ActionItems,
  DashboardSection,
  ActivityList,
  AnnouncementList,
  CelebrationList,
  HolidayList,
  LeaveBalances,
  ListCard,
  MeetingList,
  MiniStat,
  MonthSummary,
  PendingApprovals,
  QuickLinks,
  TaskList,
  TeamRoster,
  TeamTasks,
  ViewAll,
  WelcomeCard,
} from "@/components/crm/dashboard";
import { ButtonLink, Card, CardBody, CardHeader, EmptyState, Skeleton, StatCard, StatusBadge } from "@/components/crm/ui";
import { can, getTeamEmployeeIds, requireViewer } from "@/crm/auth/dal";
import { formatClock, formatDate, formatDateShort, shiftLabel, zonedMinutes } from "@/crm/lib/time";
import { getTodayState } from "@/crm/services/attendance";
import { getCompany } from "@/crm/services/company";
import {
  adminOverview,
  attendanceTrend,
  celebrations,
  departmentDistribution,
  hrActionItems,
  leaveByType,
  peopleStats,
  personalSummary,
  recentAnnouncements,
  teamOverview,
} from "@/crm/services/dashboard";

export const metadata: Metadata = { title: "Dashboard" };

const inr = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 0 });

export default async function DashboardPage() {
  const viewer = await requireViewer();
  const [company, teamIds] = await Promise.all([getCompany(), viewer.employee ? getTeamEmployeeIds(viewer.employee.id) : []]);
  const tz = company.timezone;

  const isAdmin = viewer.role.key === "super_admin";
  const isHR = !isAdmin && can(viewer, "employees.manage");
  const isFinance = can(viewer, "payroll.approve");
  const isManager = teamIds.length > 0 || viewer.role.key === "manager";

  const [personal, today, announcements, company30] = await Promise.all([
    personalSummary(viewer),
    viewer.employee ? getTodayState(viewer.employee.id) : null,
    recentAnnouncements(viewer, 4),
    celebrations(30),
  ]);

  const hour = Math.floor(zonedMinutes(new Date(), tz) / 60);
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

  const checkIn: CheckInState | null = today && {
    timezone: tz,
    isWorkingDay: today.ctx.isWorkingDay,
    isHoliday: today.ctx.isHoliday,
    onLeave: today.ctx.leave ? (today.ctx.leave.halfDay === "none" ? "full" : "half") : "none",
    wfhApproved: today.ctx.wfh,
    allowUnplannedRemote: today.ctx.schedule.allowUnplannedRemote,
    scheduleLabel: shiftLabel(today.ctx.schedule),
    scheduleStart: formatClock(today.ctx.schedule.startTime),
    checkInAt: today.record?.checkInAt?.toISOString() ?? null,
    checkOutAt: today.record?.checkOutAt?.toISOString() ?? null,
    checkOutAuto: today.record?.checkOutSource === "auto",
    workMode: today.record?.workMode ?? null,
    lateMinutes: today.record?.lateMinutes ?? 0,
    breakMinutes: today.record?.breakMinutes ?? 0,
    workedMinutes: today.record?.workedMinutes ?? 0,
    openBreakStartedAt: today.openBreak?.startAt.toISOString() ?? null,
    closedBreakMinutes: Math.round(
      today.breaks.filter((b) => b.endAt).reduce((s, b) => s + (b.endAt!.getTime() - b.startAt.getTime()) / 60000, 0),
    ),
  };

  return (
    <div className="space-y-6">
      <WelcomeCard
        date={formatDate(personal?.today ?? null)}
        greeting={
          <>
            {greeting}, {viewer.employee?.firstName ?? "there"}
          </>
        }
        subtitle={
          personal?.profile ? (
            <>
              {[personal.profile.designation, personal.profile.department].filter(Boolean).join(" · ") || "No designation set"}
              {personal.profile.manager && ` · Reports to ${personal.profile.manager}`}
            </>
          ) : undefined
        }
        role={viewer.role.name}
        // Links to pages every employee already has (their own leave, WFH, attendance, tasks and payslips).
        actions={
          viewer.employee
            ? [
                { label: "Apply for leave", href: "/crm/leave?apply=1", icon: <CalendarOff /> },
                { label: "Work from home", href: "/crm/wfh", icon: <House /> },
                { label: "Attendance", href: "/crm/attendance", icon: <Clock /> },
                { label: "My tasks", href: "/crm/tasks", icon: <ListChecks /> },
                { label: "Payslips", href: "/crm/payroll", icon: <Wallet /> },
              ]
            : undefined
        }
      />

      {/* ------------------------------------------------ my day (everyone) */}
      {personal && checkIn && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Warm-lit glass (presentation only): the day's key card stands out without breaking the light theme. */}
          <Card className="c-glass-accent">
            <CardHeader title="Today's attendance" action={<ViewAll href="/crm/attendance">History</ViewAll>} />
            <CardBody>
              {today?.exempt ? (
                <p className="text-sm text-c-muted">You don&apos;t need to check in or out — attendance isn&apos;t recorded for your role.</p>
              ) : (
                <CheckInCard state={checkIn} />
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="This month" description="Your attendance so far" action={<ViewAll href="/crm/attendance">Calendar</ViewAll>} />
            <CardBody>
              <MonthSummary month={personal.month} />
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Leave balance" action={<ButtonLink href="/crm/leave?apply=1" size="sm" variant="secondary">Apply</ButtonLink>} />
            <CardBody>
              <LeaveBalances balances={personal.balances} />
            </CardBody>
          </Card>
        </div>
      )}

      {!viewer.employee && (
        <Card>
          <EmptyState icon={<TriangleAlert />} title="Your account isn't linked to an employee record" description="Personal features (attendance, leave, payslips) need an employee record. Ask HR or a Super Admin to link it." />
        </Card>
      )}

      {/* ------------------------------------------------------- role views */}
      {/* Each role section streams in on its own, so the greeting, check-in and personal
          cards above don't wait for company-wide figures. */}
      {(isAdmin || isHR) && (
        <Suspense fallback={<CompanySkeleton admin={isAdmin} />}>
          <CompanySection admin={isAdmin} />
        </Suspense>
      )}
      {isManager && (
        <Suspense fallback={<TeamSkeleton members={teamIds.length} />}>
          <TeamSection />
        </Suspense>
      )}
      {isFinance && !isAdmin && (
        <Suspense fallback={<PayrollSkeleton />}>
          <PayrollSection />
        </Suspense>
      )}

      {/* -------------------------------------------------- personal lists */}
      {personal && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <ListCard title="My tasks" action={<ViewAll href="/crm/tasks" />} className="lg:col-span-2">
            <TaskList tasks={personal.myTasks} />
          </ListCard>
          <ListCard title="Upcoming meetings" action={<ViewAll href="/crm/calendar" />}>
            <MeetingList meetings={personal.upcomingMeetings} timezone={tz} />
          </ListCard>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <ListCard title="Announcements" action={<ViewAll href="/crm/announcements" />} className="lg:col-span-2">
          <AnnouncementList items={announcements} />
        </ListCard>
        <ListCard title="Birthdays & anniversaries" action={<ViewAll href="/crm/calendar" />}>
          <CelebrationList items={company30} />
        </ListCard>
      </div>

      {personal && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <ListCard title="Pending leave requests" action={<ViewAll href="/crm/leave" />}>
            {personal.pendingLeave.length ? (
              <ul className="divide-y divide-c-divider">
                {personal.pendingLeave.map((l) => (
                  <li key={l.id} className="flex items-center justify-between gap-3 px-5 py-3 text-sm">
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{l.type}</span>
                      <span className="text-xs text-c-muted">
                        {formatDateShort(l.startDate)}
                        {l.endDate !== l.startDate && ` – ${formatDateShort(l.endDate)}`} · {Number(l.days)} day{Number(l.days) === 1 ? "" : "s"}
                      </span>
                    </span>
                    <StatusBadge status="pending" />
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState icon={<CalendarOff />} title="No pending requests" />
            )}
          </ListCard>
          <ListCard title="Upcoming holidays" action={<ViewAll href="/crm/calendar" />}>
            <HolidayList holidays={personal.holidays} />
          </ListCard>
          <ListCard title="My recent activity">
            <ActivityList items={personal.activity} />
          </ListCard>
        </div>
      )}
    </div>
  );
}

/* ---------------------------------------------------------- section loading */

/*
 * Placeholders for the role sections while their data streams in. Each one
 * repeats its section's heading, grids and card shells at every breakpoint, with
 * minimum heights taken from the section's usual content, so the cards below
 * stay roughly where they are when the content arrives. Cards whose length
 * depends on the data (lists, empty states) can still move the page a little.
 */

/** Wraps a section's placeholders and announces that it is loading. */
function SectionLoading({ id, title, description, children }: { id: string; title: string; description: string; children: ReactNode }) {
  return (
    <DashboardSection id={id} title={title} description={description}>
      <div role="status" aria-live="polite" aria-busy="true" className="space-y-4">
        <span className="sr-only">Loading {title.toLowerCase()}…</span>
        {children}
      </div>
    </DashboardSection>
  );
}

/** Same box as a StatCard: label row, value, and the hint line when the card always has one. */
function StatSkeleton({ icon = true, hint = false }: { icon?: boolean; hint?: boolean }) {
  return (
    <div className="c-glass-stat rounded-xl border border-c-border bg-c-surface p-4 shadow-c">
      <div className="flex min-h-10 items-start justify-between gap-3">
        <Skeleton className="h-3.5 w-20 max-w-full" />
        {icon && <Skeleton className="size-8 shrink-0 rounded-lg" />}
      </div>
      <Skeleton className="mt-3 h-6 w-14" />
      {hint && <Skeleton className="mt-2 h-4 w-24 max-w-full" />}
    </div>
  );
}

/** Same shell as a Card with a CardHeader. `className` carries the card's usual height and column span. */
function CardSkeleton({ className = "", description = false, children }: { className?: string; description?: boolean; children?: ReactNode }) {
  return (
    <div className={`c-glass flex flex-col overflow-hidden rounded-xl border border-c-border bg-c-surface shadow-c ${className}`}>
      <div className="flex min-h-14 flex-col justify-center gap-1.5 border-b border-c-divider px-5 py-3">
        <Skeleton className="h-4 w-32 max-w-full" />
        {description && <Skeleton className="h-3.5 w-44 max-w-full" />}
      </div>
      {children ?? (
        <div className="space-y-3 p-5">
          {[88, 74, 60].map((w) => (
            <Skeleton key={w} className="h-3.5" style={{ width: `${w}%` }} />
          ))}
        </div>
      )}
    </div>
  );
}

/** Same grid and tile size as QuickLinks. */
function QuickLinksSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="grid grid-cols-1 gap-2 p-4 min-[420px]:grid-cols-2 sm:grid-cols-3">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-lg border border-c-border px-3 py-2.5">
          <Skeleton className="size-8 shrink-0 rounded-lg" />
          <Skeleton className="h-3.5 flex-1" />
        </div>
      ))}
    </div>
  );
}

function CompanySkeleton({ admin }: { admin: boolean }) {
  return (
    <SectionLoading id="company-h" title={admin ? "Company overview" : "HR overview"} description="Today across MIDIS. Open any card for the details.">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {[0, 1, 2, 3, 4].map((i) => (
          <StatSkeleton key={i} />
        ))}
        <StatSkeleton hint />
      </div>
      {/* Attendance chart, HR action items */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <CardSkeleton description className="min-h-72 lg:col-span-2" />
        <CardSkeleton className="min-h-60" />
      </div>
      {/* Departments, leave taken, then payroll (admin) or quick actions (HR) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <CardSkeleton className="min-h-88" />
        <CardSkeleton description className="min-h-44" />
        {admin ? (
          <CardSkeleton className="min-h-44" />
        ) : (
          <CardSkeleton>
            <QuickLinksSkeleton />
          </CardSkeleton>
        )}
      </div>
      {admin && (
        <>
          {/* Recruitment, user accounts, system activity (its entries wrap most in the narrow three-column layout) */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <CardSkeleton description className="min-h-44" />
            <CardSkeleton className="min-h-96" />
            <CardSkeleton className="min-h-130 lg:min-h-177 xl:min-h-138" />
          </div>
          {/* Administration */}
          <CardSkeleton>
            <QuickLinksSkeleton />
          </CardSkeleton>
        </>
      )}
    </SectionLoading>
  );
}

/** `members` is the size of the viewer's team, already known to the page, so the roster placeholder has one row per person. */
function TeamSkeleton({ members }: { members: number }) {
  return (
    <SectionLoading id="team-h" title="My team" description="Availability, approvals and progress for the people who report to you.">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatSkeleton />
        <StatSkeleton hint />
        <StatSkeleton />
        <StatSkeleton />
      </div>
      {/* Team availability, pending approvals */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {members > 0 ? (
          <CardSkeleton className="lg:col-span-2">
            <div className="divide-y divide-c-divider">
              {Array.from({ length: members }, (_, i) => (
                <div key={i} className="flex h-14 items-center gap-3 px-5">
                  <Skeleton className="size-[30px] shrink-0 rounded-full" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-3.5 w-32 max-w-full" />
                    <Skeleton className="h-3 w-20 max-w-full" />
                  </div>
                  <Skeleton className="h-5 w-24 shrink-0 rounded-full" />
                </div>
              ))}
            </div>
          </CardSkeleton>
        ) : (
          <CardSkeleton className="min-h-60 lg:col-span-2" />
        )}
        <CardSkeleton className="min-h-64" />
      </div>
      {/* Task progress, performance reviews, attendance chart */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <CardSkeleton className="min-h-54" />
        <CardSkeleton className="min-h-42" />
        <CardSkeleton description className="min-h-64" />
      </div>
    </SectionLoading>
  );
}

function PayrollSkeleton() {
  return (
    <SectionLoading id="payroll-h" title="Payroll" description="The latest payroll run.">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatSkeleton />
        <StatSkeleton icon={false} hint />
        <StatSkeleton icon={false} />
      </div>
    </SectionLoading>
  );
}

/* --------------------------------------------------------------- HR + admin */

async function CompanySection({ admin }: { admin: boolean }) {
  const [stats, depts, trend, leave, actions, overview] = await Promise.all([
    peopleStats("all"),
    departmentDistribution(),
    attendanceTrend("all", 14),
    leaveByType("all"),
    hrActionItems(),
    admin ? adminOverview() : null,
  ]);
  const expected = stats.expectedToday;

  return (
    <DashboardSection id="company-h" title={admin ? "Company overview" : "HR overview"} description="Today across MIDIS. Open any card for the details.">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Total employees" value={stats.total} icon={<Users />} href="/crm/employees" />
        <StatCard label="Active employees" value={stats.active} icon={<UserCheck />} tone="success" href="/crm/employees?status=active" />
        <StatCard label="Checked in today" value={`${stats.checkedIn}/${expected}`} icon={<Clock />} tone="info" href="/crm/attendance?tab=team" highlight />
        <StatCard label="Late arrivals" value={stats.lateToday} icon={<TriangleAlert />} tone="warning" href="/crm/attendance?tab=team" />
        <StatCard label="On leave today" value={stats.onLeaveToday} hint={stats.wfhToday ? `${stats.wfhToday} working from home` : undefined} icon={<CalendarOff />} tone="accent" href="/crm/leave?tab=calendar" />
        <StatCard label="New joiners" value={stats.newJoiners} hint="Last 30 days" icon={<UserPlus />} href="/crm/employees?sort=joined" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader title="Attendance rate" description="Share of staff checked in, last 14 working days" />
          <CardBody>
            <ColumnChart data={trend} max={100} suffix="%" label="Attendance rate by day" valueLabel="Checked in" />
          </CardBody>
        </Card>
        <ListCard title="HR action items">
          <ActionItems items={actions} />
        </ListCard>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader title="Employees by department" action={<ViewAll href="/crm/employees" />} />
          <CardBody>
            <BarList items={depts} empty="No employees yet." />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Leave taken this year" description="Approved days by type" action={<ViewAll href="/crm/reports?r=leave" />} />
          <CardBody>
            <BarList items={leave} suffix=" d" empty="No approved leave yet this year." />
          </CardBody>
        </Card>
        {overview ? (
          <Card>
            <CardHeader title="Payroll" action={<ViewAll href="/crm/payroll" />} />
            <CardBody>
              {overview.payroll ? (
                <div>
                  <p className="text-ui text-c-muted">{overview.payroll.label}</p>
                  <p className="tabular mt-1 text-2xl leading-none font-semibold tracking-[-0.02em]">{inr.format(overview.payroll.net)}</p>
                  <p className="mt-1 flex items-center gap-2 text-xs text-c-muted">
                    <StatusBadge status={overview.payroll.status} /> {overview.payroll.employees} payslips
                  </p>
                </div>
              ) : (
                <EmptyState icon={<Wallet />} title="No payroll runs yet" action={<ButtonLink href="/crm/payroll" size="sm">Open payroll</ButtonLink>} />
              )}
            </CardBody>
          </Card>
        ) : (
          <Card>
            <CardHeader title="Quick actions" />
            <QuickLinks
              links={[
                { label: "Add employee", href: "/crm/employees/new", icon: <UserPlus /> },
                { label: "Approvals", href: "/crm/leave?tab=approvals", icon: <CalendarOff /> },
                { label: "Attendance", href: "/crm/attendance?tab=team", icon: <Clock /> },
                { label: "Documents", href: "/crm/documents", icon: <FileText /> },
                { label: "Recruitment", href: "/crm/recruitment", icon: <Briefcase /> },
                { label: "Reports", href: "/crm/reports", icon: <ListChecks /> },
              ]}
            />
          </Card>
        )}
      </div>

      {overview && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card>
            <CardHeader title="Recruitment" description={`${overview.recruitment.openJobs} open position${overview.recruitment.openJobs === 1 ? "" : "s"}`} action={<ViewAll href="/crm/recruitment" />} />
            <CardBody>
              <SegmentedBar segments={overview.recruitment.pipeline} label="Candidates by stage" />
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="User accounts" action={<ViewAll href="/crm/settings/users">Manage</ViewAll>} />
            <CardBody className="space-y-4">
              <div className="grid grid-cols-3 gap-2 text-center">
                <MiniStat label="Active" value={overview.users.active} tone="success" />
                <MiniStat label="Invited" value={overview.users.invited} tone="warning" />
                <MiniStat label="Disabled" value={overview.users.disabled} tone="neutral" />
              </div>
              <BarList items={overview.users.byRole.map((r) => ({ label: r.role, value: r.n }))} />
            </CardBody>
          </Card>
          <ListCard title="System activity" action={<ViewAll href="/crm/settings/audit" />}>
            <ActivityList items={overview.recentActivity} />
          </ListCard>
        </div>
      )}

      {admin && (
        <Card>
          <CardHeader title="Administration" />
          <QuickLinks
            links={[
              { label: "Users & invites", href: "/crm/settings/users", icon: <KeyRound /> },
              { label: "Roles & permissions", href: "/crm/settings/roles", icon: <ShieldCheck /> },
              { label: "Company settings", href: "/crm/settings", icon: <Settings /> },
              { label: "Leave & attendance policy", href: "/crm/settings/policies", icon: <CalendarOff /> },
              { label: "Work from home", href: "/crm/wfh?tab=approvals", icon: <House /> },
              { label: "Audit log", href: "/crm/settings/audit", icon: <History /> },
            ]}
          />
        </Card>
      )}
    </DashboardSection>
  );
}

/* --------------------------------------------------------------- managers */

async function TeamSection() {
  const viewer = await requireViewer();
  // The trend only needs the team's ids (the same memoised list teamOverview uses), so both load together.
  const teamIds = viewer.employee ? await getTeamEmployeeIds(viewer.employee.id) : null;
  const [team, trend] = await Promise.all([teamOverview(viewer), teamIds ? attendanceTrend(teamIds, 10) : null]);
  if (!team || !trend) return null;
  const s = team.stats;
  const inOffice = team.roster.filter((r) => r.state === "in_office").length;
  const remote = team.roster.filter((r) => r.state === "remote").length;

  return (
    <DashboardSection id="team-h" title="My team" description="Availability, approvals and progress for the people who report to you.">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Team members" value={team.roster.length} icon={<Users />} />
        <StatCard label="Available today" value={`${inOffice + remote}`} hint={`${inOffice} in office · ${remote} remote`} icon={<UserCheck />} tone="success" highlight />
        <StatCard label="On leave today" value={s.onLeaveToday} icon={<CalendarOff />} tone="accent" />
        <StatCard label="Pending approvals" value={team.approvals.leave.length + team.approvals.wfh.length + team.approvals.corrections} icon={<ListChecks />} tone="warning" />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <ListCard title="Team availability today" action={<ViewAll href="/crm/attendance?tab=team" />} className="lg:col-span-2">
          <TeamRoster roster={team.roster} />
        </ListCard>
        <ListCard title="Pending approvals" action={<ViewAll href="/crm/leave?tab=approvals" />}>
          <PendingApprovals approvals={team.approvals} />
        </ListCard>
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader title="Team task progress" action={<ViewAll href="/crm/tasks?view=team" />} />
          <TeamTasks tasks={team.tasks} />
        </Card>
        <Card>
          <CardHeader title="Performance reviews" action={<ViewAll href="/crm/performance" />} />
          <CardBody>
            <SegmentedBar
              label="Team reviews by status"
              segments={[
                { label: "Self-assessment", value: team.reviews.selfAssessment },
                { label: "Awaiting you", value: team.reviews.managerReview },
                { label: "Completed", value: team.reviews.completed },
              ]}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Team attendance" description="Last 10 working days" />
          <CardBody>
            <ColumnChart data={trend} max={100} height={150} suffix="%" label="Team attendance rate" />
          </CardBody>
        </Card>
      </div>
    </DashboardSection>
  );
}

/* ---------------------------------------------------------------- finance */

async function PayrollSection() {
  const overview = await adminOverview();
  return (
    <DashboardSection id="payroll-h" title="Payroll" description="The latest payroll run.">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatCard label="Latest run" value={overview.payroll?.label ?? "None yet"} icon={<Wallet />} href="/crm/payroll" />
        <StatCard label="Net pay" value={overview.payroll ? inr.format(overview.payroll.net) : "—"} hint={overview.payroll ? `${overview.payroll.employees} payslips` : undefined} highlight />
        <StatCard label="Status" value={overview.payroll ? <StatusBadge status={overview.payroll.status} /> : "—"} />
      </div>
    </DashboardSection>
  );
}

