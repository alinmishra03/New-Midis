import "server-only";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db } from "@/crm/db";
import { attendanceBreakCorrections, attendanceBreaks, attendanceRecords, employees, users, workSchedules, type BreakCorrectionSnapshot } from "@/crm/db/schema";
import { can, getTeamEmployeeIds, ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import { addDays, formatDate, formatMinutes, formatTime, todayIn, zonedDate, zonedToInstant, type ISODate } from "@/crm/lib/time";
import { computeMetrics, recomputeRecord } from "./attendance";
import { assertCanReview, MAX_DAYS_BACK } from "./attendance-corrections";
import { getCompany, getDefaultSchedule } from "./company";
import { employeeDisplayName, notifyAdmins } from "./admin-notifications";
import { managerUserId, notify, userIdForEmployee, userIdsWithPermission } from "./notifications";

/**
 * Break corrections
 *
 * A break that was never ended keeps running until check-out, and every break
 * minute is deducted from worked time, so the day can drop below the
 * schedule's full-day threshold and be stored as a half day. The employee
 * can't edit the break; they ask for it to be corrected, and a reviewer (the
 * same people who decide attendance corrections) approves or rejects.
 *
 * Approval rewrites that one break and recomputes the day with the ordinary
 * rules (computeMetrics) in one transaction. Nothing about the rules changes:
 * a corrected break that is still long, a late arrival or an early check-out
 * still produce whatever status those rules give.
 */

type BreakTimes = { id: string; startAt: Date; endAt: Date | null };
type Session = { checkInAt: Date | null; checkOutAt: Date | null };

/**
 * The instant a wall-clock time refers to within a day's attendance session:
 * its first occurrence at or after the check-in, in the company timezone. So
 * "00:15" on a shift that started at 22:00 is the next calendar day.
 */
export function resolveSessionTime(time: string, checkInAt: Date, timeZone: string): Date {
  const checkInMinute = Math.floor(checkInAt.getTime() / 60000) * 60000;
  const day = zonedDate(checkInAt, timeZone);
  let instant = zonedToInstant(day, time, timeZone);
  if (instant.getTime() < checkInMinute) instant = zonedToInstant(addDays(day, 1), time, timeZone);
  // The same minute as the check-in means "at check-in".
  return instant.getTime() < checkInAt.getTime() ? checkInAt : instant;
}

/**
 * Why a break can't have these times on the day's record as it is now, or null
 * if it can. Shared by the submit check, the approval and the reviewer's screen.
 */
export function breakCorrectionProblem(record: Session, breaks: BreakTimes[], breakId: string, start: Date, end: Date, now = new Date()): string | null {
  if (!record.checkInAt) return "There's no check-in recorded for that day.";
  if (end.getTime() <= start.getTime()) return "The break must end after it starts.";
  if (start.getTime() < record.checkInAt.getTime()) return "The break can't start before the day's check-in.";
  const sessionEnd = record.checkOutAt ?? now;
  if (end.getTime() > sessionEnd.getTime()) return record.checkOutAt ? "The break can't end after the day's check-out." : "The break can't end in the future.";
  for (const other of breaks) {
    if (other.id === breakId) continue;
    const otherEnd = other.endAt ?? sessionEnd;
    if (start.getTime() < otherEnd.getTime() && other.startAt.getTime() < end.getTime()) return "Those times overlap another break on the same day.";
  }
  return null;
}

const minutesBetween = (a: Date, b: Date) => Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));

async function loadBreak(breakId: string) {
  const [row] = await db
    .select({ brk: attendanceBreaks, record: attendanceRecords })
    .from(attendanceBreaks)
    .innerJoin(attendanceRecords, eq(attendanceRecords.id, attendanceBreaks.attendanceId))
    .where(eq(attendanceBreaks.id, breakId));
  return row ?? null;
}

