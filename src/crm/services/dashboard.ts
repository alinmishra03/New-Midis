import "server-only";
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { db } from "@/crm/db";
import {
  announcements,
  attendanceCorrections,
  attendanceRecords,
  auditLogs,
  candidates,
  companySettings,
  departments,
  designations,
  employees,
  jobOpenings,
  leaveRequests,
  leaveTypes,
  meetingParticipants,
  meetings,
  onboardingTasks,
  passwordResetRequests,
  payrollRuns,
  payslips,
  performanceReviews,
  roles,
  tasks,
  users,
  wfhRequests,
} from "@/crm/db/schema";
import { getTeamEmployeeIds, type Viewer } from "@/crm/auth/dal";
import { addDays, nextAnniversary, startOfMonth, endOfMonth, todayIn, isoWeekday, type ISODate } from "@/crm/lib/time";
import { cachedDepartmentStats, getCompany, getDefaultSchedule, getHolidaysBetween, publicHolidaySet } from "./company";
import { attendanceExemptIds, monthSummary } from "./attendance";
import { currentLeaveYear, getBalances } from "./leave";

const ACTIVE_LIST = ["probation", "active", "notice"] as const;
const ACTIVE_SET = new Set<string>(ACTIVE_LIST);
const ACTIVE = inArray(employees.employmentStatus, [...ACTIVE_LIST]);

type DeptItem = { label: string; value: number; href: string };

/* ------------------------------------------------------------- personal */

