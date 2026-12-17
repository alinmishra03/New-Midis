import "server-only";
import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { holidays, users } from "@/crm/db/schema";
import { assertCan, can, type Viewer } from "@/crm/auth/dal";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import {
  ALL_LOCATIONS,
  HOLIDAY_CATEGORY_LABEL,
  isRealDate,
  normalizeHolidayName,
  publishedCalendar,
  weekdayName,
  type HolidayCategory,
} from "@/crm/lib/holiday-calendar";
import type { ISODate } from "@/crm/lib/time";
import { notify } from "./notifications";

/**
 * The holiday calendar.
 *
 * - Everyone signed in may read it. Changing it needs `calendar.manage`
 *   (HR and Super Admin by default), checked here next to the data.
 * - A "public" holiday is a mandatory day off; an "optional" one is a
 *   restricted holiday and changes no calculation (crm/services/company.ts).
 * - Every change is written to the audit log with the previous and new values.
 */

export type Holiday = typeof holidays.$inferSelect;

export type HolidayInput = {
  date: ISODate;
  name: string;
  type: "public" | "optional";
  category: HolidayCategory;
  location: string;
  description: string | null;
  source: string | null;
  dateTentative: boolean;
  isActive: boolean;
};

export const MIN_HOLIDAY_YEAR = 2000;
export const MAX_HOLIDAY_YEAR = 2100;

export const canManageHolidays = (viewer: Viewer) => can(viewer, "calendar.manage");

/** Holidays of one calendar year. Deactivated ones are returned only to people who manage the calendar. */
export async function listHolidays(viewer: Viewer, year: number): Promise<Holiday[]> {
  const conds = [gte(holidays.date, `${year}-01-01`), lte(holidays.date, `${year}-12-31`)];
  if (!canManageHolidays(viewer)) conds.push(eq(holidays.isActive, true));
  return db.select().from(holidays).where(and(...conds)).orderBy(asc(holidays.date), asc(holidays.type), asc(holidays.name));
}

/** Calendar years that have at least one holiday the viewer may see. */
export async function holidayYears(viewer: Viewer): Promise<number[]> {
  const rows = await db
    .selectDistinct({ year: sql<number>`extract(year from ${holidays.date})::int` })
    .from(holidays)
    .where(canManageHolidays(viewer) ? undefined : eq(holidays.isActive, true));
  return rows.map((r) => Number(r.year)).sort((a, b) => a - b);
}

function clean(input: HolidayInput): HolidayInput {
  const name = input.name.trim().replace(/\s+/g, " ");
  const location = input.location.trim().replace(/\s+/g, " ") || ALL_LOCATIONS;
  if (name.length < 2 || name.length > 120) throw new AppError("Give the holiday a name of 2 to 120 characters.");
  if (location.length > 80) throw new AppError("The location is too long.");
  if (!isRealDate(input.date)) throw new AppError("That date does not exist.");
  const year = Number(input.date.slice(0, 4));
  if (year < MIN_HOLIDAY_YEAR || year > MAX_HOLIDAY_YEAR) throw new AppError(`Choose a date between ${MIN_HOLIDAY_YEAR} and ${MAX_HOLIDAY_YEAR}.`);
  if (!(input.category in HOLIDAY_CATEGORY_LABEL)) throw new AppError("Choose a holiday category.");
  if (input.type !== "public" && input.type !== "optional") throw new AppError("Choose mandatory or optional.");
  if (input.category === "optional" && input.type === "public") throw new AppError("An Optional Holiday cannot be mandatory. Choose another category to make it a mandatory holiday.");
  return { ...input, name, location, description: input.description?.trim() || null, source: input.source?.trim() || null };
}

/** The same observance must not be entered twice for a date and location (names are compared loosely). */
async function assertNoDuplicate(input: HolidayInput, exceptId?: string) {
  const sameDay = await db
    .select({ id: holidays.id, name: holidays.name, location: holidays.location })
    .from(holidays)
    .where(and(eq(holidays.date, input.date), exceptId ? ne(holidays.id, exceptId) : undefined));
  const key = normalizeHolidayName(input.name);
  const clash = sameDay.find((h) => normalizeHolidayName(h.name) === key && (h.location === input.location || h.location === ALL_LOCATIONS || input.location === ALL_LOCATIONS));
  if (clash) throw new AppError(`“${clash.name}” is already in the calendar on that date.`);
}