/** An employee asks for one of their own breaks to be corrected. */
export async function requestBreakCorrection(viewer: Viewer, input: { breakId: string; startTime: string | null; endTime: string; reason: string }) {
  const emp = viewer.employee;
  if (!emp) throw new AppError("Your account isn't linked to an employee record.");
  const row = await loadBreak(input.breakId);
  if (!row) throw new AppError("That break wasn't found.");
  const { brk, record } = row;
  if (record.employeeId !== emp.id) throw new ForbiddenError("You can only request corrections for your own breaks.");
  if (!record.checkInAt) throw new AppError("There's no check-in recorded for that day.");

  const company = await getCompany();
  const tz = company.timezone;
  if (record.workDate < addDays(todayIn(tz), -MAX_DAYS_BACK)) throw new AppError(`Corrections can go back at most ${MAX_DAYS_BACK} days. Ask HR for older changes.`);

  // A start left as recorded keeps the recorded instant (to the second).
  const startChanged = !!input.startTime && input.startTime !== formatTime(brk.startAt, tz);
  const requestedStart = startChanged ? resolveSessionTime(input.startTime!, record.checkInAt, tz) : null;
  const start = requestedStart ?? brk.startAt;
  const end = resolveSessionTime(input.endTime, record.checkInAt, tz);
  if (!requestedStart && brk.endAt && formatTime(brk.endAt, tz) === input.endTime && zonedDate(brk.endAt, tz) === zonedDate(end, tz)) {
    throw new AppError("Those are the times already recorded for this break.");
  }

  const breaks = await db.select().from(attendanceBreaks).where(eq(attendanceBreaks.attendanceId, record.id));
  const problem = breakCorrectionProblem(record, breaks, brk.id, start, end);
  if (problem) throw new AppError(problem);

  // The partial unique index allows one pending request per break, so two submissions at once can't both land.
  const [created] = await db
    .insert(attendanceBreakCorrections)
    .values({
      employeeId: emp.id,
      attendanceId: record.id,
      breakId: brk.id,
      workDate: record.workDate,
      originalStartAt: brk.startAt,
      originalEndAt: brk.endAt,
      requestedStartAt: requestedStart,
      requestedEndAt: end,
      reason: input.reason,
      requestedById: viewer.userId,
    })
    .onConflictDoNothing()
    .returning({ id: attendanceBreakCorrections.id });
  if (!created) throw new AppError("You already have a pending correction for that break.");

  const proposed = formatMinutes(minutesBetween(start, end));
  const reviewers = [await managerUserId(emp.id), ...(await userIdsWithPermission("attendance.manage"))].filter((u) => u !== viewer.userId);
  await notify(reviewers, {
    type: "attendance_correction",
    title: `${emp.fullName} requested a break correction`,
    body: `For ${formatDate(record.workDate)}: ${input.reason.slice(0, 120)}`,
    link: "/crm/attendance?tab=corrections",
  });
  await audit({
    actorUserId: viewer.userId,
    action: "attendance.break_correction_request",
    entityType: "attendance",
    entityId: emp.id,
    summary: `Requested a break correction for ${formatDate(record.workDate)}`,
    metadata: {
      correctionId: created.id,
      breakId: brk.id,
      recorded: { startAt: brk.startAt, endAt: brk.endAt },
      requested: { startAt: requestedStart, endAt: end },
      reason: input.reason,
    },
  });
  notifyAdmins("attendance.correction_requested", {
    entityType: "attendance",
    entityId: emp.id,
    actorUserId: viewer.userId,
    headline: `${emp.fullName} requested a break correction`,
    details: [["Employee", emp.fullName], ["Day", formatDate(record.workDate)], ["Proposed break", proposed]],
    path: "/crm/attendance?tab=corrections",
    occurrence: `break-${created.id}`,
  });
  return { id: created.id };
}

/**
 * Approves or rejects a break correction. Approval changes the break and
 * recomputes the day's attendance in the same transaction as the decision and
 * its audit entry: if any step fails, none of them happens and the request
 * stays pending.
 */
