import "server-only";
import { and, asc, eq, gte, lte, ne, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { holidays, users } from "@/crm/db/schema";
import { assertCan, can, type Viewer } from "@/crm/auth/dal";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import {
  ALL_LOCATIONS,
  catalogueOccasions,
  classificationType,
  COMPANY_SECTOR,
  HOLIDAY_CATEGORY_LABEL,
  HOLIDAY_CLASSIFICATION_LABEL,
  IMPORT_GROUP_LABEL,
  isRealDate,
  isReferenceOnly,
  normalizeHolidayName,
  occasionInGroups,
  weekdayName,
  type HolidayCategory,
  type HolidayClassification,
  type ImportGroup,
  type Occasion,
} from "@/crm/lib/holiday-calendar";
import type { ISODate } from "@/crm/lib/time";
import { notify } from "./notifications";

/**
 * The holiday calendar.
 *
 * - Everyone signed in may read it. Changing it needs `calendar.manage`
 *   (HR and Super Admin by default), checked here next to the data.
 * - `classification` says what a holiday is to Midis. Only a Mandatory Company
 *   Holiday or a Company Special Holiday is a day off; those are stored with
 *   type "public", the one thing attendance, leave, payroll and reports read
 *   (crm/services/company.ts). Government reference, bank, restricted and
 *   optional holidays are stored as "optional" and change no calculation.
 * - Every change is written to the audit log with the previous and new values.
 */

export type Holiday = typeof holidays.$inferSelect;

export type HolidayInput = {
  date: ISODate;
  name: string;
  classification: HolidayClassification;
  category: HolidayCategory;
  location: string;
  sector: string;
  description: string | null;
  sourceAuthority: string | null;
  source: string | null;
  dateTentative: boolean;
  isActive: boolean;
};

type Clean = HolidayInput & { type: "public" | "optional" };

export const MIN_HOLIDAY_YEAR = 2000;
export const MAX_HOLIDAY_YEAR = 2100;

export const canManageHolidays = (viewer: Viewer) => can(viewer, "calendar.manage");

const yearRange = (year: number) => and(gte(holidays.date, `${year}-01-01`), lte(holidays.date, `${year}-12-31`));

/** Holidays of one calendar year. Deactivated ones are returned only to people who manage the calendar. */
export async function listHolidays(viewer: Viewer, year: number): Promise<Holiday[]> {
  const conds = [yearRange(year)];
  if (!canManageHolidays(viewer)) conds.push(eq(holidays.isActive, true));
  return db.select().from(holidays).where(and(...conds)).orderBy(asc(holidays.date), asc(holidays.type), asc(holidays.name), asc(holidays.location));
}

/** Calendar years that have at least one holiday the viewer may see. */
export async function holidayYears(viewer: Viewer): Promise<number[]> {
  const rows = await db
    .selectDistinct({ year: sql<number>`extract(year from ${holidays.date})::int` })
    .from(holidays)
    .where(canManageHolidays(viewer) ? undefined : eq(holidays.isActive, true));
  return rows.map((r) => Number(r.year)).sort((a, b) => a - b);
}

function clean(input: HolidayInput): Clean {
  const name = input.name.trim().replace(/\s+/g, " ");
  const location = input.location.trim().replace(/\s+/g, " ") || ALL_LOCATIONS;
  const sector = input.sector.trim().replace(/\s+/g, " ") || COMPANY_SECTOR;
  if (name.length < 2 || name.length > 120) throw new AppError("Give the holiday a name of 2 to 120 characters.");
  if (location.length > 80) throw new AppError("The location is too long.");
  if (sector.length > 80) throw new AppError("The sector is too long.");
  if (!isRealDate(input.date)) throw new AppError("That date does not exist.");
  const year = Number(input.date.slice(0, 4));
  if (year < MIN_HOLIDAY_YEAR || year > MAX_HOLIDAY_YEAR) throw new AppError(`Choose a date between ${MIN_HOLIDAY_YEAR} and ${MAX_HOLIDAY_YEAR}.`);
  if (!(input.category in HOLIDAY_CATEGORY_LABEL)) throw new AppError("Choose a holiday category.");
  if (!(input.classification in HOLIDAY_CLASSIFICATION_LABEL)) throw new AppError("Choose what kind of holiday this is.");
  const type = classificationType(input.classification);
  if (input.category === "optional" && type === "public") throw new AppError("An Optional Holiday cannot be a day off for everyone. Choose another category to make it a mandatory holiday.");
  return { ...input, name, location, sector, type, description: input.description?.trim() || null, sourceAuthority: input.sourceAuthority?.trim() || null, source: input.source?.trim() || null };
}

const poolOf = (classification: HolidayClassification) => (classification === "bank" ? "bank" : "general");

/**
 * The same observance must not be entered twice for a date and location
 * (names are compared loosely). Bank holidays are a separate schedule, so a
 * bank row and a company or government row for the same occasion may coexist.
 */
async function assertNoDuplicate(input: Clean, exceptId?: string) {
  const sameDay = await db
    .select({ id: holidays.id, name: holidays.name, location: holidays.location, classification: holidays.classification })
    .from(holidays)
    .where(and(eq(holidays.date, input.date), exceptId ? ne(holidays.id, exceptId) : undefined));
  const key = normalizeHolidayName(input.name);
  const clash = sameDay.find(
    (h) => poolOf(h.classification) === poolOf(input.classification) && normalizeHolidayName(h.name) === key && (h.location === input.location || h.location === ALL_LOCATIONS || input.location === ALL_LOCATIONS),
  );
  if (clash) throw new AppError(`“${clash.name}” is already in the calendar on that date.`);
}

const snapshot = (h: Holiday | Clean) => ({
  date: h.date,
  weekday: weekdayName(h.date),
  name: h.name,
  classification: h.classification,
  type: h.type,
  category: h.category,
  location: h.location,
  sector: h.sector,
  isActive: h.isActive,
  dateTentative: h.dateTentative,
  sourceAuthority: h.sourceAuthority,
  source: h.source,
});

export async function createHoliday(viewer: Viewer, raw: HolidayInput): Promise<Holiday> {
  assertCan(viewer, "calendar.manage");
  const input = clean(raw);
  await assertNoDuplicate(input);
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(holidays).values({ ...input, createdById: viewer.userId, updatedById: viewer.userId }).onConflictDoNothing().returning();
    if (!row) throw new AppError("That holiday already exists on that date.");
    await audit({ actorUserId: viewer.userId, action: "holiday.create", entityType: "holiday", entityId: row.id, summary: `Added ${HOLIDAY_CLASSIFICATION_LABEL[input.classification]} ${input.name} on ${input.date}`, metadata: { after: snapshot(row) } }, tx);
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
    if (was.classification !== now.classification) parts.push(`${HOLIDAY_CLASSIFICATION_LABEL[was.classification]} → ${HOLIDAY_CLASSIFICATION_LABEL[now.classification]}`);
    if (was.type !== now.type) parts.push(now.type === "public" ? "now a day off" : "no longer a day off");
    if (was.isActive !== now.isActive) parts.push(now.isActive ? "activated" : "deactivated");
    await audit({ actorUserId: viewer.userId, action: "holiday.update", entityType: "holiday", entityId: id, summary: `Edited holiday ${input.name}${parts.length ? ` (${parts.join("; ")})` : ""}`, metadata: { before: was, after: now, changed } }, tx);
  });
  return { changed };
}

