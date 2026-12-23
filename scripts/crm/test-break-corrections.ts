/**
 * End-to-end checks for Break Correction (request → review → recalculation).
 *
 *   npm run crm:test-break-corrections
 *
 * SAFETY — this script cannot email anyone and cannot touch a hosted database:
 * - It refuses to start if DATABASE_URL (or VERCEL) is set; it only ever uses
 *   the embedded development database in ./.data/pglite. Run it in a throwaway
 *   copy of the project after `npm run db:migrate && npm run db:seed`.
 * - global fetch is replaced before anything is imported: every outbound
 *   request throws. No email key is configured.
 * - Every address is on a domain that does not exist (qa.midis-crm.internal).
 */
import Module from "node:module";

if (process.env.DATABASE_URL || process.env.VERCEL) {
  console.error("Refusing to run: DATABASE_URL/VERCEL is set. This test only runs against the local embedded database.");
  process.exit(2);
}
delete process.env.RESEND_API_KEY;

const resolver = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = resolver._resolveFilename;
resolver._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
  return resolveFilename.call(this, request === "next/navigation" ? "next/dist/client/components/navigation.react-server" : request, ...rest);
};

const outbound: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  outbound.push(String(input));
  throw new Error(`Blocked outbound request in test: ${String(input)}`);
}) as typeof fetch;