export async function personalSummary(viewer: Viewer) {
  const company = await getCompany();
  const today = todayIn(company.timezone);
  const emp = viewer.employee;
  if (!emp) return null;

  const mgr = db
    .select({ id: employees.id, name: sql<string>`${employees.firstName} || ' ' || ${employees.lastName}`.as("mgr_name") })
    .from(employees)
    .as("mgr");

  const [profileRows, month, balances, pendingLeave, myTasks, upcomingMeetings, holidays, activity] = await Promise.all([
    db
      .select({
        designation: designations.title,
        department: departments.name,
        joiningDate: employees.joiningDate,
        employmentStatus: employees.employmentStatus,
        workLocation: employees.workLocation,
        manager: mgr.name,
      })
      .from(employees)
      .leftJoin(designations, eq(designations.id, employees.designationId))
      .leftJoin(departments, eq(departments.id, employees.departmentId))
      .leftJoin(mgr, eq(mgr.id, employees.managerId))
      .where(eq(employees.id, emp.id)),
    monthSummary(emp.id, startOfMonth(today), endOfMonth(today)),
    getBalances(emp.id),
    db
      .select({ id: leaveRequests.id, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, days: leaveRequests.days, type: leaveTypes.name })
      .from(leaveRequests)
      .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
      .where(and(eq(leaveRequests.employeeId, emp.id), eq(leaveRequests.status, "pending")))
      .orderBy(asc(leaveRequests.startDate))
      .limit(5),
    db
      .select({ id: tasks.id, title: tasks.title, status: tasks.status, priority: tasks.priority, dueDate: tasks.dueDate, progress: tasks.progress })
      .from(tasks)
      .where(and(eq(tasks.assigneeId, emp.id), ne(tasks.status, "completed")))
      .orderBy(sql`${tasks.dueDate} asc nulls last`, desc(tasks.createdAt))
      .limit(6),
    upcomingMeetingsFor(emp.id, 5),
    getHolidaysBetween(today, addDays(today, 90)),
    db
      .select({ id: auditLogs.id, summary: auditLogs.summary, createdAt: auditLogs.createdAt })
      .from(auditLogs)
      .where(eq(auditLogs.actorUserId, viewer.userId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(6),
  ]);

  const profile = profileRows[0];
  return {
    today,
    profile: profile ? { ...profile, manager: profile.manager ? profile.manager.trim() : null } : null,
    month,
    balances,
    pendingLeave,
    myTasks,
    upcomingMeetings,
    holidays: holidays.slice(0, 5),
    activity,
  };
}

export async function upcomingMeetingsFor(employeeId: string, limit: number) {
  const now = new Date();
  const mine = db.select({ id: meetingParticipants.meetingId }).from(meetingParticipants).where(eq(meetingParticipants.employeeId, employeeId));
  return db
    .select({ id: meetings.id, title: meetings.title, startAt: meetings.startAt, endAt: meetings.endAt, location: meetings.location, meetingLink: meetings.meetingLink, scope: meetings.scope })
    .from(meetings)
    .where(and(gte(meetings.endAt, now), or(eq(meetings.scope, "company"), eq(meetings.organizerId, employeeId), inArray(meetings.id, mine))))
    .orderBy(asc(meetings.startAt))
    .limit(limit);
}

export async function recentAnnouncements(viewer: Viewer, limit = 4) {
  const deptId = viewer.employee?.departmentId;
  return db
    .select({ id: announcements.id, title: announcements.title, body: announcements.body, category: announcements.category, isImportant: announcements.isImportant, isPinned: announcements.isPinned, publishedAt: announcements.publishedAt })
    .from(announcements)
    .where(and(eq(announcements.status, "published"), deptId ? or(isNull(announcements.departmentId), eq(announcements.departmentId, deptId)) : isNull(announcements.departmentId)))
    .orderBy(desc(announcements.isPinned), desc(announcements.publishedAt))
    .limit(limit);
}

/**
 * Birthdays (day and month only — never the year or age) and work
 * anniversaries in the next `days` days, for active employees.
 */
export async function celebrations(days = 30, employeeIds?: string[]) {
  const company = await getCompany();
  const today = todayIn(company.timezone);
  const horizon = addDays(today, days);
  const conds = [ACTIVE];
  if (employeeIds) conds.push(inArray(employees.id, employeeIds.length ? employeeIds : ["00000000-0000-0000-0000-000000000000"]));
  // Pre-filter to month-days in [today, horizon] in PostgreSQL (including 02-29 whenever 02-28 falls in range)
  // so large directories don't transfer every employee row to Node.js.
  if (days >= 0 && days < 365) {
    const mmdd = new Set<string>();
    for (let d = today; d <= horizon; d = addDays(d, 1)) mmdd.add(d.slice(5));
    if (mmdd.has("02-28")) mmdd.add("02-29");
    const list = [...mmdd];
    conds.push(or(inArray(sql`to_char(${employees.dateOfBirth}, 'MM-DD')`, list), inArray(sql`to_char(${employees.joiningDate}, 'MM-DD')`, list))!);
  }
  const rows = await db
    .select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, photoFileId: employees.photoFileId, dateOfBirth: employees.dateOfBirth, joiningDate: employees.joiningDate })
    .from(employees)
    .where(and(...conds));
  const out: { employeeId: string; name: string; photoFileId: string | null; kind: "birthday" | "anniversary"; date: ISODate; years?: number }[] = [];
  for (const r of rows) {
    const name = `${r.firstName} ${r.lastName}`.trim();
    if (r.dateOfBirth) {
      const n = nextAnniversary(r.dateOfBirth, today);
      if (n.date <= horizon) out.push({ employeeId: r.id, name, photoFileId: r.photoFileId, kind: "birthday", date: n.date });
    }
    const a = nextAnniversary(r.joiningDate, today);
    if (a.years >= 1 && a.date <= horizon) out.push({ employeeId: r.id, name, photoFileId: r.photoFileId, kind: "anniversary", date: a.date, years: a.years });
  }
  return out.sort((x, y) => x.date.localeCompare(y.date)).slice(0, 8);
}

/* ------------------------------------------------------- people analytics */

async function workingDaysBack(today: ISODate, n: number) {
  const [schedule, holidays] = await Promise.all([getDefaultSchedule(), publicHolidaySet(addDays(today, -n * 2 - 7), today)]);
  const out: ISODate[] = [];
  for (let d = today; out.length < n; d = addDays(d, -1)) {
    if (schedule.workingDays.includes(isoWeekday(d)) && !holidays.has(d)) out.unshift(d);
    if (d < addDays(today, -n * 3)) break;
  }
  return out;
}