export async function reviewBreakCorrection(viewer: Viewer, id: string, approve: boolean, comment: string | null) {
  const c = await db.query.attendanceBreakCorrections.findFirst({ where: eq(attendanceBreakCorrections.id, id) });
  if (!c) throw new AppError("Request not found.");
  await assertCanReview(viewer, c.employeeId);
  if (c.status !== "pending") throw new AppError("This request has already been handled.");

  await db.transaction(async (tx) => {
    // Claim the request first: a second decision made at the same moment waits here, then finds it handled.
    const [claimed] = await tx
      .update(attendanceBreakCorrections)
      .set({ status: approve ? "approved" : "rejected", reviewerId: viewer.userId, reviewComment: comment, reviewedAt: new Date() })
      .where(and(eq(attendanceBreakCorrections.id, id), eq(attendanceBreakCorrections.status, "pending")))
      .returning({ id: attendanceBreakCorrections.id });
    if (!claimed) throw new AppError("This request has already been handled.");

    let previous: BreakCorrectionSnapshot | null = null;
    let applied: BreakCorrectionSnapshot | null = null;
    if (approve) {
      const stale = "This request can't be applied as it is; reject it and ask for a new one.";
      // Lock the day's record so a check-out or another correction can't change it mid-way.
      const [record] = await tx.select().from(attendanceRecords).where(eq(attendanceRecords.id, c.attendanceId)).for("update");
      const breaks = await tx.select().from(attendanceBreaks).where(eq(attendanceBreaks.attendanceId, c.attendanceId));
      const target = breaks.find((b) => b.id === c.breakId);
      if (!record || !target) throw new AppError(`The break no longer exists. ${stale}`);
      const start = c.requestedStartAt ?? target.startAt;
      const problem = breakCorrectionProblem(record, breaks, target.id, start, c.requestedEndAt);
      if (problem) throw new AppError(`${problem} ${stale}`);

      previous = { startAt: target.startAt.toISOString(), endAt: target.endAt?.toISOString() ?? null, breakMinutes: record.breakMinutes, workedMinutes: record.workedMinutes, status: record.status };
      await tx.update(attendanceBreaks).set({ startAt: start, endAt: c.requestedEndAt }).where(eq(attendanceBreaks.id, target.id));
      await tx.update(attendanceRecords).set({ correctedAt: new Date() }).where(eq(attendanceRecords.id, record.id));
      await recomputeRecord(tx, record.id);
      const after = (await tx.query.attendanceRecords.findFirst({ where: eq(attendanceRecords.id, record.id) }))!;
      applied = { startAt: start.toISOString(), endAt: c.requestedEndAt.toISOString(), breakMinutes: after.breakMinutes, workedMinutes: after.workedMinutes, status: after.status };
      await tx.update(attendanceBreakCorrections).set({ previousValues: previous, appliedValues: applied }).where(eq(attendanceBreakCorrections.id, id));
    }
    await audit(
      {
        actorUserId: viewer.userId,
        action: approve ? "attendance.break_correction_approve" : "attendance.break_correction_reject",
        entityType: "attendance",
        entityId: c.employeeId,
        summary: `${approve ? "Approved" : "Rejected"} a break correction for ${formatDate(c.workDate)}`,
        metadata: {
          correctionId: id,
          breakId: c.breakId,
          requestedByUserId: c.requestedById,
          requestedAt: c.createdAt,
          reason: c.reason,
          requested: { startAt: c.requestedStartAt, endAt: c.requestedEndAt },
          before: previous,
          after: applied,
          comment,
        },
      },
      tx,
    );
  });

  await notify([await userIdForEmployee(c.employeeId)], {
    type: "attendance_correction",
    title: `Your break correction for ${formatDate(c.workDate)} was ${approve ? "approved" : "rejected"}`,
    body: comment,
    link: "/crm/attendance",
  });
  const name = await employeeDisplayName(c.employeeId);
  notifyAdmins("attendance.correction_decided", {
    entityType: "attendance_break_correction",
    entityId: id,
    actorUserId: viewer.userId,
    headline: `Break correction ${approve ? "approved" : "rejected"} for ${name}`,
    details: [["Employee", name], ["Day", formatDate(c.workDate)], [approve ? "Approved by" : "Rejected by", viewer.employee?.fullName ?? viewer.email]],
    path: "/crm/attendance?tab=corrections",
  });
}

/* ------------------------------------------------------------------ reads */

/** An employee's own breaks in a date range, newest day first, with whether each can be corrected. */
export async function listOwnBreaks(employeeId: string, from: ISODate, to: ISODate) {
  const company = await getCompany();
  const earliest = addDays(todayIn(company.timezone), -MAX_DAYS_BACK);
  const rows = await db
    .select({
      id: attendanceBreaks.id,
      startAt: attendanceBreaks.startAt,
      endAt: attendanceBreaks.endAt,
      workDate: attendanceRecords.workDate,
      checkInAt: attendanceRecords.checkInAt,
      checkOutAt: attendanceRecords.checkOutAt,
    })
    .from(attendanceBreaks)
    .innerJoin(attendanceRecords, eq(attendanceRecords.id, attendanceBreaks.attendanceId))
    .where(and(eq(attendanceRecords.employeeId, employeeId), gte(attendanceRecords.workDate, from), lte(attendanceRecords.workDate, to)))
    .orderBy(desc(attendanceRecords.workDate), asc(attendanceBreaks.startAt));
  if (!rows.length) return [];
  const pending = new Set(
    (
      await db
        .select({ breakId: attendanceBreakCorrections.breakId })
        .from(attendanceBreakCorrections)
        .where(and(eq(attendanceBreakCorrections.status, "pending"), inArray(attendanceBreakCorrections.breakId, rows.map((r) => r.id))))
    ).map((r) => r.breakId),
  );
  const now = new Date();
  return rows.map((r) => ({
    ...r,
    /** Minutes so far for a break that is still open. */
    minutes: minutesBetween(r.startAt, r.endAt ?? r.checkOutAt ?? now),
    pending: pending.has(r.id),
    correctable: r.workDate >= earliest,
    /** The session runs past midnight, so an earlier clock time can mean the next day. */
    overnight: zonedDate(r.checkOutAt ?? now, company.timezone) !== r.workDate,
  }));
}

