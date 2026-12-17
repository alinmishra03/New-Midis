import "server-only";
import { and, eq, gte, lte, notInArray } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/crm/db";
import { companySettings, employees, holidays, workSchedules } from "@/crm/db/schema";
import type { ISODate } from "@/crm/lib/time";

/** Company settings, memoised per request. */
export const getCompany = cache(async () => {
  const row = await db.query.companySettings.findFirst({ where: eq(companySettings.id, 1) });
  if (!row) throw new Error("Company settings are missing. Run `npm run db:seed`.");
  return row;
});

export type Schedule = typeof workSchedules.$inferSelect;

export const getDefaultSchedule = cache(async (): Promise<Schedule> => {
  const row =
    (await db.query.workSchedules.findFirst({ where: eq(workSchedules.isDefault, true) })) ??
    (await db.query.workSchedules.findFirst());
  if (!row) throw new Error("No work schedule is configured. Run `npm run db:seed`.");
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

/**
 * Active holidays that apply to Midis staff in a range: company days off and
 * the optional or restricted holidays an employee may choose. Government
 * reference and bank holidays are kept for information on the Holidays page
 * only and are never returned here, nor are deactivated holidays.
 */
export const getHolidaysBetween = cache(async (from: ISODate, to: ISODate) => {
  return db
    .select()
    .from(holidays)
    .where(and(gte(holidays.date, from), lte(holidays.date, to), eq(holidays.isActive, true), notInArray(holidays.classification, ["government_reference", "bank"])))
    .orderBy(holidays.date, holidays.type, holidays.name);
});

/**
 * Company day-off dates in a range, as a Set for quick lookup. Attendance,
 * leave counts, payroll and reports all take their non-working days from
 * here. Only an active Mandatory Company or Company Special holiday counts;
 * optional, restricted, government reference, bank and deactivated holidays
 * are never included.
 */
export async function publicHolidaySet(from: ISODate, to: ISODate): Promise<Set<string>> {
  const rows = await getHolidaysBetween(from, to);
  return new Set(rows.filter((h) => h.type === "public" && (h.classification === "mandatory_company" || h.classification === "company_special")).map((h) => h.date));
}