/** Headline people numbers for a set of employees (or everyone). */
export async function peopleStats(scopeIds: string[] | "all", opts: { includeRecords?: boolean } = {}) {
  const includeRecords = opts.includeRecords ?? true;
  const [company, exempt] = await Promise.all([getCompany(), attendanceExemptIds()]);
  const today = todayIn(company.timezone);
  const thirtyDaysAgo = addDays(today, -30);
  const emptyId = "00000000-0000-0000-0000-000000000000";
  const inScope = scopeIds === "all" ? undefined : inArray(employees.id, scopeIds.length ? scopeIds : [emptyId]);
  const recScope = scopeIds === "all" ? undefined : inArray(attendanceRecords.employeeId, scopeIds.length ? scopeIds : [emptyId]);
  const leaveScope = scopeIds === "all" ? undefined : inArray(leaveRequests.employeeId, scopeIds.length ? scopeIds : [emptyId]);
  const wfhScope = scopeIds === "all" ? undefined : inArray(wfhRequests.employeeId, scopeIds.length ? scopeIds : [emptyId]);
  const exemptList = [...exempt];

  const [empAggs, attSummary, leaveRows, wfhSummary] = await Promise.all([
    db
      .select({
        total: count(),
        active: sql<number>`count(*) filter (where ${ACTIVE})::int`,
        newJoiners: sql<number>`count(*) filter (where ${and(ACTIVE, gte(employees.joiningDate, thirtyDaysAgo))})::int`,
        activeNonExempt: sql<number>`count(*) filter (where ${and(ACTIVE, exemptList.length ? notInArray(employees.id, exemptList) : undefined)})::int`,
      })
      .from(employees)
      .where(inScope),
    includeRecords
      ? db
          .select({
            employeeId: attendanceRecords.employeeId,
            checkInAt: attendanceRecords.checkInAt,
            checkOutAt: attendanceRecords.checkOutAt,
            workMode: attendanceRecords.workMode,
            lateMinutes: attendanceRecords.lateMinutes,
          })
          .from(attendanceRecords)
          .where(and(eq(attendanceRecords.workDate, today), recScope, exemptList.length ? notInArray(attendanceRecords.employeeId, exemptList) : undefined))
      : db
          .select({
            checkedIn: sql<number>`count(*) filter (where ${attendanceRecords.checkInAt} is not null)::int`,
            lateToday: sql<number>`count(*) filter (where ${attendanceRecords.lateMinutes} > 0)::int`,
          })
          .from(attendanceRecords)
          .where(and(eq(attendanceRecords.workDate, today), recScope, exemptList.length ? notInArray(attendanceRecords.employeeId, exemptList) : undefined)),
    db
      .select({ employeeId: leaveRequests.employeeId, employmentStatus: employees.employmentStatus })
      .from(leaveRequests)
      .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
      .where(and(eq(leaveRequests.status, "approved"), lte(leaveRequests.startDate, today), gte(leaveRequests.endDate, today), leaveScope)),
    includeRecords
      ? db
          .selectDistinct({ employeeId: wfhRequests.employeeId })
          .from(wfhRequests)
          .where(and(eq(wfhRequests.status, "approved"), lte(wfhRequests.startDate, today), gte(wfhRequests.endDate, today), wfhScope))
      : db
          .select({ n: sql<number>`count(distinct ${wfhRequests.employeeId})::int` })
          .from(wfhRequests)
          .where(and(eq(wfhRequests.status, "approved"), lte(wfhRequests.startDate, today), gte(wfhRequests.endDate, today), wfhScope)),
  ]);

  const counts = empAggs[0];
  const leaveByEmp = new Map<string, string>();
  for (const l of leaveRows) leaveByEmp.set(l.employeeId, l.employmentStatus);
  let activeNonExemptOnLeave = 0;
  for (const [id, st] of leaveByEmp) {
    if (ACTIVE_SET.has(st) && !exempt.has(id)) activeNonExemptOnLeave++;
  }
  const expectedToday = Math.max(0, (counts?.activeNonExempt ?? 0) - activeNonExemptOnLeave);

  const todayRecords = includeRecords
    ? (attSummary as { employeeId: string; checkInAt: Date | null; checkOutAt: Date | null; workMode: "office" | "remote"; lateMinutes: number }[])
    : [];
  const attAgg = !includeRecords ? (attSummary as { checkedIn: number; lateToday: number }[])[0] : undefined;
  const wfhList = includeRecords ? (wfhSummary as { employeeId: string }[]) : [];
  const wfhAgg = !includeRecords ? (wfhSummary as { n: number }[])[0] : undefined;

  return {
    today,
    total: counts?.total ?? 0,
    active: counts?.active ?? 0,
    newJoiners: counts?.newJoiners ?? 0,
    /** Active, not on leave and not attendance-exempt: who should check in today. */
    expectedToday,
    exemptIds: exempt,
    checkedIn: includeRecords ? todayRecords.filter((r) => r.checkInAt).length : (attAgg?.checkedIn ?? 0),
    lateToday: includeRecords ? todayRecords.filter((r) => r.lateMinutes > 0).length : (attAgg?.lateToday ?? 0),
    onLeaveToday: leaveByEmp.size,
    wfhToday: includeRecords ? wfhList.length : (wfhAgg?.n ?? 0),
    todayRecords,
    leaveTodayIds: new Set(leaveByEmp.keys()),
    wfhTodayIds: new Set(wfhList.map((w) => w.employeeId)),
  };
}

