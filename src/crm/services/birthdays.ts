import "server-only";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/crm/db";
import { departments, designations, employeeBirthdayGreetings, employees } from "@/crm/db/schema";
import { ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { canManageBirthdays } from "@/crm/auth/feature-roles";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import { isIsoDate } from "@/crm/lib/params";
import { addDays, formatBirthday, nextAnniversary, parseISODate, todayIn, zonedDate, type ISODate } from "@/crm/lib/time";
import { getCompany } from "./company";
import { notify } from "./notifications";

/**
 * Birthdays: Super Admin and HR only (crm/auth/feature-roles.ts), enforced
 * here on every read and write.
 *
 * The date of birth is the existing employees.date_of_birth column (a real
 * `date`). Lists show it as "DD MMMM"; no age is ever calculated or shown.
 * A 29 February birthday is celebrated on 28 February in non-leap years
 * (nextAnniversary in crm/lib/time.ts — the rule the dashboard and calendar
 * already use).
 */

/** Employment statuses that count as current staff (the same set the dashboard and reminders use). */
export const CURRENT_STATUSES = ["probation", "active", "notice"] as const;
/** "Upcoming" means the next 30 days, after today. */
export const UPCOMING_DAYS = 30;

function assertBirthdayManager(viewer: Viewer) {
  if (!canManageBirthdays(viewer)) throw new ForbiddenError("Only HR or a Super Admin can manage birthdays.");
}

export type BirthdayRow = {
  id: string;
  employeeCode: string;
  name: string;
  photoFileId: string | null;
  department: string | null;
  designation: string | null;
  /** The stored date (shown only in the edit form, to the people who may edit it). */
  dateOfBirth: ISODate | null;
  /** "05 March" */
  birthday: string;
  /** "03-05" — for sorting by calendar position. */
  monthDay: string | null;
  nextDate: ISODate | null;
  daysUntil: number | null;
};

export type BirthdayView = "today" | "upcoming" | "all" | "missing";
export type BirthdaySort = "next" | "name" | "month" | "department" | "code";

const daysFrom = (from: ISODate, to: ISODate) => Math.round((parseISODate(to).getTime() - parseISODate(from).getTime()) / 86_400_000);

export async function birthdayOverview(viewer: Viewer, filters: { q?: string; view?: BirthdayView; sort?: BirthdaySort } = {}) {
  assertBirthdayManager(viewer);
  const company = await getCompany();
  const today = todayIn(company.timezone);
  const people = await db
    .select({
      id: employees.id,
      employeeCode: employees.employeeCode,
      firstName: employees.firstName,
      lastName: employees.lastName,
      photoFileId: employees.photoFileId,
      dateOfBirth: employees.dateOfBirth,
      department: departments.name,
      designation: designations.title,
    })
    .from(employees)
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .leftJoin(designations, eq(designations.id, employees.designationId))
    .where(inArray(employees.employmentStatus, [...CURRENT_STATUSES]))
    .orderBy(asc(employees.firstName), asc(employees.lastName));

  const all: BirthdayRow[] = people.map((p) => {
    const next = p.dateOfBirth ? nextAnniversary(p.dateOfBirth, today).date : null;
    return {
      id: p.id,
      employeeCode: p.employeeCode,
      name: `${p.firstName} ${p.lastName}`.trim(),
      photoFileId: p.photoFileId,
      department: p.department,
      designation: p.designation,
      dateOfBirth: p.dateOfBirth,
      birthday: formatBirthday(p.dateOfBirth),
      monthDay: p.dateOfBirth ? p.dateOfBirth.slice(5) : null,
      nextDate: next,
      daysUntil: next ? daysFrom(today, next) : null,
    };
  });

  const horizon = addDays(today, UPCOMING_DAYS);
  const counts = {
    today: all.filter((r) => r.nextDate === today).length,
    upcoming: all.filter((r) => r.nextDate && r.nextDate > today && r.nextDate <= horizon).length,
    recorded: all.filter((r) => r.dateOfBirth).length,
    missing: all.filter((r) => !r.dateOfBirth).length,
    total: all.length,
  };

  const view = filters.view ?? "upcoming";
  const q = filters.q?.trim().toLowerCase();
  let rows = all.filter((r) => {
    if (view === "today" && r.nextDate !== today) return false;
    if (view === "upcoming" && !(r.nextDate && r.nextDate > today && r.nextDate <= horizon)) return false;
    if (view === "missing" && r.dateOfBirth) return false;
    if (q && !`${r.name} ${r.employeeCode} ${r.department ?? ""} ${r.designation ?? ""}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const byName = (a: BirthdayRow, b: BirthdayRow) => a.name.localeCompare(b.name);
  const nullsLast = <T,>(a: T | null, b: T | null, cmp: (x: T, y: T) => number) => (a === null ? (b === null ? 0 : 1) : b === null ? -1 : cmp(a, b));
  const sort = filters.sort ?? "next";
  rows = [...rows].sort((a, b) => {
    switch (sort) {
      case "name":
        return byName(a, b);
      case "code":
        return a.employeeCode.localeCompare(b.employeeCode, undefined, { numeric: true });
      case "department":
        return nullsLast(a.department, b.department, (x, y) => x.localeCompare(y)) || byName(a, b);
      case "month":
        return nullsLast(a.monthDay, b.monthDay, (x, y) => x.localeCompare(y)) || byName(a, b);
      default:
        return nullsLast(a.daysUntil, b.daysUntil, (x, y) => x - y) || byName(a, b);
    }
  });
  return { today, rows, counts, view, sort };
}

/** Earliest plausible year, and the minimum age at which someone can be on the payroll. */
const MIN_YEAR = 1920;
const MIN_AGE_YEARS = 14;

export const birthdaySchema = z.object({
  employeeId: z.uuid({ error: "Choose an employee." }),
  dateOfBirth: z.string({ error: "Enter the date of birth." }).refine(isIsoDate, "Enter a valid date."),
});

/** Validates a date of birth against today in the company timezone. Throws a user-facing AppError. */
export function assertPlausibleBirthDate(dateOfBirth: string, today: ISODate) {
  if (!isIsoDate(dateOfBirth)) throw new AppError("Enter a valid date.");
  if (dateOfBirth > today) throw new AppError("The date of birth can't be in the future.");
  if (Number(dateOfBirth.slice(0, 4)) < MIN_YEAR) throw new AppError(`Enter a year from ${MIN_YEAR} onwards.`);
  const latest = `${Number(today.slice(0, 4)) - MIN_AGE_YEARS}${today.slice(4)}`;
  if (dateOfBirth > latest) throw new AppError("That date is too recent for an employee's date of birth. Check the year.");
}

/**
 * Adds or corrects an employee's date of birth (Super Admin or HR). The
 * previous and new values are recorded in the audit log, and the employee is
 * told in the portal. No email is sent.
 */
export async function setBirthday(viewer: Viewer, input: { employeeId: string; dateOfBirth: string }) {
  assertBirthdayManager(viewer);
  const company = await getCompany();
  assertPlausibleBirthDate(input.dateOfBirth, todayIn(company.timezone));
  const result = await db.transaction(async (tx) => {
    const [emp] = await tx
      .select({ id: employees.id, userId: employees.userId, employeeCode: employees.employeeCode, firstName: employees.firstName, lastName: employees.lastName, dateOfBirth: employees.dateOfBirth, employmentStatus: employees.employmentStatus })
      .from(employees)
      .where(eq(employees.id, input.employeeId))
      .for("update");
    if (!emp) throw new AppError("Employee not found.");
    if (emp.employmentStatus === "exited") throw new AppError("This employee has left; their record can't be changed here.");
    if (emp.dateOfBirth === input.dateOfBirth) return { changed: false as const, emp };
    await tx.update(employees).set({ dateOfBirth: input.dateOfBirth }).where(eq(employees.id, emp.id));
    const name = `${emp.firstName} ${emp.lastName}`.trim();
    await audit(
      {
        actorUserId: viewer.userId,
        action: emp.dateOfBirth ? "employee.birthday_correct" : "employee.birthday_add",
        entityType: "employee",
        entityId: emp.id,
        summary: `${emp.dateOfBirth ? "Corrected" : "Added"} the date of birth of ${name} (${emp.employeeCode})`,
        metadata: { employeeCode: emp.employeeCode, employeeName: name, before: emp.dateOfBirth, after: input.dateOfBirth },
      },
      tx,
    );
    return { changed: true as const, emp };
  });
  if (result.changed && result.emp.userId && result.emp.userId !== viewer.userId) {
    await notify([result.emp.userId], { type: "profile_updated", title: "HR updated your date of birth", link: "/crm/profile" });
  }
  return { changed: result.changed, added: result.changed && !result.emp.dateOfBirth };
}

/* -------------------------------------------------- the birthday popup */

/**
 * Whether the signed-in employee should see the birthday greeting now:
 * today (company timezone) is their birthday and they haven't dismissed this
 * year's greeting on any device. Only ever about the viewer themselves.
 */
export async function getBirthdayGreeting(viewer: Viewer, now = new Date()): Promise<{ firstName: string; year: number } | null> {
  const emp = viewer.employee;
  if (!emp) return null;
  const row = await db.query.employees.findFirst({ where: eq(employees.id, emp.id), columns: { dateOfBirth: true, firstName: true, employmentStatus: true } });
  if (!row?.dateOfBirth || row.employmentStatus === "exited") return null;
  const company = await getCompany();
  const today = zonedDate(now, company.timezone);
  if (nextAnniversary(row.dateOfBirth, today).date !== today) return null;
  const year = Number(today.slice(0, 4));
  const greeting = await db.query.employeeBirthdayGreetings.findFirst({
    where: and(eq(employeeBirthdayGreetings.employeeId, emp.id), eq(employeeBirthdayGreetings.birthdayYear, year)),
    columns: { popupDismissedAt: true },
  });
  if (greeting?.popupDismissedAt) return null;
  return { firstName: row.firstName, year };
}

/**
 * Records that the greeting was shown (first time only) or dismissed (first
 * time only). Re-checks on the server that today really is the viewer's
 * birthday, so the endpoint can't be used to write arbitrary rows. Returns
 * whether the greeting should still be on screen.
 */
export async function recordBirthdayPopup(viewer: Viewer, event: "shown" | "dismissed", now = new Date()): Promise<{ show: boolean }> {
  const greeting = await getBirthdayGreeting(viewer, now);
  if (!greeting || !viewer.employee) return { show: false };
  const company = await getCompany();
  const today = zonedDate(now, company.timezone);
  const column = event === "shown" ? employeeBirthdayGreetings.popupFirstShownAt : employeeBirthdayGreetings.popupDismissedAt;
  await db
    .insert(employeeBirthdayGreetings)
    .values({ employeeId: viewer.employee.id, birthdayYear: greeting.year, celebratedOn: today, ...(event === "shown" ? { popupFirstShownAt: now } : { popupDismissedAt: now, popupFirstShownAt: now }) })
    .onConflictDoUpdate({
      target: [employeeBirthdayGreetings.employeeId, employeeBirthdayGreetings.birthdayYear],
      // coalesce keeps the first value: a second tab or device never moves it.
      set: event === "shown" ? { popupFirstShownAt: sql`coalesce(${column}, ${now.toISOString()}::timestamptz)` } : { popupDismissedAt: sql`coalesce(${column}, ${now.toISOString()}::timestamptz)`, popupFirstShownAt: sql`coalesce(${employeeBirthdayGreetings.popupFirstShownAt}, ${now.toISOString()}::timestamptz)` },
    });
  return { show: event === "shown" };
}