const snapshot = (h: Holiday | HolidayInput) => ({
  date: h.date,
  weekday: weekdayName(h.date),
  name: h.name,
  type: h.type,
  category: h.category,
  location: h.location,
  isActive: h.isActive,
  dateTentative: h.dateTentative,
  source: h.source,
});

export async function createHoliday(viewer: Viewer, raw: HolidayInput): Promise<Holiday> {
  assertCan(viewer, "calendar.manage");
  const input = clean(raw);
  await assertNoDuplicate(input);
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(holidays).values({ ...input, createdById: viewer.userId, updatedById: viewer.userId }).onConflictDoNothing().returning();
    if (!row) throw new AppError("That holiday already exists on that date.");
    await audit({ actorUserId: viewer.userId, action: "holiday.create", entityType: "holiday", entityId: row.id, summary: `Added ${input.type === "public" ? "mandatory" : "optional"} holiday ${input.name} on ${input.date}`, metadata: { after: snapshot(row) } }, tx);
    return row;
  });
}

export async function updateHoliday(viewer: Viewer, id: string, raw: HolidayInput): Promise<{ changed: string[] }> {
  assertCan(viewer, "calendar.manage");
  const input = clean(raw);
  const before = await db.query.holidays.findFirst({ where: eq(holidays.id, id) });
  if (!before) throw new AppError("Holiday not found.");
  await assertNoDuplicate(input, id);
  const was = snapshot(before);
  const now = snapshot(input);
  const changed = (Object.keys(now) as (keyof typeof now)[]).filter((k) => was[k] !== now[k]) as string[];
  if ((before.description ?? null) !== input.description) changed.push("description");
  if (!changed.length) return { changed };
  await db.transaction(async (tx) => {
    await tx.update(holidays).set({ ...input, updatedById: viewer.userId }).where(eq(holidays.id, id));
    const parts: string[] = [];
    if (was.date !== now.date) parts.push(`date ${was.date} → ${now.date}`);
    if (was.category !== now.category) parts.push(`category ${was.category} → ${now.category}`);
    if (was.type !== now.type) parts.push(now.type === "public" ? "optional → mandatory" : "mandatory → optional");
    if (was.isActive !== now.isActive) parts.push(now.isActive ? "activated" : "deactivated");
    await audit({ actorUserId: viewer.userId, action: "holiday.update", entityType: "holiday", entityId: id, summary: `Edited holiday ${input.name}${parts.length ? ` (${parts.join("; ")})` : ""}`, metadata: { before: was, after: now, changed } }, tx);
  });
  return { changed };
}

export async function setHolidayActive(viewer: Viewer, id: string, isActive: boolean) {
  assertCan(viewer, "calendar.manage");
  const before = await db.query.holidays.findFirst({ where: eq(holidays.id, id) });
  if (!before) throw new AppError("Holiday not found.");
  if (before.isActive === isActive) return;
  await db.transaction(async (tx) => {
    await tx.update(holidays).set({ isActive, updatedById: viewer.userId }).where(eq(holidays.id, id));
    await audit({ actorUserId: viewer.userId, action: isActive ? "holiday.activate" : "holiday.deactivate", entityType: "holiday", entityId: id, summary: `${isActive ? "Activated" : "Deactivated"} holiday ${before.name} (${before.date})`, metadata: { before: { isActive: before.isActive }, after: { isActive } } }, tx);
  });
}

export async function removeHoliday(viewer: Viewer, id: string) {
  assertCan(viewer, "calendar.manage");
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(holidays).where(eq(holidays.id, id)).returning();
    if (!row) throw new AppError("Holiday not found.");
    await audit({ actorUserId: viewer.userId, action: "holiday.delete", entityType: "holiday", entityId: id, summary: `Removed holiday ${row.name} (${row.date})`, metadata: { before: snapshot(row) } }, tx);
  });
}

/**
 * Adds a published calendar (e.g. Government of Punjab 2027). Safe to run
 * again: a holiday already in the calendar on that date, under the same or a
 * known alternative name, is left exactly as it is. Staff get one in-app
 * notification the first time anything is added; no email is sent.
 */