export async function departmentDistribution() {
  return cachedDepartmentStats(async () => {
    const rows = await unionAll(
      db
        .select({ id: sql<string | null>`${departments.id}::text`, name: departments.name, n: count(employees.id) })
        .from(departments)
        .leftJoin(employees, and(eq(employees.departmentId, departments.id), ACTIVE))
        .where(eq(departments.isActive, true))
        .groupBy(departments.id, departments.name),
      db
        .select({ id: sql<string | null>`null`, name: sql<string>`'No department'`, n: count() })
        .from(employees)
        .where(and(ACTIVE, isNull(employees.departmentId))),
    );
    const list: DeptItem[] = [];
    for (const r of rows) {
      if (r.id === null) {
        if (r.n) list.push({ label: "No department", value: r.n, href: "/crm/employees" });
      } else {
        list.push({ label: r.name, value: r.n, href: `/crm/employees?department=${r.id}` });
      }
    }
    return list.sort((a, b) => b.value - a.value);
  });
}

/** Attendance rate (checked in / active headcount) for the last n working days. */
export async function attendanceTrend(scopeIds: string[] | "all", n = 14) {
  const company = await getCompany();
  const today = todayIn(company.timezone);
  const [days, exempt] = await Promise.all([workingDaysBack(today, n), attendanceExemptIds()]);
  if (!days.length) return [];
  const exemptList = [...exempt];
  const emptyId = "00000000-0000-0000-0000-000000000000";
  const recScope = scopeIds === "all" ? undefined : inArray(attendanceRecords.employeeId, scopeIds.length ? scopeIds : [emptyId]);
  const empScope = scopeIds === "all" ? undefined : inArray(employees.id, scopeIds.length ? scopeIds : [emptyId]);
  const hcSelect = Object.fromEntries(
    days.map((d, i) => [
      `d${i}`,
      sql<number>`count(*) filter (where ${employees.joiningDate} <= ${d} and (${employees.exitDate} is null or ${employees.exitDate} >= ${d}))::int`,
    ]),
  );

  const [rows, [hc]] = await Promise.all([
    db
      .select({
        date: attendanceRecords.workDate,
        present: sql<number>`count(*) filter (where ${attendanceRecords.checkInAt} is not null)::int`,
        late: sql<number>`count(*) filter (where ${attendanceRecords.lateMinutes} > 0)::int`,
      })
      .from(attendanceRecords)
      .where(and(gte(attendanceRecords.workDate, days[0]!), lte(attendanceRecords.workDate, today), recScope, exemptList.length ? notInArray(attendanceRecords.employeeId, exemptList) : undefined))
      .groupBy(attendanceRecords.workDate),
    db
      .select(hcSelect)
      .from(employees)
      .where(and(empScope, exemptList.length ? notInArray(employees.id, exemptList) : undefined)),
  ]);

  const byDate = new Map(rows.map((r) => [r.date, r]));
  return days.map((d, i) => {
    const r = byDate.get(d);
    const headcount = Number(hc?.[`d${i}`] ?? 0);
    const present = r?.present ?? 0;
    return {
      label: `${Number(d.slice(8))}/${Number(d.slice(5, 7))}`,
      value: headcount ? Math.round((present / headcount) * 100) : 0,
      detail: `${present} of ${headcount} checked in${r?.late ? `, ${r.late} late` : ""}`,
    };
  });
}