/** Break corrections the viewer can review (pending first), or their own. */
export async function listBreakCorrections(viewer: Viewer, mode: "mine" | "review") {
  const base = db
    .select({
      id: attendanceBreakCorrections.id,
      employeeId: attendanceBreakCorrections.employeeId,
      attendanceId: attendanceBreakCorrections.attendanceId,
      breakId: attendanceBreakCorrections.breakId,
      firstName: employees.firstName,
      lastName: employees.lastName,
      photoFileId: employees.photoFileId,
      workScheduleId: employees.workScheduleId,
      workDate: attendanceBreakCorrections.workDate,
      originalStartAt: attendanceBreakCorrections.originalStartAt,
      originalEndAt: attendanceBreakCorrections.originalEndAt,
      requestedStartAt: attendanceBreakCorrections.requestedStartAt,
      requestedEndAt: attendanceBreakCorrections.requestedEndAt,
      reason: attendanceBreakCorrections.reason,
      status: attendanceBreakCorrections.status,
      reviewComment: attendanceBreakCorrections.reviewComment,
      reviewedAt: attendanceBreakCorrections.reviewedAt,
      reviewerEmail: users.email,
      previousValues: attendanceBreakCorrections.previousValues,
      appliedValues: attendanceBreakCorrections.appliedValues,
      createdAt: attendanceBreakCorrections.createdAt,
      /** The break and the day's record as they are now (what a pending request would change). */
      currentStartAt: attendanceBreaks.startAt,
      currentEndAt: attendanceBreaks.endAt,
      checkInAt: attendanceRecords.checkInAt,
      checkOutAt: attendanceRecords.checkOutAt,
      dayStatus: attendanceRecords.status,
      dayBreakMinutes: attendanceRecords.breakMinutes,
      dayWorkedMinutes: attendanceRecords.workedMinutes,
    })
    .from(attendanceBreakCorrections)
    .innerJoin(employees, eq(employees.id, attendanceBreakCorrections.employeeId))
    .innerJoin(attendanceBreaks, eq(attendanceBreaks.id, attendanceBreakCorrections.breakId))
    .innerJoin(attendanceRecords, eq(attendanceRecords.id, attendanceBreakCorrections.attendanceId))
    .leftJoin(users, eq(users.id, attendanceBreakCorrections.reviewerId));

  let rows: Awaited<typeof base>;
  if (mode === "mine") {
    if (!viewer.employee) return [];
    rows = await base.where(eq(attendanceBreakCorrections.employeeId, viewer.employee.id)).orderBy(desc(attendanceBreakCorrections.createdAt)).limit(50);
  } else if (can(viewer, "attendance.manage")) {
    rows = await base.orderBy(asc(attendanceBreakCorrections.status), desc(attendanceBreakCorrections.createdAt)).limit(100);
  } else {
    if (!can(viewer, "attendance.approve_team") || !viewer.employee) return [];
    const team = await getTeamEmployeeIds(viewer.employee.id);
    if (!team.length) return [];
    rows = await base.where(inArray(attendanceBreakCorrections.employeeId, team)).orderBy(asc(attendanceBreakCorrections.status), desc(attendanceBreakCorrections.createdAt)).limit(100);
  }

  // For pending requests: what the day would become, by the same calculation the approval runs.
  const pendingIds = [...new Set(rows.filter((r) => r.status === "pending").map((r) => r.attendanceId))];
  const [company, dayBreaks, schedules, fallback] = await Promise.all([
    getCompany(),
    pendingIds.length ? db.select().from(attendanceBreaks).where(inArray(attendanceBreaks.attendanceId, pendingIds)) : Promise.resolve([]),
    pendingIds.length ? db.select().from(workSchedules) : Promise.resolve([]),
    getDefaultSchedule(),
  ]);
  const now = new Date();
  return rows.map((r) => {
    const requestedStart = r.requestedStartAt ?? r.originalStartAt;
    const out = {
      ...r,
      recordedMinutes: r.originalEndAt ? minutesBetween(r.originalStartAt, r.originalEndAt) : null,
      requestedMinutes: minutesBetween(requestedStart, r.requestedEndAt),
      conflict: null as string | null,
      projected: null as { status: string; breakMinutes: number; workedMinutes: number } | null,
    };
    if (r.status !== "pending") return out;
    const breaks = dayBreaks.filter((b) => b.attendanceId === r.attendanceId);
    const start = r.requestedStartAt ?? r.currentStartAt;
    out.conflict = breakCorrectionProblem(r, breaks, r.breakId, start, r.requestedEndAt, now);
    if (!out.conflict) {
      const schedule = schedules.find((s) => s.id === r.workScheduleId) ?? fallback;
      const m = computeMetrics(r, breaks.map((b) => (b.id === r.breakId ? { startAt: start, endAt: r.requestedEndAt } : b)), schedule, company.timezone);
      out.projected = { status: m.status, breakMinutes: m.breakMinutes, workedMinutes: m.workedMinutes };
    }
    return out;
  });
}