export async function importPublishedCalendar(viewer: Viewer, key: string): Promise<{ added: number; skipped: number }> {
  assertCan(viewer, "calendar.manage");
  const cal = publishedCalendar(key);
  if (!cal) throw new AppError("That calendar is not available.");
  const result = await db.transaction(async (tx) => {
    const existing = await tx.select().from(holidays).where(and(gte(holidays.date, `${cal.year}-01-01`), lte(holidays.date, `${cal.year}-12-31`)));
    const taken = new Set(existing.map((h) => `${h.date}|${normalizeHolidayName(h.name)}`));
    const fresh = cal.entries.filter((e) => ![e.name, ...(e.aliases ?? [])].some((n) => taken.has(`${e.date}|${normalizeHolidayName(n)}`)));
    if (fresh.length) {
      await tx
        .insert(holidays)
        .values(fresh.map((e) => ({ date: e.date, name: e.name, type: e.type, category: e.category, location: cal.location, description: e.description ?? null, source: cal.source, dateTentative: !!e.tentative, isActive: true, createdById: viewer.userId, updatedById: viewer.userId })))
        .onConflictDoNothing();
    }
    await audit(
      {
        actorUserId: viewer.userId,
        action: "holiday.import",
        entityType: "holiday_calendar",
        summary: `Imported ${cal.title}: ${fresh.length} added, ${cal.entries.length - fresh.length} already present`,
        metadata: { calendar: cal.key, source: cal.source, added: fresh.map((e) => ({ date: e.date, name: e.name, type: e.type })), skipped: cal.entries.length - fresh.length },
      },
      tx,
    );
    return { added: fresh.length, skipped: cal.entries.length - fresh.length };
  });
  if (result.added > 0) {
    const active = await db.select({ id: users.id }).from(users).where(eq(users.status, "active"));
    await notify(
      active.map((u) => u.id).filter((u) => u !== viewer.userId),
      { type: "holiday_calendar", title: `Holiday calendar ${cal.year} published`, body: "See the mandatory and optional holidays for the year.", link: `/crm/holidays?year=${cal.year}`, dedupeKey: `holiday-calendar:${cal.key}` },
    );
  }
  return result;
}

/**
 * Starts a new year from an earlier one. Nothing copied takes effect: every
 * copy is inactive and marked "date to be confirmed", because festival dates
 * move each year. Someone must check each date and activate it.
 */
export async function copyHolidayYear(viewer: Viewer, fromYear: number, toYear: number): Promise<{ added: number; skipped: number }> {
  assertCan(viewer, "calendar.manage");
  if (!Number.isInteger(fromYear) || !Number.isInteger(toYear) || toYear < MIN_HOLIDAY_YEAR || toYear > MAX_HOLIDAY_YEAR) throw new AppError("Choose a valid year.");
  if (fromYear === toYear) throw new AppError("Choose a different year to copy from.");
  return db.transaction(async (tx) => {
    const src = await tx.select().from(holidays).where(and(gte(holidays.date, `${fromYear}-01-01`), lte(holidays.date, `${fromYear}-12-31`), eq(holidays.isActive, true)));
    if (!src.length) throw new AppError(`There are no holidays in ${fromYear} to copy.`);
    const dst = await tx.select().from(holidays).where(and(gte(holidays.date, `${toYear}-01-01`), lte(holidays.date, `${toYear}-12-31`)));
    // A holiday of the same name anywhere in the target year is treated as already handled.
    const names = new Set(dst.map((h) => normalizeHolidayName(h.name)));
    const fresh = src
      .map((h) => ({ h, date: `${toYear}${h.date.slice(4)}` }))
      .filter(({ h, date }) => isRealDate(date) && !names.has(normalizeHolidayName(h.name)));
    if (fresh.length) {
      await tx
        .insert(holidays)
        .values(fresh.map(({ h, date }) => ({ date, name: h.name, type: h.type, category: h.category, location: h.location, description: h.description, source: `Copied from ${fromYear}. Date not yet confirmed for ${toYear}.`, dateTentative: true, isActive: false, createdById: viewer.userId, updatedById: viewer.userId })))
        .onConflictDoNothing();
    }
    await audit({ actorUserId: viewer.userId, action: "holiday.copy_year", entityType: "holiday_calendar", summary: `Copied ${fresh.length} holidays from ${fromYear} to ${toYear} as inactive drafts`, metadata: { fromYear, toYear, added: fresh.length, skipped: src.length - fresh.length } }, tx);
    return { added: fresh.length, skipped: src.length - fresh.length };
  });
}