/** Approved leave days this leave year, by type. */
export async function leaveByType(scopeIds: string[] | "all") {
  const { from, to } = await currentLeaveYear();
  const rows = await db
    .select({ name: leaveTypes.name, days: sql<string>`coalesce(sum(${leaveRequests.days}), 0)` })
    .from(leaveTypes)
    .leftJoin(
      leaveRequests,
      and(
        eq(leaveRequests.leaveTypeId, leaveTypes.id),
        eq(leaveRequests.status, "approved"),
        gte(leaveRequests.startDate, from),
        lte(leaveRequests.startDate, to),
        scopeIds === "all" ? undefined : inArray(leaveRequests.employeeId, scopeIds.length ? scopeIds : ["00000000-0000-0000-0000-000000000000"]),
      ),
    )
    .where(eq(leaveTypes.isActive, true))
    .groupBy(leaveTypes.id, leaveTypes.name, leaveTypes.sortOrder)
    .orderBy(asc(leaveTypes.sortOrder));
  return rows.map((r) => ({ label: r.name, value: Number(r.days) }));
}

/* ----------------------------------------------------------- action items */

export async function hrActionItems() {
  const company = await getCompany();
  const probationCutoff = addDays(todayIn(company.timezone), -90);
  const [counts] = await db
    .select({
      leave: sql<number>`(select count(*)::int from ${leaveRequests} where ${eq(leaveRequests.status, "pending")})`,
      wfh: sql<number>`(select count(*)::int from ${wfhRequests} where ${eq(wfhRequests.status, "pending")})`,
      corr: sql<number>`(select count(*)::int from ${attendanceCorrections} where ${eq(attendanceCorrections.status, "pending")})`,
      resets: sql<number>`(select count(*)::int from ${passwordResetRequests} where ${eq(passwordResetRequests.status, "pending")})`,
      onboarding: sql<number>`(select count(distinct ${onboardingTasks.employeeId})::int from ${onboardingTasks} where ${isNull(onboardingTasks.completedAt)})`,
      probation: sql<number>`(select count(*)::int from ${employees} where ${and(eq(employees.employmentStatus, "probation"), lte(employees.joiningDate, probationCutoff))})`,
    })
    .from(companySettings)
    .where(eq(companySettings.id, 1));
  return [
    { key: "leave", label: "Leave requests awaiting approval", count: counts?.leave ?? 0, href: "/crm/leave?tab=approvals" },
    { key: "wfh", label: "Work-from-home requests awaiting approval", count: counts?.wfh ?? 0, href: "/crm/wfh?tab=approvals" },
    { key: "corrections", label: "Attendance corrections to review", count: counts?.corr ?? 0, href: "/crm/attendance?tab=corrections" },
    { key: "resets", label: "Password reset requests", count: counts?.resets ?? 0, href: "/crm/settings/users?tab=requests" },
    { key: "onboarding", label: "New joiners with onboarding in progress", count: counts?.onboarding ?? 0, href: "/crm/recruitment?tab=onboarding" },
    { key: "probation", label: "Employees past 90 days still on probation", count: counts?.probation ?? 0, href: "/crm/employees?status=probation" },
  ];
}

