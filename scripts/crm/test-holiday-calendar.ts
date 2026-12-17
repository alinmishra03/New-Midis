/**
 * End-to-end checks for the Holiday Calendar: the Punjab 2027 data, who may
 * change holidays, duplicate prevention, the audit trail, and that attendance,
 * leave counts and working-day calculations treat mandatory and optional
 * holidays correctly.
 *
 *   npm run crm:test-holidays
 *
 * SAFETY — this script cannot email anyone and cannot touch a hosted database:
 * - It refuses to start if DATABASE_URL (or VERCEL) is set; it only ever uses
 *   the embedded development database in ./.data/pglite. Run it in a throwaway
 *   copy of the project after `npm run db:migrate && npm run db:seed`.
 * - global fetch is replaced before anything is imported; any outbound request
 *   is recorded and refused.
 */
import Module from "node:module";

if (process.env.DATABASE_URL || process.env.VERCEL) {
  console.error("Refusing to run: DATABASE_URL/VERCEL is set. This test only runs against the local embedded database.");
  process.exit(2);
}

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
  const { and, eq, gte, like, lte, sql } = await import("drizzle-orm");
  const { closeDb, db } = await import("@/crm/db");
  const S = await import("@/crm/db/schema");
  const { ALL_PERMISSIONS, SYSTEM_ROLES } = await import("@/crm/auth/permissions");
  const { ForbiddenError } = await import("@/crm/auth/dal");
  const { AppError } = await import("@/crm/lib/actions");
  const { visibleNav } = await import("@/crm/nav");
  const { createEmployeeWithAccount } = await import("@/crm/services/accounts");
  const H = await import("@/crm/services/holidays");
  const HC = await import("@/crm/lib/holiday-calendar");
  const { getHolidaysBetween, publicHolidaySet, getDefaultSchedule } = await import("@/crm/services/company");
  const { dayContext, monthSummary } = await import("@/crm/services/attendance");
  const { countLeaveDays } = await import("@/crm/services/leave");
  const { addHoliday, monthEvents } = await import("@/crm/services/calendar");
  const { addDays, isoWeekday, todayIn } = await import("@/crm/lib/time");
  type Viewer = import("@/crm/auth/dal").Viewer;
  type HolidayInput = import("@/crm/services/holidays").HolidayInput;

  let passed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: unknown, extra?: unknown) => {
    if (cond) passed++;
    else failures.push(`${name}${extra !== undefined ? ` — got ${JSON.stringify(extra)}` : ""}`);
    console.log(`${cond ? "  ok  " : " FAIL "} ${name}`);
  };
  const section = (t: string) => console.log(`\n${t}`);
  const rejects = async (p: Promise<unknown>, cls: new (...a: never[]) => Error) => {
    try {
      await p;
      return false;
    } catch (e) {
      return e instanceof cls;
    }
  };

  const run = Date.now().toString(36);
  const mk = async (first: string, roleKey: string, joiningDate?: string) => {
    const c = await createEmployeeWithAccount({ email: `${first.toLowerCase()}.${run}@qa.midis-crm.internal`, firstName: first, lastName: "Tester", roleKey, managerId: null, joiningDate }, null);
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

  const company = (await db.query.companySettings.findFirst())!;
  const today = todayIn(company.timezone);
  const sa = await mk("Admin", "super_admin");
  const hr = await mk("Hira", "hr");
  const fin = await mk("Fin", "finance");
  const mgr = await mk("Mona", "manager");
  const emp = await mk("Esha", "employee", addDays(today, -60));
  const [vSa, vHr, vFin, vMgr, vEmp] = (await Promise.all([sa, hr, fin, mgr, emp].map((x) => viewerFor(x.userId)))) as [Viewer, Viewer, Viewer, Viewer, Viewer];

  const year = (y: number) => db.select().from(S.holidays).where(and(gte(S.holidays.date, `${y}-01-01`), lte(S.holidays.date, `${y}-12-31`))).orderBy(S.holidays.date, S.holidays.name);
  const dump = async (q: Promise<unknown[]>) => JSON.stringify(await q);
  const balances = () => dump(db.select().from(S.leaveBalances).orderBy(S.leaveBalances.id));
  const rolePerms = () => dump(db.select().from(S.rolePermissions).orderBy(S.rolePermissions.roleId, S.rolePermissions.permissionKey));
  const people = () => dump(db.select().from(S.employees).orderBy(S.employees.id));
  const attendance = () => dump(db.select().from(S.attendanceRecords).orderBy(S.attendanceRecords.id));
  const balancesBefore = await balances();
  const rolePermsBefore = await rolePerms();
  const peopleBefore = await people();
  const attendanceBefore = await attendance();
  const input = (over: Partial<HolidayInput>): HolidayInput => ({ date: "2029-06-06", name: "Test Holiday", type: "public", category: "company", location: "Punjab", description: null, source: null, dateTentative: false, isActive: true, ...over });

  /* ================================================================== */
  section("1. Punjab 2027 calendar data");
  const cal = HC.PUNJAB_2027;
  const gaz = cal.entries.filter((e) => e.type === "public");
  const rh = cal.entries.filter((e) => e.type === "optional");
  check("32 gazetted holidays, all mandatory", gaz.length === 32, gaz.length);
  check("27 restricted occasions over 29 dates, all optional", rh.length === 29 && new Set(rh.map((e) => e.name)).size === 27, [rh.length, new Set(rh.map((e) => e.name)).size]);
  check("every date is a real 2027 date", cal.entries.every((e) => HC.isRealDate(e.date) && e.date.startsWith("2027-")));
  const wrongDay = cal.entries.filter((e) => HC.weekdayName(e.date) !== e.weekday).map((e) => `${e.date} ${e.name}`);
  check("every date falls on the weekday printed in the notification", wrongDay.length === 0, wrongDay);
  check("weekday helper agrees with the CRM's own weekday function", cal.entries.every((e) => HC.WEEKDAYS[isoWeekday(e.date) - 1] === e.weekday));
  check("no observance is listed twice on a date", new Set(cal.entries.map((e) => `${e.date}|${HC.normalizeHolidayName(e.name)}`)).size === cal.entries.length);
  check("no restricted holiday is mandatory, none carries a non-optional category", rh.every((e) => e.category === "optional"));
  check("no gazetted holiday is in the Optional category", gaz.every((e) => e.category !== "optional"));
  const on = (d: string, n: string) => cal.entries.find((e) => e.date === d && e.name.includes(n));
  check("key dates: Republic Day Tue 26 Jan, Holi Tue 23 Mar, Diwali Fri 29 Oct, Guru Nanak Gurpurab Sun 14 Nov", on("2027-01-26", "Republic")?.type === "public" && on("2027-03-23", "Holi")?.type === "public" && on("2027-10-29", "Diwali")?.type === "public" && on("2027-11-14", "Guru Nanak")?.type === "public");
  check("Guru Tegh Bahadur Ji martyrdom day is 3 December (Punjab date)", on("2027-12-03", "Tegh Bahadur")?.type === "public");
  check("Lohri, Buddha Purnima, Muharram, Milad-un-Nabi, Karwa Chauth, New Year are optional", ["Lohri", "Buddha Purnima", "Muharram", "Milad-un-Nabi", "Karwa Chauth", "New Year"].every((n) => cal.entries.find((e) => e.name.includes(n))?.type === "optional"));
  const moon = cal.entries.filter((e) => e.tentative).map((e) => e.name);
  check("the four moon-dependent dates are marked tentative, and only those", moon.length === 4 && ["Eid-ul-Fitr", "Eid-ul-Zuha (Bakrid)", "Muharram", "Milad-un-Nabi (Id-e-Milad)"].every((n) => moon.includes(n)), moon);
  check("Raksha Bandhan is not a holiday in the notification, so it is not listed", !cal.entries.some((e) => /raksha/i.test(e.name)));
  check("the notification reference is recorded", cal.source.includes("06/03/2026-2PP3/551") && cal.source.includes("15.10.2026") && cal.source.includes("30.10.2026"));

  /* ================================================================== */
  section("2. Permissions");
  check("HR keeps calendar.manage by default; Finance, Manager and Employee do not have it", SYSTEM_ROLES.hr.permissions.includes("calendar.manage") && (["finance", "manager", "employee"] as const).every((k) => !SYSTEM_ROLES[k].permissions.includes("calendar.manage")));
  check("Super Admin and HR may manage holidays", H.canManageHolidays(vSa) && H.canManageHolidays(vHr));
  check("everyone sees Holidays in the sidebar", [vSa, vHr, vFin, vMgr, vEmp].every((v) => visibleNav(v.permissions, v.role.key).some((n) => n.key === "holidays")));
  const seeded = await year(2027);
  const target = seeded[0];
  check("the seeded 2027 national holidays exist before the import", seeded.length >= 3, seeded.length);
  for (const [name, v] of [["Finance", vFin], ["Manager", vMgr], ["Employee", vEmp]] as const) {
    check(`${name} cannot add a holiday`, await rejects(H.createHoliday(v, input({})), ForbiddenError));
    check(`${name} cannot edit a holiday`, await rejects(H.updateHoliday(v, target!.id, input({ name: "Changed" })), ForbiddenError));
    check(`${name} cannot activate or deactivate a holiday`, await rejects(H.setHolidayActive(v, target!.id, false), ForbiddenError));
    check(`${name} cannot delete a holiday`, await rejects(H.removeHoliday(v, target!.id), ForbiddenError));
    check(`${name} cannot import a calendar`, await rejects(H.importPublishedCalendar(v, "punjab-2027"), ForbiddenError));
    check(`${name} cannot copy a year`, await rejects(H.copyHolidayYear(v, 2027, 2028), ForbiddenError));
    check(`${name} cannot use the older Calendar-page add either`, await rejects(addHoliday(v, { date: "2029-01-01", name: "X day", type: "public", description: null }), ForbiddenError));
  }
  check("refused attempts changed nothing", JSON.stringify(await year(2027)) === JSON.stringify(seeded) && (await year(2029)).length === 0);

  /* ================================================================== */
  section("3. Import (HR), duplicates and notification");
  const first = await H.importPublishedCalendar(vHr, "punjab-2027");
  const after = await year(2027);
  check("import adds every holiday that was not already present", first.added === cal.entries.length - seeded.length && first.skipped === seeded.length, first);
  check("the year now holds exactly the 61 notified dates, no duplicates", after.length === 61 && new Set(after.map((h) => `${h.date}|${HC.normalizeHolidayName(h.name)}`)).size === 61, after.length);
  check("pre-existing holidays were left exactly as they were", seeded.every((s) => JSON.stringify(after.find((a) => a.id === s.id)) === JSON.stringify(s)));
  check("one row per national holiday (no second Republic Day, Independence Day, Gandhi Jayanti or Christmas)", ["2027-01-26", "2027-08-15", "2027-10-02", "2027-12-25"].every((d) => after.filter((h) => h.date === d && h.type === "public").length === 1));
  const imported = after.filter((h) => !seeded.some((s) => s.id === h.id));
  check("imported rows carry source, location, category and who added them", imported.every((h) => h.source === cal.source && h.location === "Punjab" && h.createdById === hr.userId && h.isActive));
  check("32 mandatory and 29 optional in the database", after.filter((h) => h.type === "public").length === 32 && after.filter((h) => h.type === "optional").length === 29);
  check("stored weekdays match the notification for every row", cal.entries.every((e) => after.some((h) => h.date === e.date && HC.weekdayName(h.date) === e.weekday)));
  check("tentative flag stored for the moon-dependent dates", after.filter((h) => h.dateTentative).length === 4);
  const second = await H.importPublishedCalendar(vSa, "punjab-2027");
  check("importing again adds nothing", second.added === 0 && (await year(2027)).length === 61, second);
  const notes = await db.select().from(S.notifications).where(eq(S.notifications.type, "holiday_calendar"));
  check("each other active user got exactly one in-app notification; the importer got none", [sa, fin, mgr, emp].every((u) => notes.filter((n) => n.userId === u.userId).length === 1) && !notes.some((n) => n.userId === hr.userId));
  check("no email or other outbound request was made", outbound.length === 0, outbound);
  check("unknown calendar key is refused", await rejects(H.importPublishedCalendar(vSa, "nope"), AppError));

  /* ================================================================== */
  section("4. Validation and duplicate prevention");
  check("same holiday on the same date is refused", await rejects(H.createHoliday(vSa, input({ date: "2027-03-23", name: "Holi" })), AppError));
  check("…also when only spelling or case differs", await rejects(H.createHoliday(vSa, input({ date: "2027-03-23", name: "  HOLI. " })), AppError));
  check("…also for another location when the existing one covers all locations", await rejects(H.createHoliday(vSa, input({ date: seeded[0]!.date, name: seeded[0]!.name, location: "Delhi" })), AppError));
  check("a different observance on the same date is allowed", !!(await H.createHoliday(vSa, input({ date: "2029-06-06", name: "Founders' Day" }))) && !!(await H.createHoliday(vSa, input({ date: "2029-06-06", name: "Office Anniversary" }))));
  check("impossible date refused", await rejects(H.createHoliday(vSa, input({ date: "2029-02-30" })), AppError));
  check("year out of range refused", await rejects(H.createHoliday(vSa, input({ date: "1999-01-01" })), AppError));
  check("one-letter name refused", await rejects(H.createHoliday(vSa, input({ name: "A" })), AppError));
  check("Optional Holiday category cannot be mandatory", await rejects(H.createHoliday(vSa, input({ name: "Opt", category: "optional", type: "public" })), AppError));
  check("editing a holiday onto another's date and name is refused", await rejects(H.updateHoliday(vSa, after.find((h) => h.name === "Lohri")!.id, input({ date: "2027-03-23", name: "Holi" })), AppError));

  /* ================================================================== */
  section("5. Editing, activation, deletion and the audit trail");
  const made = await H.createHoliday(vHr, input({ date: "2029-08-08", name: "Review Day", type: "optional", category: "optional" }));
  const upd = await H.updateHoliday(vSa, made.id, input({ date: "2029-08-09", name: "Review Day", type: "public", category: "company" }));
  check("Super Admin can change date, category and optional → mandatory", ["date", "type", "category"].every((k) => upd.changed.includes(k)), upd.changed);
  check("saving identical values records no change", (await H.updateHoliday(vSa, made.id, input({ date: "2029-08-09", name: "Review Day", type: "public", category: "company" }))).changed.length === 0);
  await H.setHolidayActive(vHr, made.id, false);
  await H.setHolidayActive(vHr, made.id, true);
  await H.removeHoliday(vSa, made.id);
  const trail = await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityId, made.id)).orderBy(S.auditLogs.createdAt);
  const meta = (a: string) => trail.find((t) => t.action === a)?.metadata as { before?: Record<string, unknown>; after?: Record<string, unknown> } | undefined;
  check("audit: create, update, deactivate, activate, delete — one entry each, with timestamps", ["holiday.create", "holiday.update", "holiday.deactivate", "holiday.activate", "holiday.delete"].every((a) => trail.filter((t) => t.action === a).length === 1) && trail.every((t) => t.createdAt instanceof Date), trail.map((t) => t.action));
  check("audit: who created and who edited", trail.find((t) => t.action === "holiday.create")?.actorUserId === hr.userId && trail.find((t) => t.action === "holiday.update")?.actorUserId === sa.userId);
  check("audit: previous and new date", meta("holiday.update")?.before?.date === "2029-08-08" && meta("holiday.update")?.after?.date === "2029-08-09");
  check("audit: previous and new category", meta("holiday.update")?.before?.category === "optional" && meta("holiday.update")?.after?.category === "company");
  check("audit: optional → mandatory recorded", meta("holiday.update")?.before?.type === "optional" && meta("holiday.update")?.after?.type === "public");
  check("audit: activation state recorded", meta("holiday.deactivate")?.after?.isActive === false && meta("holiday.activate")?.after?.isActive === true);
  check("audit: the import is recorded with its source", (await db.select().from(S.auditLogs).where(eq(S.auditLogs.action, "holiday.import"))).some((a) => (a.metadata as { source?: string }).source === cal.source));
  check("refused attempts left no audit entry", (await db.select().from(S.auditLogs).where(and(like(S.auditLogs.action, "holiday.%"), sql`${S.auditLogs.actorUserId} in (${fin.userId}, ${mgr.userId}, ${emp.userId})`))).length === 0);

  /* ================================================================== */
  section("6. Attendance, leave counts and working days");
  const schedule = await getDefaultSchedule();
  check("default schedule is Monday–Friday (the calculations below assume it)", JSON.stringify(schedule.workingDays) === "[1,2,3,4,5]", schedule.workingDays);
  const set27 = await publicHolidaySet("2027-01-01", "2027-12-31");
  check("all 32 gazetted holidays are non-working days (30 distinct dates: 23 March and 14 April each carry two)", set27.size === 30 && gaz.every((e) => set27.has(e.date)), set27.size);
  check("no optional-only date is a non-working day", rh.filter((e) => !gaz.some((x) => x.date === e.date)).every((e) => !set27.has(e.date)));
  const holi = await dayContext(emp.employeeId, "2027-03-23");
  const lohri = await dayContext(emp.employeeId, "2027-01-13");
  check("Holi (Tue 23 Mar) is a holiday, not a working day", holi.isHoliday && !holi.isWorkingDay);
  check("Lohri (Wed 13 Jan, optional) stays an ordinary working day", !lohri.isHoliday && lohri.isWorkingDay);
  check("leave 22–26 Mar 2027 counts 3 days (Holi and Good Friday excluded)", (await countLeaveDays(emp.employeeId, "2027-03-22", "2027-03-26", "none")) === 3);
  check("leave 11–15 Jan 2027 counts 4 days (15 Jan gazetted; optional Lohri still counted)", (await countLeaveDays(emp.employeeId, "2027-01-11", "2027-01-15", "none")) === 4);
  check("leave over a week with only optional holidays is unchanged (6–10 Sep 2027 = 5)", (await countLeaveDays(emp.employeeId, "2027-09-06", "2027-09-10", "none")) === 5);
  check("a weekend holiday removes no extra working day (Sat 2 Oct: 27 Sep–1 Oct = 4, 30 Sep gazetted)", (await countLeaveDays(emp.employeeId, "2027-09-27", "2027-10-01", "none")) === 4);

  // Past working days, so the monthly summary (which only counts up to today) can be compared.
  const pastWorkdays: string[] = [];
  for (let d = addDays(today, -1); pastWorkdays.length < 2; d = addDays(d, -1)) if (schedule.workingDays.includes(isoWeekday(d)) && !(await publicHolidaySet(d, d)).has(d)) pastWorkdays.push(d);
  const [d1, d2] = pastWorkdays as [string, string];
  const from = addDays(today, -45);
  const base = await monthSummary(emp.employeeId, from, today);
  const mand = await H.createHoliday(vHr, input({ date: d1, name: `QA Mandatory ${run}` }));
  const withMand = await monthSummary(emp.employeeId, from, today);
  check("a mandatory holiday on a past working day: one fewer working day and one fewer absence", withMand.workingDays === base.workingDays - 1 && withMand.absent === base.absent - 1, [base.workingDays, base.absent, withMand.workingDays, withMand.absent]);
  check("…and late count, present days and worked minutes are untouched", withMand.late === base.late && withMand.present === base.present && withMand.workedMinutes === base.workedMinutes);
  const opt = await H.createHoliday(vHr, input({ date: d2, name: `QA Optional ${run}`, type: "optional", category: "optional" }));
  const withOpt = await monthSummary(emp.employeeId, from, today);
  check("an optional holiday changes nothing in the summary", JSON.stringify(withOpt) === JSON.stringify(withMand));
  await H.updateHoliday(vSa, opt.id, input({ date: d2, name: `QA Optional ${run}`, type: "public", category: "company" }));
  check("Super Admin turns the optional holiday mandatory → it now counts as a day off", (await monthSummary(emp.employeeId, from, today)).workingDays === base.workingDays - 2);
  await H.setHolidayActive(vSa, mand.id, false);
  check("a deactivated holiday stops counting", (await monthSummary(emp.employeeId, from, today)).workingDays === base.workingDays - 1 && !(await publicHolidaySet(d1, d1)).has(d1));
  check("employees do not see deactivated holidays; managers of the calendar do", !(await H.listHolidays(vEmp, Number(d1.slice(0, 4)))).some((h) => h.id === mand.id) && (await H.listHolidays(vHr, Number(d1.slice(0, 4)))).some((h) => h.id === mand.id) && !(await getHolidaysBetween(d1, d1)).some((h) => h.id === mand.id));
  await H.removeHoliday(vSa, mand.id);
  await H.removeHoliday(vSa, opt.id);
  check("after removing both, the summary is back to the starting values", JSON.stringify(await monthSummary(emp.employeeId, from, today)) === JSON.stringify(base));
  const events = await monthEvents(vEmp, "2027-01-01", "2027-01-31");
  check("Calendar page feed shows January's holidays, optional ones labelled", events.some((e) => e.kind === "holiday" && e.title === "Republic Day") && events.some((e) => e.kind === "holiday" && e.title === "Lohri (optional)"));
  check("leave balances were not changed by anything above", (await balances()) === balancesBefore);
  check("role permissions were not changed", (await rolePerms()) === rolePermsBefore);
  check("employee records were not changed", (await people()) === peopleBefore);
  check("attendance records were not changed", (await attendance()) === attendanceBefore);

  /* ================================================================== */
  section("7. Starting a new year from an old one");
  const copy = await H.copyHolidayYear(vHr, 2027, 2028);
  const y28 = await year(2028);
  check("copying 2027 into 2028 creates drafts only: all inactive and marked tentative", copy.added > 0 && y28.length === copy.added && y28.every((h) => !h.isActive && h.dateTentative && h.source?.startsWith("Copied from 2027")), copy);
  check("the drafts affect nothing: no 2028 non-working day, invisible to employees", (await publicHolidaySet("2028-01-01", "2028-12-31")).size === 0 && (await H.listHolidays(vEmp, 2028)).length === 0 && (await H.listHolidays(vSa, 2028)).length === y28.length);
  check("copying again adds nothing", (await H.copyHolidayYear(vHr, 2027, 2028)).added === 0);
  check("copying a year onto itself is refused", await rejects(H.copyHolidayYear(vHr, 2027, 2027), AppError));
  check("the year list hides draft-only years from employees", !(await H.holidayYears(vEmp)).includes(2028) && (await H.holidayYears(vHr)).includes(2028) && (await H.holidayYears(vEmp)).includes(2027));

  section("8. The older Calendar-page add still works");
  await addHoliday(vHr, { date: "2029-11-11", name: `Legacy Add ${run}`, type: "public", description: null });
  const legacy = (await year(2029)).find((h) => h.name === `Legacy Add ${run}`);
  check("a holiday added the old way gets safe defaults and counts as mandatory", legacy?.category === "company" && legacy.location === "All locations" && legacy.isActive && !legacy.dateTentative && (await publicHolidaySet("2029-11-11", "2029-11-11")).has("2029-11-11"));
  check("still no outbound request", outbound.length === 0);

  console.log(`\n${passed} passed, ${failures.length} failed`);
  for (const f of failures) console.log(`  FAILED: ${f}`);
  await closeDb();
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