/**
 * Makes a government reference, restricted or optional holiday a Mandatory
 * Company Holiday: from then on it is a day off in attendance, leave counts
 * and payroll working days. Bank holidays are a separate schedule and are not
 * converted; add a company holiday for the date instead.
 */
export async function approveHolidayForCompany(viewer: Viewer, id: string) {
  assertCan(viewer, "calendar.manage");
  const before = await db.query.holidays.findFirst({ where: eq(holidays.id, id) });
  if (!before) throw new AppError("Holiday not found.");
  if (before.type === "public") throw new AppError("That holiday is already a company day off.");
  if (before.classification === "bank") throw new AppError("A bank holiday stays in the bank schedule. Add a company holiday for that date instead.");
  const category = before.category === "optional" ? "company" : before.category;
  await db.transaction(async (tx) => {
    await tx.update(holidays).set({ classification: "mandatory_company", type: "public", category, sector: COMPANY_SECTOR, updatedById: viewer.userId }).where(eq(holidays.id, id));
    await audit(
      {
        actorUserId: viewer.userId,
        action: "holiday.approve",
        entityType: "holiday",
        entityId: id,
        summary: `Approved ${before.name} (${before.date}) as a Mandatory Company Holiday`,
        metadata: { before: { classification: before.classification, type: before.type, sector: before.sector, category: before.category }, after: { classification: "mandatory_company", type: "public", sector: COMPANY_SECTOR, category } },
      },
      tx,
    );
  });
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

/* ----------------------------------------------------------------- import */

export type ImportItem = Occasion & { status: "new" | "existing"; existingName: string | null };
export type ImportPreview = {
  year: number;
  groups: ImportGroup[];
  /** False when no published lists are held for the year. */
  available: boolean;
  items: ImportItem[];
  totals: { found: number; fresh: number; existing: number; optional: number; mandatory: number; tentative: number; needConfirmation: number };
};

type Reader = Pick<typeof db, "select">;

async function buildPreview(reader: Reader, year: number, groups: ImportGroup[]): Promise<ImportPreview> {
  const all = catalogueOccasions(year);
  const chosen = all.filter((o) => occasionInGroups(o, groups));
  const existing = await reader.select({ date: holidays.date, name: holidays.name, classification: holidays.classification }).from(holidays).where(yearRange(year));
  const items = chosen.map((o): ImportItem => {
    const match = existing.find((h) => h.date === o.date && poolOf(h.classification) === o.pool && o.keys.includes(normalizeHolidayName(h.name)));
    return { ...o, status: match ? "existing" : "new", existingName: match?.name ?? null };
  });
  const fresh = items.filter((i) => i.status === "new");
  return {
    year,
    groups,
    available: all.length > 0,
    items,
    totals: {
      found: items.length,
      fresh: fresh.length,
      existing: items.length - fresh.length,
      optional: fresh.filter((i) => i.type === "optional").length,
      mandatory: fresh.filter((i) => i.type === "public").length,
      tentative: fresh.filter((i) => i.tentative).length,
      needConfirmation: fresh.filter((i) => i.confirm.length > 0).length,
    },
  };
}

/** What importing the chosen lists would do. Reads only; nothing is saved. */
export async function previewHolidayImport(viewer: Viewer, year: number, groups: ImportGroup[]): Promise<ImportPreview> {
  assertCan(viewer, "calendar.manage");
  return buildPreview(db, year, groups);
}

/**
 * Saves the new holidays of the chosen lists. Safe to run again: a holiday
 * already in the calendar on that date, under the same or a known alternative
 * name, is left exactly as it is. Government and bank holidays are saved for
 * reference and change no calculation; only the three national holidays are
 * saved as days off. Staff get one in-app notification per year; no email.
 */
export async function importHolidayLists(viewer: Viewer, year: number, groups: ImportGroup[]): Promise<{ added: number; skipped: number }> {
  assertCan(viewer, "calendar.manage");
  if (!groups.length) throw new AppError("Choose at least one list to import.");
  const result = await db.transaction(async (tx) => {
    const preview = await buildPreview(tx, year, groups);
    if (!preview.available) throw new AppError(`No published holiday lists are held for ${year}. Add holidays one by one, or copy last year's as drafts.`);
    const fresh = preview.items.filter((i) => i.status === "new");
    let added = 0;
    if (fresh.length) {
      const rows = await tx
        .insert(holidays)
        .values(
          fresh.map((o) => ({
            date: o.date,
            name: o.name,
            type: o.type,
            classification: o.classification,
            category: o.category,
            location: o.location,
            sector: o.sector,
            description: o.description,
            sourceAuthority: o.sourceAuthority,
            source: o.source || null,
            dateTentative: o.tentative,
            isActive: true,
            createdById: viewer.userId,
            updatedById: viewer.userId,
          })),
        )
        .onConflictDoNothing()
        .returning({ id: holidays.id });
      added = rows.length;
    }
    const lists = groups.map((g) => IMPORT_GROUP_LABEL[g]);
    await audit(
      {
        actorUserId: viewer.userId,
        action: "holiday.import",
        entityType: "holiday_calendar",
        summary: `Imported ${year} holiday lists (${lists.join(", ")}): ${added} added, ${preview.items.length - added} already present`,
        metadata: { year, lists: groups, sources: [...new Set(fresh.map((o) => o.source).filter(Boolean))], added: fresh.map((o) => ({ date: o.date, name: o.name, classification: o.classification })), skipped: preview.items.length - added },
      },
      tx,
    );
    return { added, skipped: preview.items.length - added };
  });
  if (result.added > 0) {
    const active = await db.select({ id: users.id }).from(users).where(eq(users.status, "active"));
    await notify(
      active.map((u) => u.id).filter((u) => u !== viewer.userId),
      { type: "holiday_calendar", title: `Holiday calendar ${year} updated`, body: "See the company holidays and the government and bank holiday lists for the year.", link: `/crm/holidays?year=${year}`, dedupeKey: `holiday-calendar:${year}` },
    );
  }
  return result;
}

/**
 * Starts a new year from an earlier one. Only company holidays are copied
 * (government and bank lists are published afresh each year). Nothing copied
 * takes effect: every copy is inactive and marked "date to be confirmed",
 * because festival dates move each year.
 */
export async function copyHolidayYear(viewer: Viewer, fromYear: number, toYear: number): Promise<{ added: number; skipped: number }> {
  assertCan(viewer, "calendar.manage");
  if (!Number.isInteger(fromYear) || !Number.isInteger(toYear) || toYear < MIN_HOLIDAY_YEAR || toYear > MAX_HOLIDAY_YEAR) throw new AppError("Choose a valid year.");
  if (fromYear === toYear) throw new AppError("Choose a different year to copy from.");
  return db.transaction(async (tx) => {
    const src = (await tx.select().from(holidays).where(and(yearRange(fromYear), eq(holidays.isActive, true)))).filter((h) => !isReferenceOnly(h.classification));
    if (!src.length) throw new AppError(`There are no company holidays in ${fromYear} to copy.`);
    const dst = await tx.select().from(holidays).where(yearRange(toYear));
    // A holiday of the same name anywhere in the target year is treated as already handled.
    const names = new Set(dst.filter((h) => !isReferenceOnly(h.classification)).map((h) => normalizeHolidayName(h.name)));
    const fresh = src
      .map((h) => ({ h, date: `${toYear}${h.date.slice(4)}` }))
      .filter(({ h, date }) => isRealDate(date) && !names.has(normalizeHolidayName(h.name)));
    if (fresh.length) {
      await tx
        .insert(holidays)
        .values(fresh.map(({ h, date }) => ({ date, name: h.name, type: h.type, classification: h.classification, category: h.category, location: h.location, sector: h.sector, description: h.description, source: `Copied from ${fromYear}. Date not yet confirmed for ${toYear}.`, dateTentative: true, isActive: false, createdById: viewer.userId, updatedById: viewer.userId })))
        .onConflictDoNothing();
    }
    await audit({ actorUserId: viewer.userId, action: "holiday.copy_year", entityType: "holiday_calendar", summary: `Copied ${fresh.length} holidays from ${fromYear} to ${toYear} as inactive drafts`, metadata: { fromYear, toYear, added: fresh.length, skipped: src.length - fresh.length } }, tx);
    return { added: fresh.length, skipped: src.length - fresh.length };
  });
}
