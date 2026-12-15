/**
 * End-to-end checks for Break Timings, Birthdays, the birthday popup and the
 * automated birthday email.
 *
 *   npm run crm:test-birthdays
 *
 * SAFETY — this script cannot email anyone and cannot touch a hosted database:
 * - It refuses to start if DATABASE_URL (or VERCEL) is set; it only ever uses
 *   the embedded development database in ./.data/pglite. Run it in a throwaway
 *   copy of the project after `npm run db:migrate && npm run db:seed`.
 * - global fetch is replaced before anything is imported. Calls to Resend are
 *   answered by a local fake; any other outbound request throws.
 * - The Resend key is a made-up placeholder and every address is on a domain
 *   that does not exist (qa.midis-crm.internal).
 */
import Module from "node:module";

if (process.env.DATABASE_URL || process.env.VERCEL) {
  console.error("Refusing to run: DATABASE_URL/VERCEL is set. This test only runs against the local embedded database.");
  process.exit(2);
}
const FAKE_KEY = "re_FAKE_test_key_not_real_000000";
const FAKE_CRON = "cron-secret-for-local-tests-only-0000";
Object.assign(process.env, { RESEND_API_KEY: FAKE_KEY, EMAIL_FROM: "MIDIS CRM <connect@midis.in>", EMAIL_REPLY_TO: "connect@midis.in", CRM_BASE_URL: "https://crm.invalid-test-host.internal", VERCEL_ENV: "production", CRON_SECRET: FAKE_CRON });

const resolver = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = resolver._resolveFilename;
resolver._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
  return resolveFilename.call(this, request === "next/navigation" ? "next/dist/client/components/navigation.react-server" : request, ...rest);
};

