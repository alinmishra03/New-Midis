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
  const payslipsBefore = (await db.select().from(S.payslips)).length;
  const runsBefore = (await db.select().from(S.payrollRuns)).length;
  const year2026Before = await dump(year(2026));
  const input = (over: Partial<HolidayInput>): HolidayInput => ({ date: "2029-06-06", name: "Test Holiday", classification: "mandatory_company", category: "company", location: "Punjab", sector: HC.COMPANY_SECTOR, description: null, sourceAuthority: null, source: null, dateTentative: false, isActive: true, ...over });
  const ALL = [...HC.IMPORT_GROUPS];

  /* ================================================================== */
  section("1. Published 2027 lists");
  const cat = HC.holidayCatalogue(2027)!;
  const L = cat.lists;
  const count = (k: keyof typeof L) => L[k].entries.length;
  check("Punjab: 32 gazetted holidays", count("punjab_gazetted") === 32, count("punjab_gazetted"));
  check("Punjab: 27 restricted occasions over 29 dates", count("punjab_restricted") === 29 && new Set(L.punjab_restricted.entries.map((e) => e.name)).size === 27);
  check("Central: 17 holidays for offices in Punjab (14 compulsory + 3 chosen)", count("central_gazetted") === 17 && L.central_gazetted.entries.filter((e) => e.confirm).length === 3, count("central_gazetted"));
  check("Central: 32 restricted holidays (Annexure II)", count("central_restricted") === 32, count("central_restricted"));
  check("National: Republic Day, Independence Day, Gandhi Jayanti", count("national") === 3 && L.national.entries.map((e) => e.date).join() === "2027-01-26,2027-08-15,2027-10-02");
  check("Bank: 16 holidays under the Negotiable Instruments Act, including 1 April account closing", count("bank") === 16 && L.bank.entries.some((e) => e.date === "2027-04-01"));
  const entries = HC.HOLIDAY_LISTS.flatMap((k) => L[k].entries.map((e) => ({ ...e, list: k })));
  check("every date is a real 2027 date", entries.every((e) => HC.isRealDate(e.date) && e.date.startsWith("2027-")));
  const wrongDay = entries.filter((e) => HC.weekdayName(e.date) !== e.weekday).map((e) => `${e.list} ${e.date} ${e.name}`);
  check("every date falls on the weekday printed in its source", wrongDay.length === 0, wrongDay);
  check("weekday helper agrees with the CRM's own weekday function", entries.every((e) => HC.WEEKDAYS[isoWeekday(e.date) - 1] === e.weekday));
  check("no list names an occasion twice on a date", HC.HOLIDAY_LISTS.every((k) => new Set(L[k].entries.map((e) => `${e.date}|${HC.normalizeHolidayName(e.name)}`)).size === L[k].entries.length));
  check("source references are recorded", L.punjab_gazetted.reference.includes("06/03/2026-2PP3/551") && L.punjab_gazetted.reference.includes("15.10.2026") && L.central_gazetted.reference.includes("12/2/2023-JCA") && L.central_gazetted.reference.includes("16.07.2026") && L.bank.reference.includes("06/03/2026-2PP3/556"));
  check("Raksha Bandhan is not in the Punjab lists (not a holiday there); it is a central restricted holiday", !L.punjab_gazetted.entries.concat(L.punjab_restricted.entries).some((e) => /raksha/i.test(e.name)) && L.central_restricted.entries.some((e) => /raksha/i.test(e.name)));

  const occ = HC.catalogueOccasions(2027);
  const gen = occ.filter((o) => o.pool === "general");
  const bnk = occ.filter((o) => o.pool === "bank");
  const find = (d: string, n: string) => gen.find((o) => o.date === d && o.name.includes(n));
  check("merged: 83 government/national occasions and 16 bank holidays, 99 rows in all", gen.length === 83 && bnk.length === 16, [gen.length, bnk.length]);
  check("merged: no occasion appears twice on a date within a schedule", new Set(occ.map((o) => `${o.pool}|${o.date}|${HC.normalizeHolidayName(o.name)}`)).size === occ.length);
  check("merged: a holiday in several lists is one row naming each list (Republic Day, Holi, Diwali)", ["national", "punjab_gazetted", "central_gazetted"].every((l) => find("2027-01-26", "Republic")!.lists.includes(l as never)) && find("2027-03-23", "Holi")!.lists.length === 2 && find("2027-10-29", "Diwali")!.lists.length === 2 && gen.filter((o) => o.date === "2027-01-26").length === 1);
  const joined: [string, number][] = [["2027-03-10", 2], ["2027-11-14", 2], ["2027-10-02", 3], ["2027-10-15", 2], ["2027-01-15", 2], ["2027-10-08", 2]];
  check("merged: differently named entries for the same occasion are joined (Id-ul-Fitr, Guru Nanak, Gandhi, Valmiki, Guru Gobind Singh, Mahanavami)", joined.every(([d, n]) => gen.some((o) => o.date === d && o.lists.length === n)), joined.map(([d]) => gen.filter((o) => o.date === d).map((o) => o.lists.length)));
  check("only the three national holidays are days off; nothing else is", occ.filter((o) => o.type === "public").length === 3 && occ.filter((o) => o.type === "public").every((o) => o.lists.includes("national") && o.classification === "mandatory_company"));
  check("every gazetted government holiday is a Government Reference Holiday, not a day off", gen.filter((o) => !o.lists.includes("national") && o.lists.some((l) => l.endsWith("gazetted"))).every((o) => o.classification === "government_reference" && o.type === "optional"));
  check("occasions only in restricted lists are Restricted Holidays", gen.filter((o) => o.lists.every((l) => l.endsWith("restricted"))).every((o) => o.classification === "restricted" && o.type === "optional") && find("2027-01-13", "Lohri")?.classification === "restricted" && find("2027-08-17", "Raksha")?.classification === "restricted");
  check("bank holidays are classified Bank Holiday, sector Banks, never a day off", bnk.every((o) => o.classification === "bank" && o.type === "optional" && o.sector === "Banks" && o.location === HC.BANK_LOCATION));
  check("sector reflects the lists (Punjab only, Central only, both, national)", find("2027-04-08", "Nabha")?.sector === "Punjab Government offices" && find("2027-08-17", "Raksha")?.sector === "Central Government offices" && find("2027-03-23", "Holi")?.sector === "Punjab and Central Government offices" && find("2027-01-26", "Republic")?.sector === "All establishments");
  const moon = gen.filter((o) => o.tentative).map((o) => o.name);
  check("the four moon-dependent dates are tentative, and only those", moon.length === 4 && ["Eid-ul-Fitr", "Eid-ul-Zuha (Bakrid)", "Muharram", "Milad-un-Nabi (Id-e-Milad)"].every((n) => moon.includes(n)) && bnk.filter((o) => o.tentative).length === 2, moon);
  check("named occasions are present: Lohri, Makar Sankranti, Vaisakhi, Gurpurab, Holi, Diwali, Dussehra, Eid, Christmas", ["Lohri", "Makar Sankranti", "Vaisakhi", "Gurpurab", "Holi", "Diwali", "Dussehra", "Eid-ul-Fitr", "Christmas"].every((n) => gen.some((o) => o.name.includes(n))));
  check("Guru Tegh Bahadur martyrdom day: 3 December in Punjab, 24 November in the central list, kept as separate dates", !!find("2027-12-03", "Tegh Bahadur") && !!find("2027-11-24", "Teg Bahadur"));
  check("every row carries an authority, a description and a source reference", occ.every((o) => o.sourceAuthority && o.description && o.source));
  const rr = occ.filter((o) => HC.occasionInGroups(o, ["regional_religious"]));
  check("the Regional and Religious selection holds only regional and religious government-list occasions", rr.length > 50 && rr.every((o) => o.pool === "general" && (o.category === "regional" || o.category === "religious")), rr.length);
  check("the Company selection holds no published dates; a year without lists has none at all", occ.filter((o) => HC.occasionInGroups(o, ["company"])).length === 0 && HC.catalogueOccasions(2028).length === 0);

  /* ================================================================== */
  section("2. Permissions");
  check("HR keeps calendar.manage by default; Finance, Manager and Employee do not have it", SYSTEM_ROLES.hr.permissions.includes("calendar.manage") && (["finance", "manager", "employee"] as const).every((k) => !SYSTEM_ROLES[k].permissions.includes("calendar.manage")));
  check("Super Admin and HR may manage holidays", H.canManageHolidays(vSa) && H.canManageHolidays(vHr));
  check("everyone sees Holidays in the sidebar", [vSa, vHr, vFin, vMgr, vEmp].every((v) => visibleNav(v.permissions, v.role.key).some((n) => n.key === "holidays")));
  const seeded = await year(2027);
  const target = seeded[0];
  check("the seeded 2027 holidays exist before the import, all Mandatory Company Holidays", seeded.length >= 3 && seeded.every((h) => h.classification === "mandatory_company" && h.type === "public"), seeded.length);
  for (const [name, v] of [["Finance", vFin], ["Manager", vMgr], ["Employee", vEmp]] as const) {
    check(`${name} cannot add a holiday`, await rejects(H.createHoliday(v, input({})), ForbiddenError));
    check(`${name} cannot edit a holiday`, await rejects(H.updateHoliday(v, target!.id, input({ name: "Changed" })), ForbiddenError));
    check(`${name} cannot approve a holiday as a company holiday`, await rejects(H.approveHolidayForCompany(v, target!.id), ForbiddenError));
    check(`${name} cannot activate or deactivate a holiday`, await rejects(H.setHolidayActive(v, target!.id, false), ForbiddenError));
    check(`${name} cannot delete a holiday`, await rejects(H.removeHoliday(v, target!.id), ForbiddenError));
    check(`${name} cannot preview or run an import`, (await rejects(H.previewHolidayImport(v, 2027, ALL), ForbiddenError)) && (await rejects(H.importHolidayLists(v, 2027, ALL), ForbiddenError)));
    check(`${name} cannot copy a year`, await rejects(H.copyHolidayYear(v, 2027, 2028), ForbiddenError));
    check(`${name} cannot use the older Calendar-page add either`, await rejects(addHoliday(v, { date: "2029-01-01", name: "X day", type: "public", description: null }), ForbiddenError));
    check(`${name} can still read the calendar`, (await H.listHolidays(v, 2027)).length === seeded.length);
  }
  check("refused attempts changed nothing", JSON.stringify(await year(2027)) === JSON.stringify(seeded) && (await year(2029)).length === 0);

  /* ================================================================== */
  section("3. Preview and import");
  const offDays = async () => [...(await publicHolidaySet("2027-01-01", "2027-12-31"))].sort().join();
  const setBefore = await offDays();
  const pv = await H.previewHolidayImport(vHr, 2027, ALL);
  check("preview of every list: 99 found, the seeded ones shown as existing, the rest new", pv.totals.found === 99 && pv.totals.existing === seeded.length && pv.totals.fresh === 99 - seeded.length, pv.totals);
  check("preview counts optional, tentative and need-confirmation rows", pv.totals.optional === pv.totals.fresh && pv.totals.mandatory === 0 && pv.totals.tentative === 6 && pv.totals.needConfirmation > 40, pv.totals);
  check("preview saved nothing", JSON.stringify(await year(2027)) === JSON.stringify(seeded));
  check("preview of the Company list alone finds nothing to import", (await H.previewHolidayImport(vHr, 2027, ["company"])).totals.found === 0);
  check("importing with no list chosen is refused", await rejects(H.importHolidayLists(vHr, 2027, []), AppError));
  check("importing a year with no published lists is refused", await rejects(H.importHolidayLists(vHr, 2031, ["punjab"]), AppError));

  const iPunjab = await H.importHolidayLists(vHr, 2027, ["punjab"]);
  let now = await year(2027);
  const added = () => now.filter((h) => !seeded.some((s) => s.id === h.id));
  check("Punjab Government import adds the gazetted holidays not already present", iPunjab.added === 32 - seeded.length && iPunjab.skipped === seeded.length && now.length === 32, iPunjab);
  check("…as Government Reference Holidays that are not days off", added().every((h) => h.classification === "government_reference" && h.type === "optional" && h.isActive && h.createdById === hr.userId));
  check("…with authority, reference, sector and location stored", added().every((h) => h.sourceAuthority?.includes("Government of Punjab") && h.source?.includes("2PP3/551") && h.location === "Punjab" && /Government offices/.test(h.sector)));
  check("no working day changed: the non-working dates of 2027 are exactly as before", (await offDays()) === setBefore);
  const iCentral = await H.importHolidayLists(vHr, 2027, ["central"]);
  now = await year(2027);
  check("Central Government import adds only what Punjab did not already cover (4), no duplicates", iCentral.added === 4 && iCentral.skipped === 13 && ["Dussehra (Mahanavami)", "Buddha Purnima", "Muharram", "Milad-un-Nabi (Id-e-Milad)"].every((n) => now.filter((h) => h.name === n).length === 1), iCentral);
  check("a holiday in both lists carries both references", now.find((h) => h.name === "Buddha Purnima")?.source?.includes("2PP3/551") === true && now.find((h) => h.name === "Buddha Purnima")?.source?.includes("12/2/2023-JCA") === true);
  const iRestricted = await H.importHolidayLists(vHr, 2027, ["restricted"]);
  now = await year(2027);
  check("Restricted import completes the 83 government and national occasions", iRestricted.added === 47 && now.length === 83, [iRestricted, now.length]);
  check("…all new rows are Restricted Holidays, optional", now.filter((h) => h.classification === "restricted").length === 47 && now.filter((h) => h.classification === "restricted").every((h) => h.type === "optional"));
  const iNational = await H.importHolidayLists(vHr, 2027, ["national", "regional_religious"]);
  check("National and Regional/Religious imports add nothing more: no second Republic Day, Independence Day, Gandhi Jayanti or Christmas", iNational.added === 0 && ["2027-01-26", "2027-08-15", "2027-10-02", "2027-12-25"].every((d) => now.filter((h) => h.date === d && h.type === "public").length === 1), iNational);
  const iBank = await H.importHolidayLists(vSa, 2027, ["bank"]);
  now = await year(2027);
  check("Bank import adds 16 separately classified rows", iBank.added === 16 && now.filter((h) => h.classification === "bank").length === 16 && now.filter((h) => h.classification === "bank").every((h) => h.type === "optional" && h.sector === "Banks" && h.source?.includes("2PP3/556")), iBank);
  check("the year holds 99 rows with no duplicate in either schedule", now.length === 99 && new Set(now.map((h) => `${h.classification === "bank"}|${h.date}|${HC.normalizeHolidayName(h.name)}`)).size === 99, now.length);
  check("pre-existing holidays were left exactly as they were", seeded.every((s) => JSON.stringify(now.find((a) => a.id === s.id)) === JSON.stringify(s)));
  check("stored weekdays match the sources for every row", occ.every((o) => now.some((h) => h.date === o.date && HC.weekdayName(h.date) === o.weekday)));
  check("tentative flag stored for the moon-dependent dates (4 government, 2 bank)", now.filter((h) => h.dateTentative).length === 6);
  check("still no working day changed after every import", (await offDays()) === setBefore);
  const again = await H.importHolidayLists(vSa, 2027, ALL);
  check("importing everything again adds nothing", again.added === 0 && again.skipped === 99 && (await year(2027)).length === 99, again);
  check("the preview now shows everything as existing", (await H.previewHolidayImport(vHr, 2027, ALL)).totals.fresh === 0);
  const notes = await db.select().from(S.notifications).where(eq(S.notifications.type, "holiday_calendar"));
  check("Finance, Manager and Employee each got exactly one in-app notification for the year", [fin, mgr, emp].every((u) => notes.filter((n) => n.userId === u.userId).length === 1), notes.length);
  check("no email or other outbound request was made", outbound.length === 0, outbound);
  check("historical 2026 records are unchanged", (await dump(year(2026))) === year2026Before);
  check("selecting 2027 shows all 99 records to every role", (await H.listHolidays(vEmp, 2027)).length === 99 && (await H.listHolidays(vFin, 2027)).length === 99 && (await H.listHolidays(vMgr, 2027)).length === 99);

  /* ================================================================== */
  section("4. Validation and duplicate prevention");
  check("same holiday on the same date is refused", await rejects(H.createHoliday(vSa, input({ date: "2027-03-23", name: "Holi" })), AppError));
  check("…also when only spelling or case differs", await rejects(H.createHoliday(vSa, input({ date: "2027-03-23", name: "  HOLI. " })), AppError));
  check("…also for another location when the existing one covers all locations", await rejects(H.createHoliday(vSa, input({ date: seeded[0]!.date, name: seeded[0]!.name, location: "Delhi" })), AppError));
  check("a second bank row for the same occasion is refused", await rejects(H.createHoliday(vSa, input({ date: "2027-03-23", name: "Holi", classification: "bank", location: HC.BANK_LOCATION })), AppError));
  check("a different observance on the same date is allowed", !!(await H.createHoliday(vSa, input({ date: "2029-06-06", name: "Founders' Day" }))) && !!(await H.createHoliday(vSa, input({ date: "2029-06-06", name: "Office Anniversary" }))));
  check("a bank holiday may sit beside a company holiday of the same name (separate schedules)", !!(await H.createHoliday(vSa, input({ date: "2029-06-06", name: "Founders' Day", classification: "bank", location: HC.BANK_LOCATION, sector: "Banks" }))));
  check("impossible date refused", await rejects(H.createHoliday(vSa, input({ date: "2029-02-30" })), AppError));
  check("year out of range refused", await rejects(H.createHoliday(vSa, input({ date: "1999-01-01" })), AppError));
  check("one-letter name refused", await rejects(H.createHoliday(vSa, input({ name: "A" })), AppError));
  check("unknown classification refused", await rejects(H.createHoliday(vSa, input({ name: "Odd", classification: "nope" as never })), AppError));
  check("Optional Holiday category cannot be a company day off", await rejects(H.createHoliday(vSa, input({ name: "Opt", category: "optional" })), AppError));
  check("editing a holiday onto another's date and name is refused", await rejects(H.updateHoliday(vSa, now.find((h) => h.name === "Lohri")!.id, input({ date: "2027-03-23", name: "Holi", classification: "restricted" })), AppError));

  /* ================================================================== */
  section("5. Company holidays, editing and the audit trail");
  const kinds: string[] = [];
  for (const c of HC.HOLIDAY_CLASSIFICATIONS) {
    const row = await H.createHoliday(vHr, input({ date: "2029-09-09", name: `Kind ${c}`, classification: c, location: c === "bank" ? HC.BANK_LOCATION : "Punjab" }));
    kinds.push(`${row.classification}:${row.type}`);
  }
  check("HR can add each classification; only Mandatory Company and Company Special are stored as days off", kinds.join() === "mandatory_company:public,company_special:public,optional_company:optional,restricted:optional,government_reference:optional,bank:optional", kinds);
  check("of the six added on one date, the staff feed shows four and the date is a day off because of the company ones only", (await publicHolidaySet("2029-09-09", "2029-09-09")).size === 1 && (await getHolidaysBetween("2029-09-09", "2029-09-09")).length === 4);
  const made = await H.createHoliday(vHr, input({ date: "2029-08-08", name: "Review Day", classification: "optional_company", category: "optional" }));
  const special = input({ date: "2029-08-09", name: "Review Day", classification: "company_special", category: "company", sector: "Midis (Mohali office)", sourceAuthority: "Midis HR", source: "HR circular 12/2029" });
  const upd = await H.updateHoliday(vSa, made.id, special);
  check("Super Admin can change date, category, classification, sector and source", ["date", "type", "category", "classification", "sector", "sourceAuthority", "source"].every((k) => upd.changed.includes(k)), upd.changed);
  check("saving identical values records no change", (await H.updateHoliday(vSa, made.id, special)).changed.length === 0);
  await H.setHolidayActive(vHr, made.id, false);
  await H.setHolidayActive(vHr, made.id, true);
  await H.removeHoliday(vSa, made.id);
  const trail = await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityId, made.id)).orderBy(S.auditLogs.createdAt);
  const meta = (a: string) => trail.find((t) => t.action === a)?.metadata as { before?: Record<string, unknown>; after?: Record<string, unknown> } | undefined;
  check("audit: create, update, deactivate, activate, delete — one entry each, with timestamps", ["holiday.create", "holiday.update", "holiday.deactivate", "holiday.activate", "holiday.delete"].every((a) => trail.filter((t) => t.action === a).length === 1) && trail.every((t) => t.createdAt instanceof Date), trail.map((t) => t.action));
  check("audit: who created and who edited", trail.find((t) => t.action === "holiday.create")?.actorUserId === hr.userId && trail.find((t) => t.action === "holiday.update")?.actorUserId === sa.userId);
  check("audit: previous and new date", meta("holiday.update")?.before?.date === "2029-08-08" && meta("holiday.update")?.after?.date === "2029-08-09");
  check("audit: previous and new classification and day-off status", meta("holiday.update")?.before?.classification === "optional_company" && meta("holiday.update")?.after?.classification === "company_special" && meta("holiday.update")?.before?.type === "optional" && meta("holiday.update")?.after?.type === "public");
  check("audit: activation state recorded", meta("holiday.deactivate")?.after?.isActive === false && meta("holiday.activate")?.after?.isActive === true);
  const imports = await db.select().from(S.auditLogs).where(eq(S.auditLogs.action, "holiday.import"));
  check("audit: every import is recorded with its lists and sources", imports.length === 6 && imports.some((a) => (a.metadata as { lists?: string[] }).lists?.join() === "punjab" && (a.metadata as { sources?: string[] }).sources?.some((s) => s.includes("2PP3/551"))), imports.length);
  check("refused attempts left no audit entry", (await db.select().from(S.auditLogs).where(and(like(S.auditLogs.action, "holiday.%"), sql`${S.auditLogs.actorUserId} in (${fin.userId}, ${mgr.userId}, ${emp.userId})`))).length === 0);

  /* ================================================================== */
  section("6. Attendance, leave counts and working days use approved company holidays only");
  const schedule = await getDefaultSchedule();
  check("default schedule is Monday–Friday (the calculations below assume it)", JSON.stringify(schedule.workingDays) === "[1,2,3,4,5]", schedule.workingDays);
  const holiRow = now.find((h) => h.name === "Holi" && h.classification === "government_reference")!;
  const gfRow = now.find((h) => h.name === "Good Friday")!;
  check("Holi (Tue 23 Mar), a government reference holiday, is an ordinary working day", await dayContext(emp.employeeId, "2027-03-23").then((c) => !c.isHoliday && c.isWorkingDay));
  check("leave 22–26 Mar 2027 counts all 5 days while Holi and Good Friday are reference only", (await countLeaveDays(emp.employeeId, "2027-03-22", "2027-03-26", "none")) === 5);
  check("leave over the Republic Day week still excludes the national holiday (25–29 Jan = 4)", (await countLeaveDays(emp.employeeId, "2027-01-25", "2027-01-29", "none")) === 4);
  check("government reference and bank holidays are not in the feed used by the dashboard, calendar and attendance", (await getHolidaysBetween("2027-01-01", "2027-12-31")).every((h) => h.classification !== "government_reference" && h.classification !== "bank"));
  check("a bank holiday cannot be approved as a company holiday", await rejects(H.approveHolidayForCompany(vHr, now.find((h) => h.classification === "bank")!.id), AppError));
  await H.approveHolidayForCompany(vHr, holiRow.id);
  await H.approveHolidayForCompany(vSa, gfRow.id);
  const holiNow = (await year(2027)).find((h) => h.id === holiRow.id)!;
  check("HR approves Holi for Midis: it becomes a Mandatory Company Holiday", holiNow.classification === "mandatory_company" && holiNow.type === "public" && holiNow.sector === HC.COMPANY_SECTOR);
  check("…and is now a holiday, not a working day", await dayContext(emp.employeeId, "2027-03-23").then((c) => c.isHoliday && !c.isWorkingDay));
  check("leave 22–26 Mar 2027 now counts 3 days (Holi and Good Friday approved)", (await countLeaveDays(emp.employeeId, "2027-03-22", "2027-03-26", "none")) === 3);
  check("approving twice is refused", await rejects(H.approveHolidayForCompany(vHr, holiRow.id), AppError));
  check("audit: the approval is recorded with before and after", (await db.select().from(S.auditLogs).where(and(eq(S.auditLogs.action, "holiday.approve"), eq(S.auditLogs.entityId, holiRow.id)))).some((a) => (a.metadata as { before?: { classification?: string } }).before?.classification === "government_reference" && a.actorUserId === hr.userId));
  check("Lohri (Wed 13 Jan, restricted) stays an ordinary working day", await dayContext(emp.employeeId, "2027-01-13").then((c) => !c.isHoliday && c.isWorkingDay));
  check("leave over a week with only restricted and reference holidays is unchanged (6–10 Sep 2027 = 5)", (await countLeaveDays(emp.employeeId, "2027-09-06", "2027-09-10", "none")) === 5);
  check("the bank-only 1 April closing changes nothing (29 Mar–2 Apr = 5)", (await countLeaveDays(emp.employeeId, "2027-03-29", "2027-04-02", "none")) === 5);

  // Past working days, so the monthly summary (which only counts up to today) can be compared.
  const pastWorkdays: string[] = [];
  for (let d = addDays(today, -1); pastWorkdays.length < 2; d = addDays(d, -1)) if (schedule.workingDays.includes(isoWeekday(d)) && !(await publicHolidaySet(d, d)).has(d)) pastWorkdays.push(d);
  const [d1, d2] = pastWorkdays as [string, string];
  const from = addDays(today, -45);
  const base = await monthSummary(emp.employeeId, from, today);
  const ref = await H.createHoliday(vHr, input({ date: d1, name: `QA Reference ${run}`, classification: "government_reference" }));
  const bk = await H.createHoliday(vHr, input({ date: d1, name: `QA Bank ${run}`, classification: "bank", location: HC.BANK_LOCATION }));
  check("a government reference and a bank holiday on a past working day change nothing in the attendance summary", JSON.stringify(await monthSummary(emp.employeeId, from, today)) === JSON.stringify(base));
  await H.removeHoliday(vSa, ref.id);
  await H.removeHoliday(vSa, bk.id);
  const mand = await H.createHoliday(vHr, input({ date: d1, name: `QA Mandatory ${run}` }));
  const withMand = await monthSummary(emp.employeeId, from, today);
  check("a mandatory company holiday on a past working day: one fewer working day and one fewer absence", withMand.workingDays === base.workingDays - 1 && withMand.absent === base.absent - 1, [base.workingDays, base.absent, withMand.workingDays, withMand.absent]);
  check("…and late count, present days and worked minutes are untouched", withMand.late === base.late && withMand.present === base.present && withMand.workedMinutes === base.workedMinutes);
  const opt = await H.createHoliday(vHr, input({ date: d2, name: `QA Optional ${run}`, classification: "optional_company", category: "optional" }));
  const withOpt = await monthSummary(emp.employeeId, from, today);
  check("an optional company holiday changes nothing in the summary", JSON.stringify(withOpt) === JSON.stringify(withMand));
  await H.updateHoliday(vSa, opt.id, input({ date: d2, name: `QA Optional ${run}`, classification: "company_special", category: "company" }));
  check("Super Admin makes it a Company Special Holiday → it now counts as a day off", (await monthSummary(emp.employeeId, from, today)).workingDays === base.workingDays - 2);
  await H.setHolidayActive(vSa, mand.id, false);
  check("a deactivated holiday stops counting", (await monthSummary(emp.employeeId, from, today)).workingDays === base.workingDays - 1 && !(await publicHolidaySet(d1, d1)).has(d1));
  check("employees do not see deactivated holidays; managers of the calendar do", !(await H.listHolidays(vEmp, Number(d1.slice(0, 4)))).some((h) => h.id === mand.id) && (await H.listHolidays(vHr, Number(d1.slice(0, 4)))).some((h) => h.id === mand.id) && !(await getHolidaysBetween(d1, d1)).some((h) => h.id === mand.id));
  await H.removeHoliday(vSa, mand.id);
  await H.removeHoliday(vSa, opt.id);
  check("after removing both, the summary is back to the starting values", JSON.stringify(await monthSummary(emp.employeeId, from, today)) === JSON.stringify(base));
  const events = await monthEvents(vEmp, "2027-01-01", "2027-01-31");
  check("Calendar page feed shows January's company and restricted holidays, not the government reference ones", events.some((e) => e.kind === "holiday" && e.title === "Republic Day") && events.some((e) => e.kind === "holiday" && e.title === "Lohri (optional)") && !events.some((e) => e.kind === "holiday" && /Gobind/.test(e.title)));
  check("leave balances were not changed by anything above", (await balances()) === balancesBefore);
  check("role permissions were not changed", (await rolePerms()) === rolePermsBefore);
  check("employee records were not changed", (await people()) === peopleBefore);
  check("attendance records were not changed", (await attendance()) === attendanceBefore);
  check("no payslip or payroll run was created", (await db.select().from(S.payslips)).length === payslipsBefore && (await db.select().from(S.payrollRuns)).length === runsBefore);

  /* ================================================================== */
  section("7. Starting a new year from an old one");
  const copy = await H.copyHolidayYear(vHr, 2027, 2028);
  const y28 = await year(2028);
  check("copying 2027 into 2028 creates drafts only: all inactive and marked tentative", copy.added > 0 && y28.length === copy.added && y28.every((h) => !h.isActive && h.dateTentative && h.source?.startsWith("Copied from 2027")), copy);
  check("only company-applicable holidays are copied; government reference and bank rows are not", y28.every((h) => h.classification !== "government_reference" && h.classification !== "bank") && y28.some((h) => h.name === "Republic Day"));
  check("the drafts affect nothing: no 2028 non-working day, invisible to employees", (await publicHolidaySet("2028-01-01", "2028-12-31")).size === 0 && (await H.listHolidays(vEmp, 2028)).length === 0 && (await H.listHolidays(vSa, 2028)).length === y28.length);
  check("copying again adds nothing", (await H.copyHolidayYear(vHr, 2027, 2028)).added === 0);
  check("copying a year onto itself is refused", await rejects(H.copyHolidayYear(vHr, 2027, 2027), AppError));
  check("the year list hides draft-only years from employees", !(await H.holidayYears(vEmp)).includes(2028) && (await H.holidayYears(vHr)).includes(2028) && (await H.holidayYears(vEmp)).includes(2027));

  section("8. The older Calendar-page add still works");
  await addHoliday(vHr, { date: "2029-11-11", name: `Legacy Add ${run}`, type: "public", description: null });
  await addHoliday(vHr, { date: "2029-11-12", name: `Legacy Optional ${run}`, type: "optional", description: null });
  const y29 = await year(2029);
  const legacy = y29.find((h) => h.name === `Legacy Add ${run}`);
  check("a holiday added the old way gets safe defaults and counts as a mandatory company holiday", legacy?.category === "company" && legacy.classification === "mandatory_company" && legacy.location === "All locations" && legacy.isActive && !legacy.dateTentative && (await publicHolidaySet("2029-11-11", "2029-11-11")).has("2029-11-11"));
  check("an optional one added the old way is an Optional Company Holiday and not a day off", y29.find((h) => h.name === `Legacy Optional ${run}`)?.classification === "optional_company" && !(await publicHolidaySet("2029-11-12", "2029-11-12")).has("2029-11-12"));
  check("historical 2026 records are still unchanged at the end", (await dump(year(2026))) === year2026Before);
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