/** Pending approvals for a manager's team (their reporting tree). */
export async function teamPendingApprovals(teamIds: string[]) {
  if (!teamIds.length) return { leave: [], wfh: [], corrections: 0 };
  const [leave, wfh, [corr]] = await Promise.all([
    db
      .select({ id: leaveRequests.id, employeeId: leaveRequests.employeeId, firstName: employees.firstName, lastName: employees.lastName, photoFileId: employees.photoFileId, type: leaveTypes.name, startDate: leaveRequests.startDate, endDate: leaveRequests.endDate, days: leaveRequests.days })
      .from(leaveRequests)
      .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
      .innerJoin(leaveTypes, eq(leaveTypes.id, leaveRequests.leaveTypeId))
      .where(and(eq(leaveRequests.status, "pending"), inArray(leaveRequests.employeeId, teamIds)))
      .orderBy(asc(leaveRequests.startDate))
      .limit(6),
    db
      .select({ id: wfhRequests.id, firstName: employees.firstName, lastName: employees.lastName, photoFileId: employees.photoFileId, startDate: wfhRequests.startDate, endDate: wfhRequests.endDate })
      .from(wfhRequests)
      .innerJoin(employees, eq(employees.id, wfhRequests.employeeId))
      .where(and(eq(wfhRequests.status, "pending"), inArray(wfhRequests.employeeId, teamIds)))
      .orderBy(asc(wfhRequests.startDate))
      .limit(6),
    db.select({ n: count() }).from(attendanceCorrections).where(and(eq(attendanceCorrections.status, "pending"), inArray(attendanceCorrections.employeeId, teamIds))),
  ]);
  return { leave, wfh, corrections: corr?.n ?? 0 };
}

export async function teamOverview(viewer: Viewer, precomputedTeamIds?: string[]) {
  if (!viewer.employee) return null;
  const [teamIds, company, exempt] = await Promise.all([
    precomputedTeamIds ? Promise.resolve(precomputedTeamIds) : getTeamEmployeeIds(viewer.employee.id),
    getCompany(),
    attendanceExemptIds(),
  ]);
  const today = todayIn(company.timezone);
  const exemptList = [...exempt];

  const [members, todayRecords, leaveRows, wfhRows, approvals, taskCounts, reviewCounts] = await Promise.all([
    teamIds.length
      ? db
          .select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, photoFileId: employees.photoFileId, designation: designations.title, managerId: employees.managerId })
          .from(employees)
          .leftJoin(designations, eq(designations.id, employees.designationId))
          .where(and(inArray(employees.id, teamIds), ACTIVE))
          .orderBy(asc(employees.firstName))
      : Promise.resolve([]),
    teamIds.length
      ? db
          .select({
            employeeId: attendanceRecords.employeeId,
            checkInAt: attendanceRecords.checkInAt,
            checkOutAt: attendanceRecords.checkOutAt,
            workMode: attendanceRecords.workMode,
            lateMinutes: attendanceRecords.lateMinutes,
          })
          .from(attendanceRecords)
          .where(and(eq(attendanceRecords.workDate, today), inArray(attendanceRecords.employeeId, teamIds), exemptList.length ? notInArray(attendanceRecords.employeeId, exemptList) : undefined))
      : Promise.resolve([]),
    teamIds.length
      ? db
          .selectDistinct({ employeeId: leaveRequests.employeeId })
          .from(leaveRequests)
          .where(and(eq(leaveRequests.status, "approved"), lte(leaveRequests.startDate, today), gte(leaveRequests.endDate, today), inArray(leaveRequests.employeeId, teamIds)))
      : Promise.resolve([]),
    teamIds.length
      ? db
          .selectDistinct({ employeeId: wfhRequests.employeeId })
          .from(wfhRequests)
          .where(and(eq(wfhRequests.status, "approved"), lte(wfhRequests.startDate, today), gte(wfhRequests.endDate, today), inArray(wfhRequests.employeeId, teamIds)))
      : Promise.resolve([]),
    teamPendingApprovals(teamIds),
    teamIds.length
      ? db.select({ status: tasks.status, n: count() }).from(tasks).where(inArray(tasks.assigneeId, teamIds)).groupBy(tasks.status)
      : Promise.resolve([] as { status: string; n: number }[]),
    teamIds.length
      ? db.select({ status: performanceReviews.status, n: count() }).from(performanceReviews).where(inArray(performanceReviews.employeeId, teamIds)).groupBy(performanceReviews.status)
      : Promise.resolve([] as { status: string; n: number }[]),
  ]);

  const leaveTodayIds = new Set(leaveRows.map((l) => l.employeeId));
  const wfhTodayIds = new Set(wfhRows.map((w) => w.employeeId));
  const byId = new Map(todayRecords.map((r) => [r.employeeId, r]));
  const roster = members.map((m) => {
    const rec = byId.get(m.id);
    const state = exempt.has(m.id)
      ? "not_required"
      : leaveTodayIds.has(m.id)
      ? "on_leave"
      : rec?.checkOutAt
        ? "checked_out"
        : rec?.checkInAt
          ? rec.workMode === "remote" || wfhTodayIds.has(m.id)
            ? "remote"
            : "in_office"
          : wfhTodayIds.has(m.id)
            ? "wfh_not_in"
            : "not_in";
    return { ...m, name: `${m.firstName} ${m.lastName}`.trim(), direct: m.managerId === viewer.employee!.id, state, late: (rec?.lateMinutes ?? 0) > 0 };
  });
  const t = (s: string) => taskCounts.find((x) => x.status === s)?.n ?? 0;
  const r = (s: string) => reviewCounts.find((x) => x.status === s)?.n ?? 0;
  return {
    teamIds,
    roster,
    stats: { onLeaveToday: leaveTodayIds.size },
    approvals,
    tasks: [
      { label: "To do", value: t("todo") },
      { label: "In progress", value: t("in_progress") },
      { label: "In review", value: t("review") },
      { label: "Completed", value: t("completed") },
    ],
    reviews: { selfAssessment: r("self_assessment"), managerReview: r("manager_review"), completed: r("completed") },
  };
}