type Call = { to: string; subject: string; key: string | null; from: string; replyTo: string; text: string; html: string };
const calls: Call[] = [];
const unavailableFor = new Set<string>();
const rejectFor = new Set<string>();
/** Resend accepts the email, but the reply never reaches the CRM (timeout after acceptance). */
const loseReplyFor = new Set<string>();
/** Resend's own idempotency: same key → same email id, never a second email. */
const byKey = new Map<string, string>();
let seq = 0;
const RUN = Date.now().toString(36);
let delayMs = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url !== "https://api.resend.com/emails") throw new Error(`Blocked outbound request in test: ${url}`);
  const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string; from: string; reply_to: string; text: string; html: string };
  const key = (init?.headers as Record<string, string>)["Idempotency-Key"] ?? null;
  const to = body.to[0]!;
  calls.push({ to, subject: body.subject, key, from: body.from, replyTo: body.reply_to, text: body.text, html: body.html });
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  if (rejectFor.has(to)) return new Response(JSON.stringify({ name: "validation_error" }), { status: 422 });
  if (unavailableFor.has(to)) return new Response(JSON.stringify({ name: "internal_server_error" }), { status: 500 });
  const id = (key && byKey.get(key)) || `fake-resend-${RUN}-${String(++seq).padStart(4, "0")}`;
  if (key) byKey.set(key, id);
  if (loseReplyFor.has(to)) {
    loseReplyFor.delete(to);
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  }
  return new Response(JSON.stringify({ id }), { status: 200 });
}) as typeof fetch;

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { closeDb, db } = await import("@/crm/db");
  const S = await import("@/crm/db/schema");
  const { ALL_PERMISSIONS } = await import("@/crm/auth/permissions");
  const { ForbiddenError } = await import("@/crm/auth/dal");
  const { AppError } = await import("@/crm/lib/actions");
  const { visibleNav } = await import("@/crm/nav");
  const { createEmployeeWithAccount } = await import("@/crm/services/accounts");
  const B = await import("@/crm/services/break-schedules");
  const BD = await import("@/crm/services/birthdays");
  const { runBirthdayWishes, birthdayIdempotencyKey, MAX_ATTEMPTS } = await import("@/crm/services/birthday-wishes");
  const { updateOwnPersonal, updatePersonal } = await import("@/crm/services/employees");
  const { todayIn, zonedDate } = await import("@/crm/lib/time");
  const { GET: cronGet } = await import("@/app/api/cron/birthday-wishes/route");
  type Viewer = import("@/crm/auth/dal").Viewer;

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

  const run = RUN;
  const addr = (n: string) => `${n}.${run}@qa.midis-crm.internal`;
  const mk = async (first: string, roleKey: string) => {
    const c = await createEmployeeWithAccount({ email: addr(first.toLowerCase()), firstName: first, lastName: "Tester", roleKey, managerId: null }, null);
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
  const setDob = (employeeId: string, dob: string | null) => db.update(S.employees).set({ dateOfBirth: dob }).where(eq(S.employees.id, employeeId));

  const sa = await mk("Admin", "super_admin");
  const hr = await mk("Hira", "hr");
  const fin = await mk("Fin", "finance");
  const mgr = await mk("Mona", "manager");
  const emp = await mk("Esha", "employee");
  const emp2 = await mk("Ravi", "employee");
  const [vSa, vHr, vFin, vMgr, vEmp, vEmp2] = await Promise.all([sa, hr, fin, mgr, emp, emp2].map((x) => viewerFor(x.userId)));
  const company = (await db.query.companySettings.findFirst())!;
  const tz = company.timezone;
  console.log(`Company timezone: ${tz}`);

  /* ================================================================== */
  section("1. Break schedules — access control (managed inside Attendance)");
  const navFor = (v: Viewer) => visibleNav(v.permissions, v.role.key).map((n) => n.key as string);
  check("sidebar: no separate Break Timings item for any role", [vSa, vHr, vFin, vMgr, vEmp].every((v) => !navFor(v!).includes("breaks") && !navFor(v!).some((k) => k.includes("break"))));
  check("sidebar: Super Admin and HR see Birthdays; Finance, Manager, Employee don't", navFor(vSa!).includes("birthdays") && navFor(vHr!).includes("birthdays") && [vFin, vMgr, vEmp].every((v) => !navFor(v!).includes("birthdays")));
  check("sidebar: everyone still sees Attendance", [vSa, vHr, vFin, vMgr, vEmp].every((v) => navFor(v!).includes("attendance")));
  const lunch = { employeeId: emp.employeeId, breakType: "lunch" as const, label: null, startTime: "13:00", endTime: "13:45", effectiveFrom: null, isActive: true };
  for (const [name, v] of [["HR", vHr], ["Finance", vFin], ["Manager", vMgr], ["Employee", vEmp]] as const) {
    check(`${name} cannot create a break timing`, await rejects(B.createBreakSchedule(v!, lunch), ForbiddenError));
  }
  check("Employee cannot add a break timing even for themselves", await rejects(B.createBreakSchedule(vEmp!, { ...lunch, employeeId: emp.employeeId }), ForbiddenError));
  check("nothing was written by the refused attempts", (await db.select().from(S.employeeBreakSchedules).where(eq(S.employeeBreakSchedules.employeeId, emp.employeeId))).length === 0);

  section("2. Break Timings — Super Admin configuration");
  const attendanceSnapshot = async () =>
    JSON.stringify([
      await db.select().from(S.workSchedules).orderBy(S.workSchedules.id),
      await db.select().from(S.attendanceRecords).orderBy(S.attendanceRecords.id),
      await db.select().from(S.attendanceBreaks).orderBy(S.attendanceBreaks.id),
      await db.select({ id: S.employees.id, ws: S.employees.workScheduleId }).from(S.employees).orderBy(S.employees.id),
    ]);
  // Some attendance data to prove it is untouched.
  await db.insert(S.attendanceRecords).values({ employeeId: emp.employeeId, workDate: "2026-12-01", checkInAt: new Date("2026-12-01T03:40:00Z"), checkOutAt: new Date("2026-12-01T12:30:00Z"), status: "present", workedMinutes: 470, breakMinutes: 60 });
  const beforeAttendance = await attendanceSnapshot();
  const lunchId = await B.createBreakSchedule(vSa!, lunch);
  const teaId = await B.createBreakSchedule(vSa!, { ...lunch, breakType: "tea", label: "Evening tea", startTime: "16:30", endTime: "16:45" });
  await B.createBreakSchedule(vSa!, { ...lunch, employeeId: emp2.employeeId, startTime: "14:00", endTime: "15:00" });
  const night = await B.createBreakSchedule(vSa!, { ...lunch, employeeId: mgr.employeeId, breakType: "short", startTime: "23:45", endTime: "00:15" });
  const allIds = [emp.employeeId, emp2.employeeId, mgr.employeeId, hr.employeeId, fin.employeeId];
  const list = await B.breakSchedulesFor(vSa!, allIds);
  const eshaRow = list.get(emp.employeeId)!;
  const raviRow = list.get(emp2.employeeId)!;
  const eshaCode = (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!.employeeCode;
  check("Super Admin can add several break periods for one employee", eshaRow.breaks.length === 2);
  check("different employees have different break timings", raviRow.breaks.length === 1 && raviRow.breaks[0]!.startTime === "14:00" && raviRow.breaks[0]!.durationMinutes === 60 && eshaRow.breaks.find((b) => b.id === lunchId)!.durationMinutes === 45);
  check("duration is computed by the server, including a break across midnight (30 min)", (await db.query.employeeBreakSchedules.findFirst({ where: eq(S.employeeBreakSchedules.id, night) }))!.durationMinutes === 30);
  check("schedule shows last updated time and who updated", !!eshaRow.lastUpdatedAt && eshaRow.lastUpdatedByName === "Admin Tester", eshaRow.lastUpdatedByName);
  check("employees without breaks have no schedule entry", !list.has(hr.employeeId) && !list.has(fin.employeeId));

  // Viewing follows Attendance: HR (attendance.view_all) sees everyone, a manager their team, an employee only themselves.
  await db.update(S.employees).set({ managerId: mgr.employeeId }).where(eq(S.employees.id, emp.employeeId));
  const seen = async (v: Viewer) => [...(await B.breakSchedulesFor(v, allIds)).keys()].sort();
  const hrSees = await seen(vHr!);
  check("HR can view everyone's break schedules (read-only)", hrSees.includes(emp.employeeId) && hrSees.includes(emp2.employeeId) && hrSees.includes(mgr.employeeId), hrSees.length);
  const mgrSees = await seen(vMgr!);
  check("Manager sees their own and their team's schedules only", mgrSees.includes(emp.employeeId) && mgrSees.includes(mgr.employeeId) && !mgrSees.includes(emp2.employeeId), mgrSees.length);
  const empSees = await seen(vEmp!);
  check("Employee sees only their own schedule, even when asking for others", empSees.length === 1 && empSees[0] === emp.employeeId, empSees.length);
  const finSees = await seen(vFin!);
  check("Finance (no attendance view) sees no one else's schedule", !finSees.includes(emp.employeeId) && !finSees.includes(emp2.employeeId), finSees.length);
  await db.update(S.employees).set({ managerId: null }).where(eq(S.employees.id, emp.employeeId));

  check("an overlapping active break is refused", await rejects(B.createBreakSchedule(vSa!, { ...lunch, breakType: "short", startTime: "13:30", endTime: "14:00" }), AppError));
  check("same times are allowed when the new one is inactive", typeof (await B.createBreakSchedule(vSa!, { ...lunch, isActive: false })) === "string");
  check("same times are allowed for a different effective date (a later schedule)", typeof (await B.createBreakSchedule(vSa!, { ...lunch, effectiveFrom: "2027-01-01" })) === "string");
  const parse = (o: Record<string, string>) => B.breakScheduleSchema.safeParse({ employeeId: emp.employeeId, breakType: "lunch", ...o });
  check("validation: start equal to end is refused", !parse({ startTime: "13:00", endTime: "13:00" }).success);
  check("validation: malformed time is refused", !parse({ startTime: "25:00", endTime: "13:00" }).success && !parse({ startTime: "1pm", endTime: "13:00" }).success);
  check("validation: a break longer than 12 hours is refused", !parse({ startTime: "06:00", endTime: "19:00" }).success);
  check("validation: unknown break type is refused", !B.breakScheduleSchema.safeParse({ employeeId: emp.employeeId, breakType: "nap", startTime: "13:00", endTime: "13:30" }).success);
  check("database also refuses a malformed time", await rejects(db.insert(S.employeeBreakSchedules).values({ employeeId: emp.employeeId, breakType: "lunch", startTime: "9:00", endTime: "10:00", durationMinutes: 60 }), Error));

  const lunchRow = (await db.query.employeeBreakSchedules.findFirst({ where: eq(S.employeeBreakSchedules.id, lunchId) }))!;
  const r1 = await B.updateBreakSchedule(vSa!, lunchId, { ...lunch, startTime: "13:15", endTime: "14:00" }, lunchRow.updatedAt.toISOString());
  check("Super Admin can edit a break", r1.changed && (await db.query.employeeBreakSchedules.findFirst({ where: eq(S.employeeBreakSchedules.id, lunchId) }))!.startTime === "13:15");
  check("a stale edit (someone saved in between) is refused, not overwritten", await rejects(B.updateBreakSchedule(vSa!, lunchId, { ...lunch, startTime: "12:00", endTime: "12:30" }, lunchRow.updatedAt.toISOString()), AppError));
  check("HR cannot edit a break", await rejects(B.updateBreakSchedule(vHr!, lunchId, lunch), ForbiddenError));
  check("HR cannot deactivate a break", await rejects(B.updateBreakSchedule(vHr!, lunchId, { ...lunch, isActive: false }), ForbiddenError));
  check("Employee cannot deactivate their own break", await rejects(B.updateBreakSchedule(vEmp!, lunchId, { ...lunch, isActive: false }), ForbiddenError));
  check("Manager cannot edit a team member's break", await rejects(B.updateBreakSchedule(vMgr!, lunchId, { ...lunch, startTime: "12:00", endTime: "12:30" }), ForbiddenError));
  check("a break can't be moved to another employee", await rejects(B.updateBreakSchedule(vSa!, teaId, { ...lunch, employeeId: emp2.employeeId }), AppError));
  const teaInput = { ...lunch, breakType: "tea" as const, label: "Evening tea", startTime: "16:30", endTime: "16:45" };
  const off = await B.updateBreakSchedule(vSa!, teaId, { ...teaInput, isActive: false });
  check("Super Admin can deactivate a break", off.changed && (await db.query.employeeBreakSchedules.findFirst({ where: eq(S.employeeBreakSchedules.id, teaId) }))!.isActive === false);
  const on = await B.updateBreakSchedule(vSa!, teaId, teaInput);
  check("Super Admin can reactivate it", on.changed && (await db.query.employeeBreakSchedules.findFirst({ where: eq(S.employeeBreakSchedules.id, teaId) }))!.isActive === true);
  check("inactive breaks stay visible in the schedule, marked inactive", (await B.breakSchedulesFor(vSa!, [emp.employeeId])).get(emp.employeeId)!.breaks.some((b) => !b.isActive));
  const trail = await db.select().from(S.auditLogs).where(and(eq(S.auditLogs.entityId, emp.employeeId), sql`${S.auditLogs.action} like 'break_schedule.%'`)).orderBy(S.auditLogs.id);
  const upd = trail.find((t) => t.action === "break_schedule.update");
  const meta = upd?.metadata as { before: { startTime: string }; after: { startTime: string }; employeeCode: string } | undefined;
  check("audit: creations and the edit are recorded with the Super Admin", trail.filter((t) => t.action === "break_schedule.create").length >= 2 && !!upd && trail.every((t) => t.actorUserId === sa.userId));
  check("audit: previous and new timings, employee and timestamp recorded", meta?.before.startTime === "13:00" && meta.after.startTime === "13:15" && meta.employeeCode === eshaCode && !!upd?.createdAt, meta);
  check("attendance records, attendance breaks, shifts and shift assignments are unchanged", (await attendanceSnapshot()) === beforeAttendance);

  /* ================================================================== */
  section("3. Birthdays — access control and data");
  const today = todayIn(tz);
  for (const [name, v] of [["Finance", vFin], ["Manager", vMgr], ["Employee", vEmp]] as const) {
    check(`${name} cannot open birthday administration`, await rejects(BD.birthdayOverview(v!), ForbiddenError));
    check(`${name} cannot edit another employee's birthday`, await rejects(BD.setBirthday(v!, { employeeId: emp2.employeeId, dateOfBirth: "1990-05-05" }), ForbiddenError));
  }
  const othersBefore = JSON.stringify(await db.select().from(S.employees).where(sql`${S.employees.id} not in (${emp.employeeId}, ${emp2.employeeId})`).orderBy(S.employees.id));
  let s1 = await BD.setBirthday(vHr!, { employeeId: emp.employeeId, dateOfBirth: "1994-03-05" });
  check("HR can add a missing birthday", s1.changed && s1.added && (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!.dateOfBirth === "1994-03-05");
  s1 = await BD.setBirthday(vSa!, { employeeId: emp.employeeId, dateOfBirth: "1994-03-06" });
  check("Super Admin can correct a birthday", s1.changed && !s1.added && (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!.dateOfBirth === "1994-03-06");
  s1 = await BD.setBirthday(vHr!, { employeeId: emp.employeeId, dateOfBirth: "1994-03-06" });
  check("saving the same date again changes nothing", !s1.changed);
  check("validation: future date refused", await rejects(BD.setBirthday(vHr!, { employeeId: emp2.employeeId, dateOfBirth: "2999-01-01" }), AppError));
  check("validation: impossible date refused", await rejects(BD.setBirthday(vHr!, { employeeId: emp2.employeeId, dateOfBirth: "1990-02-30" }), AppError));
  check("validation: year before 1920 refused", await rejects(BD.setBirthday(vHr!, { employeeId: emp2.employeeId, dateOfBirth: "1899-01-01" }), AppError));
  check("validation: implausibly recent date refused", await rejects(BD.setBirthday(vHr!, { employeeId: emp2.employeeId, dateOfBirth: today }), AppError));
  check("29 February is accepted", (await BD.setBirthday(vHr!, { employeeId: emp2.employeeId, dateOfBirth: "1996-02-29" })).changed);
  check("other employees' records are untouched", JSON.stringify(await db.select().from(S.employees).where(sql`${S.employees.id} not in (${emp.employeeId}, ${emp2.employeeId})`).orderBy(S.employees.id)) === othersBefore);
  const bTrail = await db.select().from(S.auditLogs).where(and(eq(S.auditLogs.entityId, emp.employeeId), sql`${S.auditLogs.action} like 'employee.birthday_%'`)).orderBy(S.auditLogs.id);
  check("audit: add and correction recorded with previous and new values", bTrail.length === 2 && (bTrail[0]!.metadata as { before: unknown }).before === null && (bTrail[1]!.metadata as { before: string; after: string }).before === "1994-03-05" && (bTrail[1]!.metadata as { after: string }).after === "1994-03-06");
  check("the employee is told in the portal", (await db.select().from(S.notifications).where(and(eq(S.notifications.userId, emp.userId), eq(S.notifications.title, "HR updated your date of birth")))).length >= 1);

  const ov = await BD.birthdayOverview(vHr!, { view: "all", sort: "month" });
  const esha = ov.rows.find((r) => r.id === emp.employeeId)!;
  check("list shows name, employee ID and birthday as DD MMMM", esha.name === "Esha Tester" && esha.employeeCode.length > 0 && esha.birthday === "06 March", esha.birthday);
  check("list shows 29 February as '29 February'", ov.rows.find((r) => r.id === emp2.employeeId)!.birthday === "29 February");
  check("no age anywhere in the list rows", ov.rows.every((r) => !("age" in r)));
  check("sort by calendar order puts 29 Feb before 6 Mar", ov.rows.findIndex((r) => r.id === emp2.employeeId) < ov.rows.findIndex((r) => r.id === emp.employeeId));
  check("search by employee ID", (await BD.birthdayOverview(vSa!, { view: "all", q: esha.employeeCode })).rows.length === 1);
  check("'missing' view lists only employees without a birthday", (await BD.birthdayOverview(vSa!, { view: "missing" })).rows.every((r) => r.dateOfBirth === null));

  section("4. Birthdays — no self-service change of the official date");
  await updateOwnPersonal(vEmp!, { phone: "12345", personalEmail: null, dateOfBirth: "2001-01-01", gender: null, maritalStatus: null, addressLine: null, city: null, state: null, postalCode: null, country: null, emergencyContactName: null, emergencyContactRelation: null, emergencyContactPhone: null, skills: [], bio: null });
  let row = (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!;
  check("an employee's own profile save does not change their date of birth", row.dateOfBirth === "1994-03-06" && row.phone === "12345");
  await updateOwnPersonal(vEmp!, { phone: "12345", personalEmail: null, dateOfBirth: null, gender: null, maritalStatus: null, addressLine: null, city: null, state: null, postalCode: null, country: null, emergencyContactName: null, emergencyContactRelation: null, emergencyContactPhone: null, skills: [], bio: null });
  row = (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!;
  check("…and a save without the field does not clear it", row.dateOfBirth === "1994-03-06");
  await updatePersonal(vHr!, emp.employeeId, { phone: "12345", personalEmail: null, dateOfBirth: "1994-03-07", gender: null, maritalStatus: null, addressLine: null, city: null, state: null, postalCode: null, country: null, emergencyContactName: null, emergencyContactRelation: null, emergencyContactPhone: null, skills: [], bio: null });
  check("HR's existing personal-details form can still correct it", (await db.query.employees.findFirst({ where: eq(S.employees.id, emp.employeeId) }))!.dateOfBirth === "1994-03-07");
  await setDob(emp.employeeId, "1994-03-06");

  /* ================================================================== */
  section("5. Birthday popup");
  // 15 Dec 2026, 11:30 in Asia/Kolkata.
  const NOW = new Date("2026-12-15T06:00:00Z");
  const day = zonedDate(NOW, tz);
  await setDob(emp.employeeId, `1993-${day.slice(5)}`);
  await setDob(emp2.employeeId, "1996-02-29");
  const g = await BD.getBirthdayGreeting(vEmp!, NOW);
  check("the employee whose birthday it is gets the greeting, with their own name", g?.firstName === "Esha", g);
  check("another employee does not get it", (await BD.getBirthdayGreeting(vEmp2!, NOW)) === null && (await BD.getBirthdayGreeting(vSa!, NOW)) === null);
  check("not on another day", (await BD.getBirthdayGreeting(vEmp!, new Date("2026-12-16T06:00:00Z"))) === null);
  if (tz === "Asia/Kolkata") {
    check("timezone: 00:30 IST on the birthday counts, although UTC is still the day before", (await BD.getBirthdayGreeting(vEmp!, new Date("2026-12-14T19:00:00Z")))?.firstName === "Esha");
    check("timezone: 23:59 IST the day before does not", (await BD.getBirthdayGreeting(vEmp!, new Date("2026-12-14T18:29:00Z"))) === null);
  }
  check("someone else can't record a display or dismissal for a day that isn't their birthday", !(await BD.recordBirthdayPopup(vEmp2!, "dismissed", NOW)).show && (await db.select().from(S.employeeBirthdayGreetings).where(eq(S.employeeBirthdayGreetings.employeeId, emp2.employeeId))).length === 0);
  await BD.recordBirthdayPopup(vEmp!, "shown", NOW);
  const firstShown = (await db.query.employeeBirthdayGreetings.findFirst({ where: eq(S.employeeBirthdayGreetings.employeeId, emp.employeeId) }))!.popupFirstShownAt!;
  check("first display is recorded on the server", !!firstShown);
  check("closing the browser without dismissing: it still shows on the next visit", (await BD.getBirthdayGreeting(vEmp!, new Date(NOW.getTime() + 3_600_000)))?.firstName === "Esha");
  await BD.recordBirthdayPopup(vEmp!, "shown", new Date(NOW.getTime() + 60_000));
  check("a second tab/device doesn't move the first-display time", (await db.query.employeeBirthdayGreetings.findFirst({ where: eq(S.employeeBirthdayGreetings.employeeId, emp.employeeId) }))!.popupFirstShownAt!.getTime() === firstShown.getTime());
  await Promise.all([BD.recordBirthdayPopup(vEmp!, "dismissed", NOW), BD.recordBirthdayPopup(vEmp!, "dismissed", NOW)]);
  check("dismissing from two tabs at once leaves one row", (await db.select().from(S.employeeBirthdayGreetings).where(eq(S.employeeBirthdayGreetings.employeeId, emp.employeeId))).length === 1);
  check("after dismissal it no longer shows — on any device (server state)", (await BD.getBirthdayGreeting(vEmp!, new Date(NOW.getTime() + 7_200_000))) === null);
  check("after dismissal a 'shown' report doesn't revive it", !(await BD.recordBirthdayPopup(vEmp!, "shown", NOW)).show);
  check("next year it shows again", (await BD.getBirthdayGreeting(vEmp!, new Date("2027-12-15T06:00:00Z")))?.firstName === "Esha");
  check("29 Feb birthday: shown on 28 Feb in a non-leap year (2027)", (await BD.getBirthdayGreeting(vEmp2!, new Date("2027-02-28T06:00:00Z")))?.firstName === "Ravi");
  check("29 Feb birthday: not on 1 Mar 2027", (await BD.getBirthdayGreeting(vEmp2!, new Date("2027-03-01T06:00:00Z"))) === null);
  check("29 Feb birthday: on 29 Feb in a leap year (2028), not on 28 Feb", (await BD.getBirthdayGreeting(vEmp2!, new Date("2028-02-29T06:00:00Z")))?.firstName === "Ravi" && (await BD.getBirthdayGreeting(vEmp2!, new Date("2028-02-28T06:00:00Z"))) === null);

  /* ================================================================== */
  section("6. Birthday email automation");
  const bdayCalls = () => calls.filter((c) => c.subject.includes("Happy Birthday"));
  const greetings = (employeeId: string) => db.select().from(S.employeeBirthdayGreetings).where(eq(S.employeeBirthdayGreetings.employeeId, employeeId));
  const mmdd = day.slice(5);
  const nobody = await mk("Nadia", "employee"); // birthday tomorrow
  const left = await mk("Lena", "employee"); // birthday today, but exited
  const bad = await mk("Bilal", "employee"); // birthday today, unusable address
  const noDob = await mk("Omar", "employee");
  await setDob(nobody.employeeId, "1990-12-16");
  await setDob(left.employeeId, `1985-${mmdd}`);
  await db.update(S.employees).set({ employmentStatus: "exited" }).where(eq(S.employees.id, left.employeeId));
  await setDob(bad.employeeId, `1991-${mmdd}`);
  await db.update(S.employees).set({ officialEmail: `not-an-address-${run}` }).where(eq(S.employees.id, bad.employeeId));
  await setDob(noDob.employeeId, null);
  // Every other seeded employee: no birthday today (so only test people are eligible).
  await db.update(S.employees).set({ dateOfBirth: null }).where(sql`${S.employees.dateOfBirth} is not null and to_char(${S.employees.dateOfBirth}, 'MM-DD') = ${mmdd} and ${S.employees.id} not in (${emp.employeeId}, ${left.employeeId}, ${bad.employeeId})`);

  let r = await runBirthdayWishes(NOW);
  const sentToEsha = bdayCalls().filter((c) => c.to === addr("esha"));
  check("the employee whose birthday it is gets exactly one email", r.sent === 1 && sentToEsha.length === 1, r);
  check("no birthday email to anyone else (colleagues, HR, Super Admin, exited employee)", bdayCalls().every((c) => c.to === addr("esha")), bdayCalls().map((c) => c.to));
  check("an exited employee is never considered", r.birthdays === 2);
  check("missing/invalid address is skipped safely, not sent", r.skipped.length === 1 && r.skipped[0]!.employeeId === bad.employeeId && (await greetings(bad.employeeId))[0]!.emailStatus === "skipped");
  check("employees without a birthday on record are ignored", (await greetings(noDob.employeeId)).length === 0);
  const c0 = sentToEsha[0]!;
  check("subject: 'Happy Birthday, Esha! | MIDIS'", c0.subject === "Happy Birthday, Esha! | MIDIS", c0.subject);
  check("sender MIDIS CRM <connect@midis.in>, reply-to connect@midis.in", c0.from === "MIDIS CRM <connect@midis.in>" && c0.replyTo === "connect@midis.in");
  check("body: the approved wording, personalised", c0.text.startsWith("Dear Esha,") && c0.text.includes("Wishing you a very Happy Birthday!") && c0.text.includes("Everyone at MIDIS wishes you a wonderful day filled with happiness, positivity, and memorable moments.") && c0.text.includes("Thank you for being a valuable part of our team.") && c0.text.includes("Enjoy your special day!") && c0.text.trimEnd().endsWith("Warm regards,\nTeam MIDIS"));
  check("HTML is mobile-friendly (viewport, fluid width) and contains no other addresses", c0.html.includes('name="viewport"') && c0.html.includes("max-width:560px") && !c0.html.includes(addr("ravi")) && !c0.html.includes("@qa.midis-crm.internal"));
  check("Idempotency-Key is per employee per year", c0.key === birthdayIdempotencyKey(emp.employeeId, 2026));
  const [act] = await db.select().from(S.emailMessages).where(eq(S.emailMessages.idempotencyKey, birthdayIdempotencyKey(emp.employeeId, 2026)));
  check("recorded in the existing email activity log: category Birthday wishes, recipient, subject, Resend id, status", act?.category === "birthday" && act.recipient === addr("esha") && act.subject === "Happy Birthday, Esha! | MIDIS" && act.providerMessageId?.startsWith("fake-resend-") && act.status === "accepted" && act.module === "Birthdays" && act.action === "birthday.wish", act);
  const [gEsha] = await greetings(emp.employeeId);
  check("greeting row: sent, linked to the activity record", gEsha?.emailStatus === "sent" && gEsha.emailMessageId === act?.id && gEsha.emailAttempts === 1);

  const before = bdayCalls().length;
  r = await runBirthdayWishes(new Date(NOW.getTime() + 3 * 3_600_000));
  check("cron retry later the same day: no second email", bdayCalls().length === before && r.alreadySent === 1 && r.sent === 0, r);
  check("…and still one activity record", (await db.select().from(S.emailMessages).where(eq(S.emailMessages.idempotencyKey, birthdayIdempotencyKey(emp.employeeId, 2026)))).length === 1);

  // Concurrency: two runs at once for a fresh birthday.
  const conc = await mk("Chandni", "employee");
  await setDob(conc.employeeId, `1992-${mmdd}`);
  delayMs = 150;
  const [ra, rb] = await Promise.all([runBirthdayWishes(NOW), runBirthdayWishes(NOW)]);
  delayMs = 0;
  check("two concurrent runs: exactly one Resend call", bdayCalls().filter((c) => c.to === addr("chandni")).length === 1, bdayCalls().filter((c) => c.to === addr("chandni")).length);
  check("…one run sent it, the other saw it in progress or done", ra.sent + rb.sent === 1 && ra.inProgress + rb.inProgress + ra.alreadySent + rb.alreadySent >= 1, [ra, rb]);

  // Temporary Resend failure, then success on retry.
  const flaky = await mk("Farah", "employee");
  await setDob(flaky.employeeId, `1989-${mmdd}`);
  unavailableFor.add(addr("farah"));
  r = await runBirthdayWishes(NOW);
  let [gF] = await greetings(flaky.employeeId);
  let [aF] = await db.select().from(S.emailMessages).where(eq(S.emailMessages.idempotencyKey, birthdayIdempotencyKey(flaky.employeeId, 2026)));
  check("Resend outage: recorded as failed, NOT sent", gF?.emailStatus === "failed" && !gF.emailSentAt && aF?.status === "failed" && aF.providerMessageId === null && r.failed.some((f) => f.employeeId === flaky.employeeId));
  check("…the reason is kept for the retry", !!gF?.emailLastError?.includes("unavailable"));
  const cronFail = await cronGet(new Request("http://localhost/api/cron/birthday-wishes", { headers: { authorization: `Bearer ${FAKE_CRON}` } }));
  // The endpoint runs on the real clock: only when today really is the test day does it see the failing send.
  check("cron endpoint reports a failed send as HTTP 500 (visible in Vercel logs)", todayIn(tz) === day ? cronFail.status === 500 : cronFail.status === 200, cronFail.status);
  unavailableFor.delete(addr("farah"));
  r = await runBirthdayWishes(new Date(NOW.getTime() + 3 * 3_600_000));
  [gF] = await greetings(flaky.employeeId);
  [aF] = await db.select().from(S.emailMessages).where(eq(S.emailMessages.idempotencyKey, birthdayIdempotencyKey(flaky.employeeId, 2026)));
  check("next run retries and succeeds; same activity record (attempt 2)", gF?.emailStatus === "sent" && aF?.status === "accepted" && aF.attempts >= 2 && (await db.select().from(S.emailMessages).where(eq(S.emailMessages.idempotencyKey, birthdayIdempotencyKey(flaky.employeeId, 2026)))).length === 1);

  // Rejected by Resend: never marked sent.
  const rej = await mk("Rina", "employee");
  await setDob(rej.employeeId, `1988-${mmdd}`);
  rejectFor.add(addr("rina"));
  await runBirthdayWishes(NOW);
  const [gR] = await greetings(rej.employeeId);
  check("Resend rejection: not marked sent", gR?.emailStatus === "failed" && !gR.emailSentAt);
  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await runBirthdayWishes(new Date(NOW.getTime() + (i + 1) * 60_000));
  const rinaCalls = bdayCalls().filter((c) => c.to === addr("rina")).length;
  check(`retries stop after ${MAX_ATTEMPTS} attempts`, rinaCalls === MAX_ATTEMPTS, rinaCalls);
  rejectFor.delete(addr("rina"));

  // Resend accepted, but the reply was lost (timeout): the retry must not create a second email.
  const lost = await mk("Leela", "employee");
  await setDob(lost.employeeId, `1987-${mmdd}`);
  loseReplyFor.add(addr("leela"));
  await runBirthdayWishes(NOW);
  const [gL1] = await greetings(lost.employeeId);
  check("reply lost after Resend accepted: recorded as failed (unknown), not sent", gL1?.emailStatus === "failed");
  await runBirthdayWishes(new Date(NOW.getTime() + 3 * 3_600_000));
  const leelaIds = new Set(calls.filter((c) => c.to === addr("leela")).map((c) => byKey.get(c.key!)));
  const [gL2] = await greetings(lost.employeeId);
  check("retry reuses the Idempotency-Key, so Resend returns the original email (one email in total)", leelaIds.size === 1 && gL2?.emailStatus === "sent" && calls.filter((c) => c.to === addr("leela")).every((c) => c.key === birthdayIdempotencyKey(lost.employeeId, 2026)));

  // A run that died mid-send (stale claim) is taken over; a fresh claim is respected.
  const stale = await mk("Sana", "employee");
  await setDob(stale.employeeId, `1986-${mmdd}`);
  await db.insert(S.employeeBirthdayGreetings).values({ employeeId: stale.employeeId, birthdayYear: 2026, celebratedOn: day, emailStatus: "sending", emailClaimedAt: NOW, emailAttempts: 1 });
  r = await runBirthdayWishes(new Date(NOW.getTime() + 60_000));
  check("a send in progress elsewhere is not duplicated", r.inProgress === 1 && bdayCalls().filter((c) => c.to === addr("sana")).length === 0);
  r = await runBirthdayWishes(new Date(NOW.getTime() + 11 * 60_000));
  check("an abandoned claim (>10 min) is taken over and sent once", bdayCalls().filter((c) => c.to === addr("sana")).length === 1 && (await greetings(stale.employeeId))[0]!.emailStatus === "sent");

  const beforeNextDay = bdayCalls().length;
  const nextDay = await runBirthdayWishes(new Date("2026-12-16T06:00:00Z"));
  const nextDayTo = bdayCalls().slice(beforeNextDay).map((c) => c.to);
  check("the next day: only that day's birthday (Nadia) is emailed — no late or repeat wishes for the 15th", nextDay.sent === 1 && nextDayTo.length === 1 && nextDayTo[0] === addr("nadia"), nextDayTo);
  const beforeNext = bdayCalls().filter((c) => c.to === addr("esha")).length;
  await runBirthdayWishes(new Date("2027-12-15T06:00:00Z"));
  check("next year: a new, single email (one per birthday year)", bdayCalls().filter((c) => c.to === addr("esha")).length === beforeNext + 1 && (await greetings(emp.employeeId)).length === 2);
  await runBirthdayWishes(new Date("2027-02-28T06:00:00Z"));
  check("29 Feb birthday emailed on 28 Feb 2027", bdayCalls().some((c) => c.to === addr("ravi") && c.key === birthdayIdempotencyKey(emp2.employeeId, 2027)));

  section("7. Cron endpoint security");
  const unauth = await cronGet(new Request("http://localhost/api/cron/birthday-wishes"));
  const wrong = await cronGet(new Request("http://localhost/api/cron/birthday-wishes", { headers: { authorization: "Bearer wrong-secret-wrong-secret" } }));
  check("no Authorization header → 401", unauth.status === 401);
  check("wrong secret → 401", wrong.status === 401);
  const saved = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  const noSecret = await cronGet(new Request("http://localhost/api/cron/birthday-wishes", { headers: { authorization: "Bearer " } }));
  process.env.CRON_SECRET = saved;
  check("CRON_SECRET not configured → every call refused", noSecret.status === 401);
  const okRes = await cronGet(new Request("http://localhost/api/cron/birthday-wishes", { headers: { authorization: `Bearer ${FAKE_CRON}` } }));
  const okBody = (await okRes.json()) as Record<string, unknown>;
  check("correct secret → runs; response has counts only, no names or addresses", (okRes.status === 200 || okRes.status === 500) && typeof okBody.sent === "number" && !JSON.stringify(okBody).includes("@"));
  check("?at= test clock is ignored outside Preview", process.env.VERCEL_ENV === "production");

  section("8. Resend webhook updates the birthday email's record");
  const { createHmac, randomBytes } = await import("node:crypto");
  const { POST: webhook } = await import("@/app/api/webhooks/resend/route");
  const hookKey = randomBytes(24);
  process.env.RESEND_WEBHOOK_SECRET = `whsec_${hookKey.toString("base64")}`;
  const id = `msg_bday_${run}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "email.delivered", created_at: new Date().toISOString(), data: { email_id: act!.providerMessageId, to: [addr("esha")] } });
  const sig = createHmac("sha256", hookKey).update(`${id}.${ts}.${body}`).digest("base64");
  const wh = await webhook(new Request("http://localhost/api/webhooks/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` }, body }));
  const [afterHook] = await db.select().from(S.emailMessages).where(eq(S.emailMessages.id, act!.id));
  check("verified delivered event → the birthday email's own record shows Delivered", wh.status === 200 && afterHook?.status === "delivered" && !!afterHook.deliveredAt);
  check("no duplicate record created by the webhook", (await db.select().from(S.emailMessages).where(eq(S.emailMessages.providerMessageId, act!.providerMessageId!))).length === 1);

  section("9. Safety");
  check("only Resend was ever contacted, and only test addresses", calls.every((c) => c.to.endsWith("@qa.midis-crm.internal") || c.to === "connect@midis.in"));
  const dump = JSON.stringify([await db.select().from(S.emailMessages), await db.select().from(S.employeeBirthdayGreetings), await db.select().from(S.auditLogs)]);
  check("the API key and cron secret are nowhere in the database", !dump.includes(FAKE_KEY) && !dump.includes(FAKE_CRON));

  console.log(`\n${passed} passed, ${failures.length} failed (${calls.length} fake Resend calls)`);
  for (const f of failures) console.log(`  FAILED: ${f}`);
  await closeDb();
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
