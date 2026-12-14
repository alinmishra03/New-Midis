import "server-only";
import { asc, eq } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/crm/db";
import { companySettings, departments, employees, holidays, leaveTypes, roles, workSchedules } from "@/crm/db/schema";
import type { ISODate } from "@/crm/lib/time";

/**
 * Short-TTL process cache for strictly shared, non-sensitive configuration and
 * reference data (company profile, default schedule, holidays, leave types).
 * Never stores employee-specific, salary, attendance or leave-request data.
 */
const SHARED_TTL_MS = 30_000;
type Entry<T> = { value: T; expiresAt: number };

let companyEntry: Entry<typeof companySettings.$inferSelect> | null = null;
let scheduleEntry: Entry<typeof workSchedules.$inferSelect> | null = null;
let holidaysEntry: Entry<(typeof holidays.$inferSelect)[]> | null = null;
let leaveTypesEntry: Entry<(typeof leaveTypes.$inferSelect)[]> | null = null;
let deptDistEntry: Entry<{ label: string; value: number; href: string }[]> | null = null;
let dirDeptsEntry: Entry<{ value: string; label: string }[]> | null = null;
let dirRolesEntry: Entry<{ value: string; label: string }[]> | null = null;

export function invalidateCompanyCache() {
  companyEntry = null;
  scheduleEntry = null;
  holidaysEntry = null;
  leaveTypesEntry = null;
  deptDistEntry = null;
  dirDeptsEntry = null;
  dirRolesEntry = null;
}

export function invalidateDepartmentStatsCache() {
  deptDistEntry = null;
  dirDeptsEntry = null;
}

export function invalidateRolesCache() {
  dirRolesEntry = null;
}

export async function cachedDepartmentStats(compute: () => Promise<{ label: string; value: number; href: string }[]>) {
  if (fresh(deptDistEntry)) return deptDistEntry.value;
  const value = await compute();
  deptDistEntry = { value, expiresAt: Date.now() + SHARED_TTL_MS };
  return value;
}

const fresh = <T>(e: Entry<T> | null): e is Entry<T> => !!e && e.expiresAt > Date.now();

/** Company settings, cached briefly and memoised per request. */
export const getCompany = cache(async () => {
  if (fresh(companyEntry)) return companyEntry.value;
  const row = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!row) throw new Error("Company settings are missing. Run `npm run db:seed`.");
  companyEntry = { value: row, expiresAt: Date.now() + SHARED_TTL_MS };
  return row;
});

export type Schedule = typeof workSchedules.$inferSelect;

export const getDefaultSchedule = cache(async (): Promise<Schedule> => {
  if (fresh(scheduleEntry)) return scheduleEntry.value;
  const row =
    (await db.query.workSchedules.findFirst({ where: eq(workSchedules.isDefault, true) })) ??
    (await db.query.workSchedules.findFirst());
  if (!row) throw new Error("No work schedule is configured. Run `npm run db:seed`.");
  scheduleEntry = { value: row, expiresAt: Date.now() + SHARED_TTL_MS };
  return row;
});

/** The schedule that applies to an employee: their own, else the company default. */
export const getScheduleForEmployee = cache(async (employeeId: string): Promise<Schedule> => {
  const emp = await db.query.employees.findFirst({ where: eq(employees.id, employeeId), columns: { workScheduleId: true } });
  if (emp?.workScheduleId) {
    const s = await db.query.workSchedules.findFirst({ where: eq(workSchedules.id, emp.workScheduleId) });
    if (s) return s;
  }
  return getDefaultSchedule();
});

const allHolidays = cache(async () => {
  if (fresh(holidaysEntry)) return holidaysEntry.value;
  const rows = await db.select().from(holidays).orderBy(holidays.date);
  holidaysEntry = { value: rows, expiresAt: Date.now() + SHARED_TTL_MS };
  return rows;
});

export const getHolidaysBetween = cache(async (from: ISODate, to: ISODate) => {
  const rows = await allHolidays();
  return rows.filter((h) => h.date >= from && h.date <= to);
});

/** Public (non-optional) holiday dates in a range, as a Set for quick lookup. */
export async function publicHolidaySet(from: ISODate, to: ISODate): Promise<Set<string>> {
  const rows = await getHolidaysBetween(from, to);
  return new Set(rows.filter((h) => h.type === "public").map((h) => h.date));
}

/** Active leave types, cached briefly as shared non-sensitive configuration. */
export const getActiveLeaveTypes = cache(async () => {
  if (fresh(leaveTypesEntry)) return leaveTypesEntry.value;
  const rows = await db.select().from(leaveTypes).where(eq(leaveTypes.isActive, true)).orderBy(asc(leaveTypes.sortOrder));
  leaveTypesEntry = { value: rows, expiresAt: Date.now() + SHARED_TTL_MS };
  return rows;
});

/** Active departments and role labels for directory filter dropdowns (non-sensitive reference data). */
export const getDirectoryFilterOptions = cache(async (includeRoles: boolean) => {
  const deptsPromise = fresh(dirDeptsEntry)
    ? Promise.resolve(dirDeptsEntry.value)
    : db
        .select({ value: departments.id, label: departments.name })
        .from(departments)
        .where(eq(departments.isActive, true))
        .orderBy(asc(departments.name))
        .then((rows) => {
          dirDeptsEntry = { value: rows, expiresAt: Date.now() + SHARED_TTL_MS };
          return rows;
        });
  const rolesPromise = !includeRoles
    ? Promise.resolve([] as { value: string; label: string }[])
    : fresh(dirRolesEntry)
      ? Promise.resolve(dirRolesEntry.value)
      : db
          .select({ value: roles.key, label: roles.name })
          .from(roles)
          .orderBy(asc(roles.name))
          .then((rows) => {
            dirRolesEntry = { value: rows, expiresAt: Date.now() + SHARED_TTL_MS };
            return rows;
          });
  const [depts, rolesList] = await Promise.all([deptsPromise, rolesPromise]);
  return { departments: depts, roles: rolesList };
});