/* ------------------------------------------------------------------ admin */

export async function adminOverview() {
  const [[userAndJobCounts], usersByRole, latestRunWithAgg, pipeline, recentActivity] = await Promise.all([
    db
      .select({
        active: sql<number>`count(*) filter (where ${users.status} = 'active')::int`,
        invited: sql<number>`count(*) filter (where ${users.status} = 'invited')::int`,
        disabled: sql<number>`count(*) filter (where ${users.status} = 'disabled')::int`,
        openJobs: sql<number>`(select count(*)::int from ${jobOpenings} where ${eq(jobOpenings.status, "open")})`,
      })
      .from(users),
    db.select({ role: roles.name, n: count(users.id) }).from(roles).leftJoin(users, and(eq(users.roleId, roles.id), ne(users.status, "disabled"))).groupBy(roles.name),
    db
      .select({
        year: payrollRuns.year,
        month: payrollRuns.month,
        status: payrollRuns.status,
        employees: count(payslips.id),
        net: sql<string>`coalesce(sum(${payslips.netPay}), 0)`,
      })
      .from(payrollRuns)
      .leftJoin(payslips, eq(payslips.runId, payrollRuns.id))
      .groupBy(payrollRuns.id, payrollRuns.year, payrollRuns.month, payrollRuns.status)
      .orderBy(desc(payrollRuns.year), desc(payrollRuns.month))
      .limit(1),
    db.select({ stage: candidates.stage, n: count() }).from(candidates).innerJoin(jobOpenings, eq(jobOpenings.id, candidates.jobId)).where(ne(jobOpenings.status, "closed")).groupBy(candidates.stage),
    db
      .select({ id: auditLogs.id, summary: auditLogs.summary, action: auditLogs.action, createdAt: auditLogs.createdAt, actorEmail: users.email })
      .from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.actorUserId))
      .where(ne(auditLogs.action, "auth.login_failed"))
      .orderBy(desc(auditLogs.createdAt))
      .limit(8),
  ]);

  const run = latestRunWithAgg[0];
  const payroll = run
    ? {
        label: new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(run.year, run.month - 1, 1))),
        status: run.status,
        employees: run.employees,
        net: Number(run.net),
      }
    : null;
  const stage = (s: string) => pipeline.find((p) => p.stage === s)?.n ?? 0;
  return {
    users: {
      active: userAndJobCounts?.active ?? 0,
      invited: userAndJobCounts?.invited ?? 0,
      disabled: userAndJobCounts?.disabled ?? 0,
      byRole: usersByRole,
    },
    payroll,
    recruitment: {
      openJobs: userAndJobCounts?.openJobs ?? 0,
      pipeline: [
        { label: "Applied / screening", value: stage("applied") + stage("screening") },
        { label: "Interview", value: stage("interview") },
        { label: "Offer", value: stage("offer") },
        { label: "Hired", value: stage("hired") },
      ],
    },
    recentActivity,
  };
}