async function main() {
  const { and, asc, eq, inArray, sql } = await import("drizzle-orm");
  const { closeDb, db } = await import("@/crm/db");
  const S = await import("@/crm/db/schema");
  const { ALL_PERMISSIONS } = await import("@/crm/auth/permissions");
  const { ForbiddenError } = await import("@/crm/auth/dal");
  const { AppError } = await import("@/crm/lib/actions");
  const { createEmployeeWithAccount } = await import("@/crm/services/accounts");
  const ATT = await import("@/crm/services/attendance");
  const BC = await import("@/crm/services/break-corrections");
  const { requestCorrection, reviewCorrection } = await import("@/crm/services/attendance-corrections");
  const { hrActionItems, teamPendingApprovals } = await import("@/crm/services/dashboard");
  const { buildReport } = await import("@/crm/services/reports");
  const { addDays, formatTime, todayIn, zonedDate, zonedToInstant } = await import("@/crm/lib/time");
  const { readFileSync } = await import("node:fs");
  type Viewer = import("@/crm/auth/dal").Viewer;

  let passed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: unknown, extra?: unknown) => {
    if (cond) passed++;
    else failures.push(`${name}${extra !== undefined ? ` — got ${JSON.stringify(extra)}` : ""}`);
    console.log(`${cond ? "  ok  " : " FAIL "} ${name}`);
  };
  const section = (t: string) => console.log(`\n${t}`);
  /** Resolves to the error if the promise rejects with that class, else null. */
  const rejection = async (p: Promise<unknown>, cls: new (...a: never[]) => Error): Promise<Error | null> => {
    try {
      await p;
      return null;
    } catch (e) {
      return e instanceof cls ? e : null;
    }
  };

  const run = Date.now().toString(36);
  const company = (await db.query.companySettings.findFirst())!;
  const tz = company.timezone;
  const today = todayIn(tz);
  console.log(`Company timezone: ${tz}; today ${today}`);

  const mk = async (first: string, roleKey: string, managerId: string | null = null) => {
    const c = await createEmployeeWithAccount({ email: `${first.toLowerCase()}.${run}@qa.midis-crm.internal`, firstName: first, lastName: "Tester", roleKey, managerId, joiningDate: addDays(today, -90) }, null);
    await db.update(S.users).set({ status: "active" }).where(eq(S.users.id, c.userId));
    return c;
  };
  const viewerFor = async (userId: string): Promise<Viewer> => {
    const u = (await db.query.users.findFirst({ where: eq(S.users.id, userId) }))!;
    const role = (await db.query.roles.findFirst({ where: eq(S.roles.id, u.roleId) }))!;
    const perms = await db.select({ key: S.rolePermissions.permissionKey }).from(S.rolePermissions).where(eq(S.rolePermissions.roleId, u.roleId));
    const e = (await db.query.employees.findFirst({ where: eq(S.employees.userId, userId) }))!;
    return {
      userId,
      sessionId: "test",
      email: u.email,
      role: { id: role.id, key: role.key, name: role.name },
      permissions: new Set(role.key === "super_admin" ? ALL_PERMISSIONS : (perms.map((p) => p.key) as typeof ALL_PERMISSIONS)),
      theme: "system",
      employee: { id: e.id, firstName: e.firstName, lastName: e.lastName, fullName: `${e.firstName} ${e.lastName}`, employeeCode: e.employeeCode, photoFileId: null, departmentId: e.departmentId, managerId: e.managerId },
    };
  };

  const hr = await mk("Hira", "hr");
  const hr2 = await mk("Hema", "hr");
  const mgr = await mk("Mona", "manager");
  const mgr2 = await mk("Mitul", "manager");
  const emp = await mk("Esha", "employee", mgr.employeeId); // reports to Mona
  const emp2 = await mk("Ravi", "employee", mgr2.employeeId); // reports to Mitul
  const night = await mk("Nisha", "employee", mgr.employeeId);
  const [vHr, vHr2, vMgr, vMgr2, vEmp, vEmp2, vNight] = (await Promise.all([hr, hr2, mgr, mgr2, emp, emp2, night].map((x) => viewerFor(x.userId)))) as [Viewer, Viewer, Viewer, Viewer, Viewer, Viewer, Viewer];

  const general = (await db.query.workSchedules.findFirst({ where: eq(S.workSchedules.isDefault, true) }))!;
  check("fixture: the default shift is 9 hours with an 8-hour full day (so more than 1h of breaks means a half day)", general.startTime === "09:00" && general.endTime === "18:00" && general.fullDayMinutes === 480 && general.halfDayMinutes === 240, general);
  const [nightShift] = await db
    .insert(S.workSchedules)
    .values({ name: `QA night ${run}`, isDefault: false, startTime: "21:00", endTime: "06:00", workingDays: [1, 2, 3, 4, 5], lateGraceMinutes: 15, earlyLeaveGraceMinutes: 15, fullDayMinutes: 480, halfDayMinutes: 240, breakAllowanceMinutes: 60 })
    .returning();
  await db.update(S.employees).set({ workScheduleId: nightShift!.id }).where(eq(S.employees.id, night.employeeId));

  /** "HH:MM" on the work date, or "+HH:MM" on the day after. */
  const at = (date: string, t: string) => (t.startsWith("+") ? zonedToInstant(addDays(date, 1), t.slice(1), tz) : zonedToInstant(date, t, tz));
  /** A day's record with its breaks, with the derived fields computed exactly as the app does. */
  const mkDay = async (employeeId: string, date: string, inT: string, outT: string | null, breaks: [string, string | null][]) => {
    const [rec] = await db.insert(S.attendanceRecords).values({ employeeId, workDate: date, checkInAt: at(date, inT), checkOutAt: outT ? at(date, outT) : null }).returning();
    const rows = breaks.length ? await db.insert(S.attendanceBreaks).values(breaks.map(([s, e]) => ({ attendanceId: rec!.id, startAt: at(date, s), endAt: e ? at(date, e) : null }))).returning() : [];
    await db.transaction((tx) => ATT.recomputeRecord(tx, rec!.id));
    return { id: rec!.id, date, breaks: rows.sort((a, b) => a.startAt.getTime() - b.startAt.getTime()) };
  };
  const rec = async (id: string) => (await db.query.attendanceRecords.findFirst({ where: eq(S.attendanceRecords.id, id) }))!;
  const brk = async (id: string) => (await db.query.attendanceBreaks.findFirst({ where: eq(S.attendanceBreaks.id, id) }))!;
  const corr = async (id: string) => (await db.query.attendanceBreakCorrections.findFirst({ where: eq(S.attendanceBreakCorrections.id, id) }))!;
  const dayState = async (recordId: string) => JSON.stringify([await rec(recordId), await db.select().from(S.attendanceBreaks).where(eq(S.attendanceBreaks.attendanceId, recordId)).orderBy(asc(S.attendanceBreaks.startAt))]);
  const audits = (action: string, correctionId: string) => db.select().from(S.auditLogs).where(and(eq(S.auditLogs.action, action), sql`${S.auditLogs.metadata}->>'correctionId' = ${correctionId}`));
  const notes = (userId: string, title: string) => db.select().from(S.notifications).where(and(eq(S.notifications.userId, userId), sql`${S.notifications.title} like ${title}`));

  // Untouched-by-this-feature baselines.
  const holidaysBefore = JSON.stringify(await db.select().from(S.holidays).orderBy(S.holidays.id));
  const permsBefore = JSON.stringify(await db.select().from(S.rolePermissions).orderBy(S.rolePermissions.roleId, S.rolePermissions.permissionKey));
  const payslipsBefore = JSON.stringify(await db.select().from(S.payslips).orderBy(S.payslips.id));
  const bystander = await mkDay(emp2.employeeId, addDays(today, -3), "09:00", "18:00", [["13:00", "13:30"]]);
  const bystanderBefore = await dayState(bystander.id);

  /* ================================================================== */
  section("1. A forgotten break makes the day a half day (real check-in / break / check-out code)");
  await ATT.checkIn(vEmp, "office");
  await ATT.startBreak(vEmp);
  const live = await ATT.getRecord(emp.employeeId, today);
  // Move the clock back instead of waiting: checked in 9h30m ago, break started 5h ago and never ended.
  const now0 = Date.now();
  await db.update(S.attendanceRecords).set({ checkInAt: new Date(now0 - 570 * 60000) }).where(eq(S.attendanceRecords.id, live.record!.id));
  await db.update(S.attendanceBreaks).set({ startAt: new Date(now0 - 300 * 60000) }).where(eq(S.attendanceBreaks.id, live.breaks[0]!.id));
  await ATT.checkOut(vEmp);
  let r = await rec(live.record!.id);
  let b = await brk(live.breaks[0]!.id);
  check("check-out closes the open break at the check-out time", b.endAt?.getTime() === r.checkOutAt?.getTime());
  check("the whole forgotten break is deducted: ~5h break, ~4h30m worked", Math.abs(r.breakMinutes - 300) <= 1 && Math.abs(r.workedMinutes - 270) <= 1, [r.breakMinutes, r.workedMinutes]);
  check("the day is stored as a half day", r.status === "half_day", r.status);

  section("2. A valid shorter break, once approved, removes the half day");
  const realEnd = formatTime(new Date(b.startAt.getTime() + 30 * 60000), tz);
  const liveBefore = await dayState(r.id);
  const req1 = await BC.requestBreakCorrection(vEmp, { breakId: b.id, startTime: null, endTime: realEnd, reason: "Forgot to end break." });
  check("requesting changes nothing on the attendance record or the break", (await dayState(r.id)) === liveBefore);
  let c = await corr(req1.id);
  check("request stored as pending with the recorded times, the requester and the reason", c.status === "pending" && c.originalStartAt.getTime() === b.startAt.getTime() && c.originalEndAt?.getTime() === b.endAt?.getTime() && c.requestedStartAt === null && c.requestedById === emp.userId && c.reason === "Forgot to end break." && c.employeeId === emp.employeeId);
  check("the line manager and HR are notified in the portal; the requester isn't", (await notes(mgr.userId, "Esha Tester requested a break correction")).length === 1 && (await notes(hr.userId, "Esha Tester requested a break correction")).length === 1 && (await notes(emp.userId, "%requested a break correction")).length === 0);
  check("audit: the request is recorded with recorded and requested times", (await audits("attendance.break_correction_request", req1.id)).length === 1);
  const mineList = await BC.listBreakCorrections(vEmp, "mine");
  check("the employee sees the request as Pending", mineList.length === 1 && mineList[0]!.status === "pending");
  check("the break is shown as having a pending correction", (await BC.listOwnBreaks(emp.employeeId, addDays(today, -40), today)).find((x) => x.id === b.id)?.pending === true);
  let review = (await BC.listBreakCorrections(vHr, "review")).find((x) => x.id === req1.id)!;
  check("the reviewer sees recorded and proposed durations and the affected status (Half day → Present)", review.recordedMinutes !== null && Math.abs(review.recordedMinutes - 300) <= 1 && Math.abs(review.requestedMinutes - 30) <= 1 && review.dayStatus === "half_day" && review.projected?.status === "present" && review.conflict === null, review.projected);
  const hrItemsPending = (await hrActionItems()).find((i) => i.key === "corrections")!.count;
  check("the dashboard's 'corrections to review' count includes it (HR and the manager's team)", hrItemsPending >= 1 && (await teamPendingApprovals([emp.employeeId])).corrections === 1);

  await BC.reviewBreakCorrection(vHr, req1.id, true, "Confirmed with the team.");
  r = await rec(r.id);
  b = await brk(b.id);
  c = await corr(req1.id);
  check("approval rewrites the break to the requested end; start untouched", b.endAt?.getTime() === c.requestedEndAt.getTime() && b.startAt.getTime() === c.originalStartAt.getTime());
  check("attendance is recalculated: ~30m break, ~9h worked, status Present", Math.abs(r.breakMinutes - 30) <= 1 && Math.abs(r.workedMinutes - 540) <= 1 && r.status === "present", [r.breakMinutes, r.workedMinutes, r.status]);
  check("the record is marked as corrected", !!r.correctedAt);
  check("decision recorded: approved, reviewer, time, comment", c.status === "approved" && c.reviewerId === hr.userId && !!c.reviewedAt && c.reviewComment === "Confirmed with the team.");
  check("before/after values kept on the request", c.previousValues?.status === "half_day" && c.appliedValues?.status === "present" && c.previousValues.endAt !== c.appliedValues.endAt && c.appliedValues.breakMinutes === r.breakMinutes && c.appliedValues.workedMinutes === r.workedMinutes, [c.previousValues, c.appliedValues]);
  const [ap] = await audits("attendance.break_correction_approve", req1.id);
  const apMeta = ap?.metadata as { before: { status: string }; after: { status: string }; reason: string; requestedByUserId: string } | undefined;
  check("audit: who reviewed, who requested, why, and the before/after values", ap?.actorUserId === hr.userId && apMeta?.requestedByUserId === emp.userId && apMeta.reason === "Forgot to end break." && apMeta.before.status === "half_day" && apMeta.after.status === "present");
  check("the employee is notified of the approval, with the reviewer's comment", (await notes(emp.userId, "Your break correction for % was approved"))[0]?.body === "Confirmed with the team.");
  check("the count of corrections to review goes back down", (await hrActionItems()).find((i) => i.key === "corrections")!.count === hrItemsPending - 1);

  /* ================================================================== */
  section("3. A corrected break that is still over an hour keeps the half day");
  const d3 = await mkDay(emp.employeeId, addDays(today, -4), "09:00", "18:00", [["13:00", "18:00"]]);
  check("fixture: 5h break → 4h worked → half day", (await rec(d3.id)).status === "half_day" && (await rec(d3.id)).workedMinutes === 240);
  const req3 = await BC.requestBreakCorrection(vEmp, { breakId: d3.breaks[0]!.id, startTime: null, endTime: "15:00", reason: "Break was long but ended at three." });
  review = (await BC.listBreakCorrections(vMgr, "review")).find((x) => x.id === req3.id)!;
  check("the reviewer is shown that the day stays a half day", review.projected?.status === "half_day" && review.projected.workedMinutes === 420, review.projected);
  await BC.reviewBreakCorrection(vMgr, req3.id, true, null);
  r = await rec(d3.id);
  check("approved: break is 2h, worked 7h, still a half day", r.breakMinutes === 120 && r.workedMinutes === 420 && r.status === "half_day", [r.breakMinutes, r.workedMinutes, r.status]);

  const d3b = await mkDay(emp.employeeId, addDays(today, -5), "09:00", "18:00", [["13:00", "14:00"]]);
  check("boundary: exactly 1h of breaks on a 9h day is a full day", (await rec(d3b.id)).status === "present");
  const req3b = await BC.requestBreakCorrection(vEmp, { breakId: d3b.breaks[0]!.id, startTime: null, endTime: "14:01", reason: "Came back a minute later than recorded." });
  await BC.reviewBreakCorrection(vHr, req3b.id, true, null);
  check("…and 1h01m is a half day: the rule is unchanged and applies to corrected breaks too", (await rec(d3b.id)).status === "half_day" && (await rec(d3b.id)).breakMinutes === 61);

  section("4. Another reason for a half day survives the approval");
  const d4 = await mkDay(emp.employeeId, addDays(today, -6), "11:00", "18:00", [["13:00", "15:30"]]);
  r = await rec(d4.id);
  check("fixture: arrived 2h late, 2h30m break → half day", r.status === "half_day" && r.lateMinutes === 120 && r.workedMinutes === 270, [r.status, r.lateMinutes, r.workedMinutes]);
  const req4 = await BC.requestBreakCorrection(vEmp, { breakId: d4.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "Forgot to end break." });
  await BC.reviewBreakCorrection(vHr, req4.id, true, null);
  r = await rec(d4.id);
  check("approved: break 30m, but the late arrival still leaves 6h30m worked → half day stays", r.breakMinutes === 30 && r.workedMinutes === 390 && r.status === "half_day", [r.breakMinutes, r.workedMinutes, r.status]);
  check("the late arrival itself is untouched", r.lateMinutes === 120 && r.checkInAt?.getTime() === at(d4.date, "11:00").getTime());

  section("4b. Worked example: 9h shift, 8h required, 90-minute break corrected to 45 minutes");
  const ex = await mkDay(emp.employeeId, addDays(today, -12), "09:00", "18:00", [["13:00", "14:30"]]);
  r = await rec(ex.id);
  check("before: 9h on site − 90m break = 7h30m worked, under the 8h required → half day", r.breakMinutes === 90 && r.workedMinutes === 450 && r.status === "half_day" && r.lateMinutes === 0 && r.earlyLeaveMinutes === 0, [r.breakMinutes, r.workedMinutes, r.status]);
  const reqEx = await BC.requestBreakCorrection(vEmp, { breakId: ex.breaks[0]!.id, startTime: null, endTime: "13:45", reason: "Forgot to end break; I was back at quarter to two." });
  review = (await BC.listBreakCorrections(vMgr, "review")).find((x) => x.id === reqEx.id)!;
  check("the reviewer is shown 90m → 45m and Half day → Present (8h15m worked)", review.recordedMinutes === 90 && review.requestedMinutes === 45 && review.dayStatus === "half_day" && review.projected?.status === "present" && review.projected.workedMinutes === 495, [review.recordedMinutes, review.requestedMinutes, review.projected]);
  await BC.reviewBreakCorrection(vMgr, reqEx.id, true, null);
  r = await rec(ex.id);
  check("after approval: 45m break, 8h15m worked, Present", r.breakMinutes === 45 && r.workedMinutes === 495 && r.status === "present", [r.breakMinutes, r.workedMinutes, r.status]);
  check("…check-in, check-out and the shift's thresholds are untouched", r.checkInAt?.getTime() === at(ex.date, "09:00").getTime() && r.checkOutAt?.getTime() === at(ex.date, "18:00").getTime() && JSON.stringify(await db.query.workSchedules.findFirst({ where: eq(S.workSchedules.id, general.id) })) === JSON.stringify(general));

  const exLate = await mkDay(emp.employeeId, addDays(today, -13), "09:40", "18:00", [["13:00", "14:30"]]);
  r = await rec(exLate.id);
  check("same break, but 40 minutes late: 6h50m worked → half day, late 40m", r.workedMinutes === 410 && r.status === "half_day" && r.lateMinutes === 40, [r.workedMinutes, r.status, r.lateMinutes]);
  const reqLate = await BC.requestBreakCorrection(vEmp, { breakId: exLate.breaks[0]!.id, startTime: null, endTime: "13:45", reason: "Forgot to end break." });
  check("the reviewer is shown the day stays a half day (7h35m worked)", (await BC.listBreakCorrections(vHr, "review")).find((x) => x.id === reqLate.id)!.projected?.status === "half_day");
  await BC.reviewBreakCorrection(vHr, reqLate.id, true, null);
  r = await rec(exLate.id);
  check("after approval: 45m break, 7h35m worked — still under 8h, so the half day stays; the late mark stays", r.breakMinutes === 45 && r.workedMinutes === 455 && r.status === "half_day" && r.lateMinutes === 40, [r.breakMinutes, r.workedMinutes, r.status, r.lateMinutes]);

  const exEarly = await mkDay(emp.employeeId, addDays(today, -14), "09:00", "17:00", [["13:00", "14:30"]]);
  r = await rec(exEarly.id);
  check("same break, but left an hour early: 6h30m worked → half day, early leave 60m", r.workedMinutes === 390 && r.status === "half_day" && r.earlyLeaveMinutes === 60, [r.workedMinutes, r.status, r.earlyLeaveMinutes]);
  const reqEarly = await BC.requestBreakCorrection(vEmp, { breakId: exEarly.breaks[0]!.id, startTime: null, endTime: "13:45", reason: "Forgot to end break." });
  await BC.reviewBreakCorrection(vHr, reqEarly.id, true, null);
  r = await rec(exEarly.id);
  check("after approval: 7h15m worked — the half day and the early-leave mark both stay", r.breakMinutes === 45 && r.workedMinutes === 435 && r.status === "half_day" && r.earlyLeaveMinutes === 60, [r.breakMinutes, r.workedMinutes, r.status, r.earlyLeaveMinutes]);

  section("5. Rejection leaves everything as it was");
  const d5 = await mkDay(emp.employeeId, addDays(today, -7), "09:00", "18:00", [["13:00", "18:00"]]);
  const d5Before = await dayState(d5.id);
  const req5 = await BC.requestBreakCorrection(vEmp, { breakId: d5.breaks[0]!.id, startTime: null, endTime: "13:20", reason: "Forgot to end break." });
  await BC.reviewBreakCorrection(vMgr, req5.id, false, "You were out until five.");
  c = await corr(req5.id);
  check("break and attendance record are byte-for-byte unchanged", (await dayState(d5.id)) === d5Before);
  check("request is Rejected with reviewer, time and reason; no before/after values", c.status === "rejected" && c.reviewerId === mgr.userId && !!c.reviewedAt && c.reviewComment === "You were out until five." && c.previousValues === null && c.appliedValues === null);
  check("audit: the rejection is recorded", (await audits("attendance.break_correction_reject", req5.id)).length === 1 && (await audits("attendance.break_correction_approve", req5.id)).length === 0);
  check("the employee is notified of the rejection, with the reason", (await notes(emp.userId, "Your break correction for % was rejected"))[0]?.body === "You were out until five.");
  check("a rejected request can't be approved afterwards", !!(await rejection(BC.reviewBreakCorrection(vHr, req5.id, true, null), AppError)) && (await dayState(d5.id)) === d5Before);
  const req5b = await BC.requestBreakCorrection(vEmp, { breakId: d5.breaks[0]!.id, startTime: null, endTime: "17:00", reason: "Asking again with the right time." });
  check("after a rejection the employee can send a new request", (await corr(req5b.id)).status === "pending");

  /* ================================================================== */
  section("6. Permissions");
  const d6 = await mkDay(emp.employeeId, addDays(today, -8), "09:00", "18:00", [["13:00", "18:00"]]);
  const d6Before = await dayState(d6.id);
  check("another employee can't request a correction for someone else's break", !!(await rejection(BC.requestBreakCorrection(vEmp2, { breakId: d6.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "Not my break." }), ForbiddenError)));
  check("a manager can't request one for a team member's break either", !!(await rejection(BC.requestBreakCorrection(vMgr, { breakId: d6.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "On their behalf." }), ForbiddenError)));
  check("…and no request row was created", (await db.select().from(S.attendanceBreakCorrections).where(eq(S.attendanceBreakCorrections.breakId, d6.breaks[0]!.id))).length === 0);
  const req6 = await BC.requestBreakCorrection(vEmp, { breakId: d6.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "Forgot to end break." });
  for (const [who, v] of [["the requester", vEmp], ["another employee", vEmp2], ["a manager of a different team", vMgr2]] as const) {
    check(`${who} can't approve it`, !!(await rejection(BC.reviewBreakCorrection(v, req6.id, true, null), ForbiddenError)));
    check(`${who} can't reject it`, !!(await rejection(BC.reviewBreakCorrection(v, req6.id, false, null), ForbiddenError)));
  }
  check("after all refused attempts the request is still pending and the day unchanged", (await corr(req6.id)).status === "pending" && (await dayState(d6.id)) === d6Before);
  check("an employee without review rights sees no review queue", (await BC.listBreakCorrections(vEmp2, "review")).length === 0);
  check("a manager's review queue holds only their own team's requests", (await BC.listBreakCorrections(vMgr2, "review")).every((x) => x.employeeId === emp2.employeeId) && (await BC.listBreakCorrections(vMgr, "review")).some((x) => x.id === req6.id));
  check("'mine' lists only the viewer's own requests", (await BC.listBreakCorrections(vEmp2, "mine")).length === 0 && (await BC.listBreakCorrections(vEmp, "mine")).every((x) => x.employeeId === emp.employeeId));
  const dHr = await mkDay(hr.employeeId, addDays(today, -8), "09:00", "18:00", [["13:00", "18:00"]]);
  const reqHr = await BC.requestBreakCorrection(vHr, { breakId: dHr.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "Forgot to end break." });
  check("HR can't approve their own break correction (same policy as attendance corrections)", !!(await rejection(BC.reviewBreakCorrection(vHr, reqHr.id, true, null), ForbiddenError)) && (await rec(dHr.id)).status === "half_day");
  await BC.reviewBreakCorrection(vHr2, reqHr.id, true, null);
  check("…another HR colleague can", (await rec(dHr.id)).status === "present");
  await BC.reviewBreakCorrection(vMgr, req6.id, true, null);
  check("the line manager can approve for their team", (await rec(d6.id)).status === "present" && (await corr(req6.id)).reviewerId === mgr.userId);

  /* ================================================================== */
  section("7. Duplicates, overlaps and invalid times (server-side)");
  const d7 = await mkDay(emp.employeeId, addDays(today, -9), "09:00", "18:00", [["11:00", "11:15"], ["13:00", "18:00"]]);
  const [short7, long7] = d7.breaks as [typeof d7.breaks[number], typeof d7.breaks[number]];
  const d7Before = await dayState(d7.id);
  const bad = (input: { breakId: string; startTime: string | null; endTime: string }) => rejection(BC.requestBreakCorrection(vEmp, { ...input, reason: "Checking validation." }), AppError);
  check("end before the start is refused", (await bad({ breakId: long7.id, startTime: null, endTime: "12:00" }))?.message.includes("end after it starts"));
  check("end equal to the start is refused", (await bad({ breakId: long7.id, startTime: "13:10", endTime: "13:10" }))?.message.includes("end after it starts"));
  check("a new start after the end is refused", !!(await bad({ breakId: long7.id, startTime: "14:00", endTime: "13:30" })));
  check("end after the check-out is refused", (await bad({ breakId: long7.id, startTime: null, endTime: "18:30" }))?.message.includes("check-out"));
  check("start before the check-in is refused", !!(await bad({ breakId: short7.id, startTime: "08:30", endTime: "11:15" })));
  check("extending a break into another one is refused", (await bad({ breakId: short7.id, startTime: null, endTime: "13:30" }))?.message.includes("overlap"));
  check("moving a start back into another break is refused", (await bad({ breakId: long7.id, startTime: "11:10", endTime: "13:30" }))?.message.includes("overlap"));
  check("covering another break entirely is refused", (await bad({ breakId: long7.id, startTime: "10:30", endTime: "13:30" }))?.message.includes("overlap"));
  check("the times already recorded are refused", (await bad({ breakId: short7.id, startTime: "11:00", endTime: "11:15" }))?.message.includes("already recorded"));
  check("an unknown break id is refused", !!(await bad({ breakId: "00000000-0000-4000-8000-000000000000", startTime: null, endTime: "13:30" })));
  check("touching breaks (one ends as the next starts) are allowed by the check itself", BC.breakCorrectionProblem({ checkInAt: at(d7.date, "09:00"), checkOutAt: at(d7.date, "18:00") }, d7.breaks, short7.id, short7.startAt, long7.startAt) === null);
  const old = await mkDay(emp.employeeId, addDays(today, -46), "09:00", "18:00", [["13:00", "18:00"]]);
  check("a break older than the 45-day correction window is refused (existing policy)", (await bad({ breakId: old.breaks[0]!.id, startTime: null, endTime: "13:30" }))?.message.includes("45 days"));
  check("none of the refused requests created a row or changed the day", (await db.select().from(S.attendanceBreakCorrections).where(eq(S.attendanceBreakCorrections.attendanceId, d7.id))).length === 0 && (await dayState(d7.id)) === d7Before);
  check("the database itself refuses an end before the start", !!(await rejection(db.insert(S.attendanceBreakCorrections).values({ employeeId: emp.employeeId, attendanceId: d7.id, breakId: long7.id, workDate: d7.date, originalStartAt: long7.startAt, requestedStartAt: at(d7.date, "14:00"), requestedEndAt: at(d7.date, "13:30"), reason: "direct insert" }).then(() => null), Error)));

  const req7 = await BC.requestBreakCorrection(vEmp, { breakId: long7.id, startTime: "13:05", endTime: "13:35", reason: "Forgot to end break; started a little later too." });
  check("a valid request with a corrected start is accepted", (await corr(req7.id)).requestedStartAt?.getTime() === at(d7.date, "13:05").getTime());
  check("a second request for the same break while one is pending is refused", (await bad({ breakId: long7.id, startTime: null, endTime: "13:40" }))?.message.includes("pending"));
  check("the database itself allows only one pending request per break", !!(await rejection(db.insert(S.attendanceBreakCorrections).values({ employeeId: emp.employeeId, attendanceId: d7.id, breakId: long7.id, workDate: d7.date, originalStartAt: long7.startAt, requestedEndAt: at(d7.date, "13:40"), reason: "direct insert" }).then(() => null), Error)));
  const twice = await Promise.allSettled([1, 2].map(() => BC.requestBreakCorrection(vEmp, { breakId: short7.id, startTime: null, endTime: "11:10", reason: "Two clicks at once." })));
  check("two identical submissions at once: exactly one request is created", twice.filter((x) => x.status === "fulfilled").length === 1 && (await db.select().from(S.attendanceBreakCorrections).where(eq(S.attendanceBreakCorrections.breakId, short7.id))).length === 1);

  const both = await Promise.allSettled([BC.reviewBreakCorrection(vHr, req7.id, true, null), BC.reviewBreakCorrection(vMgr, req7.id, true, null)]);
  check("two approvals at once: exactly one succeeds", both.filter((x) => x.status === "fulfilled").length === 1, both.map((x) => x.status));
  check("…the break was changed once and there is one approval in the audit log", (await brk(long7.id)).startAt.getTime() === at(d7.date, "13:05").getTime() && (await brk(long7.id)).endAt?.getTime() === at(d7.date, "13:35").getTime() && (await audits("attendance.break_correction_approve", req7.id)).length === 1);
  const afterApprove = await dayState(d7.id);
  check("approving again is refused and changes nothing", (await rejection(BC.reviewBreakCorrection(vHr, req7.id, true, null), AppError))?.message.includes("already been handled") && (await dayState(d7.id)) === afterApprove);
  check("rejecting an approved request is refused and changes nothing", !!(await rejection(BC.reviewBreakCorrection(vHr, req7.id, false, null), AppError)) && (await corr(req7.id)).status === "approved" && (await dayState(d7.id)) === afterApprove);
  const approvedSoFar = (await db.select().from(S.attendanceBreakCorrections).where(and(eq(S.attendanceBreakCorrections.employeeId, emp.employeeId), eq(S.attendanceBreakCorrections.status, "approved")))).length;
  check("one approval notification per approved request, not two", (await notes(emp.userId, "Your break correction for % was approved")).length === approvedSoFar, approvedSoFar);

  /* ================================================================== */
  section("8. Missing end times, overnight shifts and timezone");
  const open = await mkDay(emp.employeeId, addDays(today, -1), "09:00", null, [["13:00", null]]);
  check("fixture: a break never ended on a day with no check-out", (await brk(open.breaks[0]!.id)).endAt === null && (await rec(open.id)).status === "incomplete");
  const reqOpen = await BC.requestBreakCorrection(vEmp, { breakId: open.breaks[0]!.id, startTime: null, endTime: "13:40", reason: "Forgot to end break and to check out." });
  check("request for a break with no recorded end keeps 'not ended' as the original", (await corr(reqOpen.id)).originalEndAt === null);
  await BC.reviewBreakCorrection(vHr, reqOpen.id, true, null);
  check("approved: the break is closed at the requested time; the day still needs its check-out", (await brk(open.breaks[0]!.id)).endAt?.getTime() === at(open.date, "13:40").getTime() && (await rec(open.id)).status === "incomplete" && (await rec(open.id)).breakMinutes === 40);
  await requestCorrection(vEmp, { date: open.date, checkIn: null, checkOut: "18:00", reason: "Forgot to check out as well." });
  const [attCorr] = await db.select().from(S.attendanceCorrections).where(and(eq(S.attendanceCorrections.employeeId, emp.employeeId), eq(S.attendanceCorrections.workDate, open.date)));
  await reviewCorrection(vHr, attCorr!.id, true, null);
  check("the existing attendance correction still works alongside it and uses the corrected break (8h20m worked → Present)", (await rec(open.id)).status === "present" && (await rec(open.id)).workedMinutes === 500, (await rec(open.id)).workedMinutes);

  const emp2Open = await ATT.getRecord(emp2.employeeId, today);
  check("fixture: Ravi has no record today", emp2Open.record === null);
  await ATT.checkIn(vEmp2, "office");
  await ATT.startBreak(vEmp2);
  const liveOpen = await ATT.getRecord(emp2.employeeId, today);
  await db.update(S.attendanceRecords).set({ checkInAt: new Date(Date.now() - 120 * 60000) }).where(eq(S.attendanceRecords.id, liveOpen.record!.id));
  await db.update(S.attendanceBreaks).set({ startAt: new Date(Date.now() - 60 * 60000) }).where(eq(S.attendanceBreaks.id, liveOpen.breaks[0]!.id));
  const future = formatTime(new Date(Date.now() + 30 * 60000), tz);
  check("an end time that hasn't happened yet is refused", !!(await rejection(BC.requestBreakCorrection(vEmp2, { breakId: liveOpen.breaks[0]!.id, startTime: null, endTime: future, reason: "Ending in the future." }), AppError)));
  const reqLive = await BC.requestBreakCorrection(vEmp2, { breakId: liveOpen.breaks[0]!.id, startTime: null, endTime: formatTime(new Date(Date.now() - 40 * 60000), tz), reason: "Forgot to end break; still at work." });
  await BC.reviewBreakCorrection(vMgr2, reqLive.id, true, null);
  check("a break still running today can be corrected: it is closed, and a new break can start", (await brk(liveOpen.breaks[0]!.id)).endAt !== null && (await ATT.startBreak(vEmp2).then(() => true)));

  // Night shift 21:00–06:00: in 21:00, out 06:00 next day, a short break across midnight and a forgotten one from 01:30.
  const nd = await mkDay(night.employeeId, addDays(today, -10), "21:00", "+06:00", [["23:50", "+00:05"], ["+01:30", "+06:00"]]);
  check("fixture: night shift, 4h45m of breaks → half day", (await rec(nd.id)).status === "half_day" && (await rec(nd.id)).breakMinutes === 285, [(await rec(nd.id)).status, (await rec(nd.id)).breakMinutes]);
  check("the break list knows the session runs past midnight", (await BC.listOwnBreaks(night.employeeId, nd.date, nd.date)).every((x) => x.overnight));
  const reqN = await BC.requestBreakCorrection(vNight, { breakId: nd.breaks[1]!.id, startTime: null, endTime: "02:00", reason: "Forgot to end break." });
  check("'02:00' on a shift that began at 21:00 is read as the next calendar day", (await corr(reqN.id)).requestedEndAt.getTime() === zonedToInstant(addDays(nd.date, 1), "02:00", tz).getTime() && zonedDate((await corr(reqN.id)).requestedEndAt, tz) === addDays(nd.date, 1));
  check("overnight: an end past the check-out (06:30) is refused", !!(await rejection(BC.requestBreakCorrection(vNight, { breakId: nd.breaks[0]!.id, startTime: null, endTime: "06:30", reason: "Too late." }), AppError)));
  check("overnight: a time before the check-in (20:00) is refused", !!(await rejection(BC.requestBreakCorrection(vNight, { breakId: nd.breaks[0]!.id, startTime: "20:00", endTime: "00:05", reason: "Too early." }), AppError)));
  check("overnight: extending the midnight break into the 01:30 break is refused", (await rejection(BC.requestBreakCorrection(vNight, { breakId: nd.breaks[0]!.id, startTime: null, endTime: "01:40", reason: "Overlap." }), AppError))?.message.includes("overlap"));
  const reqN2 = await BC.requestBreakCorrection(vNight, { breakId: nd.breaks[0]!.id, startTime: "23:45", endTime: "00:10", reason: "Break ran from quarter to twelve until ten past." });
  check("overnight: a break that starts before midnight and ends after it is accepted", (await corr(reqN2.id)).requestedStartAt?.getTime() === at(nd.date, "23:45").getTime() && (await corr(reqN2.id)).requestedEndAt.getTime() === at(nd.date, "+00:10").getTime());
  await BC.reviewBreakCorrection(vMgr, reqN.id, true, null);
  await BC.reviewBreakCorrection(vMgr, reqN2.id, true, null);
  r = await rec(nd.id);
  check("overnight approvals: 55m of breaks, 8h05m worked, Present; work date unchanged", r.breakMinutes === 55 && r.workedMinutes === 485 && r.status === "present" && r.workDate === nd.date, [r.breakMinutes, r.workedMinutes, r.status]);
  if (tz === "Asia/Kolkata") {
    const d = await corr(req3.id);
    check("timezone: 15:00 entered by the employee is stored as 09:30 UTC (15:00 IST)", d.requestedEndAt.toISOString().endsWith("T09:30:00.000Z") && d.requestedEndAt.toISOString().slice(0, 10) === d3.date);
  }

  /* ================================================================== */
  section("9. A failed approval rolls everything back");
  const d9 = await mkDay(emp.employeeId, addDays(today, -11), "09:00", "18:00", [["13:00", "18:00"]]);
  const req9 = await BC.requestBreakCorrection(vEmp, { breakId: d9.breaks[0]!.id, startTime: null, endTime: "13:30", reason: "Forgot to end break." });
  const d9Before = await dayState(d9.id);
  const corr9Before = JSON.stringify(await corr(req9.id));
  const auditCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(S.auditLogs))[0]!.n;
  const audit9 = await auditCount();
  const notes9 = (await notes(emp.userId, "Your break correction%")).length;
  // Make the attendance update fail in the middle of the approval: the break has already been rewritten by then.
  await db.execute(sql`alter table attendance_records add constraint qa_force_failure check (corrected_at is null) not valid`);
  let threw: unknown = null;
  try {
    await BC.reviewBreakCorrection(vHr, req9.id, true, "should not stick");
  } catch (e) {
    threw = e;
  }
  await db.execute(sql`alter table attendance_records drop constraint qa_force_failure`);
  check("the approval failed with a database error part-way through", threw instanceof Error && !(threw instanceof AppError), String(threw));
  check("the break is unchanged", (await dayState(d9.id)) === d9Before);
  check("the request is still pending: no reviewer, no comment, no decision time", JSON.stringify(await corr(req9.id)) === corr9Before);
  check("no audit entry and no notification were written", (await auditCount()) === audit9 && (await notes(emp.userId, "Your break correction%")).length === notes9);

  // The day changed after the request was made, so the request can no longer be applied.
  await db.insert(S.attendanceBreaks).values({ attendanceId: d9.id, startAt: at(d9.date, "13:10"), endAt: at(d9.date, "13:20") });
  const d9Stale = await dayState(d9.id);
  review = (await BC.listBreakCorrections(vHr, "review")).find((x) => x.id === req9.id)!;
  check("the reviewer is told a stale request can't be applied", !!review.conflict?.includes("overlap") && review.projected === null, review.conflict);
  const staleErr = await rejection(BC.reviewBreakCorrection(vHr, req9.id, true, null), AppError);
  check("approving it is refused with an explanation", !!staleErr?.message.includes("reject it and ask for a new one"), staleErr?.message);
  check("…and the claim on the request is rolled back with it: still pending, day unchanged", (await corr(req9.id)).status === "pending" && (await corr(req9.id)).reviewerId === null && (await dayState(d9.id)) === d9Stale);
  await BC.reviewBreakCorrection(vHr, req9.id, false, "The day changed; please send a new request.");
  check("it can still be rejected", (await corr(req9.id)).status === "rejected" && (await dayState(d9.id)) === d9Stale);

  /* ================================================================== */
  section("10. Totals, reports and payroll stay consistent");
  const testEmployees = [emp.employeeId, emp2.employeeId, night.employeeId, hr.employeeId];
  // The day from section 9 is left out: the test itself put an overlapping break on it to make the request stale.
  const allRecs = (await db.select().from(S.attendanceRecords).where(inArray(S.attendanceRecords.employeeId, testEmployees))).filter((x) => x.id !== d9.id);
  const allBreaks = await db.select().from(S.attendanceBreaks).where(inArray(S.attendanceBreaks.attendanceId, allRecs.map((x) => x.id)));
  const scheduleOf = (employeeId: string) => (employeeId === night.employeeId ? nightShift! : general);
  const drift = allRecs
    .filter((x) => x.checkOutAt)
    .filter((x) => {
      const mine = allBreaks.filter((y) => y.attendanceId === x.id);
      const m = ATT.computeMetrics(x, mine, scheduleOf(x.employeeId), tz);
      const sum = Math.round(mine.reduce((s, y) => s + (y.endAt!.getTime() - y.startAt.getTime()) / 60000, 0));
      return m.status !== x.status || m.workedMinutes !== x.workedMinutes || m.breakMinutes !== x.breakMinutes || sum !== x.breakMinutes || m.lateMinutes !== x.lateMinutes;
    });
  check(`every stored status, worked time and break total equals a fresh calculation from the breaks (${allRecs.length} records)`, drift.length === 0, drift.map((x) => x.workDate));
  check("no checked-out day has a break outside its session or overlapping another", allRecs.filter((x) => x.checkOutAt).every((x) => {
    const mine = allBreaks.filter((y) => y.attendanceId === x.id).sort((p, q) => p.startAt.getTime() - q.startAt.getTime());
    return mine.every((y, i) => y.endAt && y.startAt >= x.checkInAt! && y.endAt <= x.checkOutAt! && (i === 0 || mine[i - 1]!.endAt! <= y.startAt));
  }));
  const from = addDays(today, -40);
  const mineRecs = (await db.select().from(S.attendanceRecords).where(eq(S.attendanceRecords.employeeId, emp.employeeId))).filter((x) => x.workDate >= from);
  const summary = await ATT.monthSummary(emp.employeeId, from, today);
  check("monthly summary (the Attendance page's cards) matches the records", summary.present === mineRecs.filter((x) => x.status === "present").length && summary.halfDays === mineRecs.filter((x) => x.status === "half_day").length && summary.workedMinutes === mineRecs.reduce((s, x) => s + x.workedMinutes, 0), summary);
  const report = await buildReport(vHr, "attendance", { from, to: today, employeeId: emp.employeeId });
  const row = report.rows.find((x) => x[0] === vEmp.employee!.employeeCode);
  check("the attendance report shows the same present and half-day counts", !!row && row[4] === summary.present && row[5] === summary.halfDays, row);
  check("payroll: payslips are untouched, and payroll doesn't read attendance at all (it uses salary structures, adjustments and unpaid leave)", JSON.stringify(await db.select().from(S.payslips).orderBy(S.payslips.id)) === payslipsBefore && !/attendance/i.test(readFileSync("src/crm/services/payroll.ts", "utf8")));
  check("the bystander's day (never requested) is untouched", (await dayState(bystander.id)) === bystanderBefore);
  check("holidays and role permissions are untouched", JSON.stringify(await db.select().from(S.holidays).orderBy(S.holidays.id)) === holidaysBefore && JSON.stringify(await db.select().from(S.rolePermissions).orderBy(S.rolePermissions.roleId, S.rolePermissions.permissionKey)) === permsBefore);
  const everyCorr = await db.select().from(S.attendanceBreakCorrections);
  check("every approved request has before/after values and a reviewer; every pending one has neither", everyCorr.every((x) => (x.status === "approved" ? !!x.previousValues && !!x.appliedValues && !!x.reviewerId && !!x.reviewedAt : x.status === "pending" ? !x.reviewerId && !x.reviewedAt && !x.previousValues : !x.previousValues && !!x.reviewerId)));
  check("no outbound network request was attempted", outbound.length === 0, outbound);

  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAILED: ${f}`);
  await closeDb();
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
