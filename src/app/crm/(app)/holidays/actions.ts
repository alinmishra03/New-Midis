"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ok, parseForm, runAction, zCheckbox, zId, type ActionState } from "@/crm/lib/actions";
import { COMPANY_SECTOR, HOLIDAY_CATEGORIES, HOLIDAY_CLASSIFICATIONS, parseImportGroups } from "@/crm/lib/holiday-calendar";
import { approveHolidayForCompany, copyHolidayYear, createHoliday, importHolidayLists, removeHoliday, setHolidayActive, updateHoliday } from "@/crm/services/holidays";

/* Permission (`calendar.manage`) is enforced inside each service function, not here. */

const holidaySchema = z.object({
  id: zId.optional(),
  name: z.string().trim().min(2, "Name the holiday.").max(120),
  date: z.iso.date({ error: "Choose a date." }),
  classification: z.enum(HOLIDAY_CLASSIFICATIONS, { error: "Choose what kind of holiday this is." }),
  category: z.enum(HOLIDAY_CATEGORIES, { error: "Choose a category." }),
  location: z.string().trim().max(80).optional().transform((v) => v || "All locations"),
  sector: z.string().trim().max(80).optional().transform((v) => v || COMPANY_SECTOR),
  description: z.string().trim().max(600).optional().transform((v) => v || null),
  sourceAuthority: z.string().trim().max(200).optional().transform((v) => v || null),
  source: z.string().trim().max(600).optional().transform((v) => v || null),
  dateTentative: zCheckbox,
  isActive: zCheckbox,
});

function refresh() {
  for (const p of ["/crm/holidays", "/crm/calendar", "/crm/attendance", "/crm"]) revalidatePath(p);
}

export async function saveHolidayAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const { id, ...input } = parseForm(holidaySchema, fd);
    if (id) {
      const { changed } = await updateHoliday(viewer, id, input);
      refresh();
      return ok(changed.length ? "Holiday updated." : "Nothing changed.");
    }
    await createHoliday(viewer, input);
    refresh();
    return ok("Holiday added.");
  });
}

export async function approveHolidayAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    await approveHolidayForCompany(viewer, zId.parse(fd.get("id")));
    refresh();
    return ok("Approved as a Mandatory Company Holiday. It now counts as a day off.");
  });
}

export async function setHolidayActiveAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const active = fd.get("active") === "1";
    await setHolidayActive(viewer, zId.parse(fd.get("id")), active);
    refresh();
    return ok(active ? "Holiday activated." : "Holiday deactivated.");
  });
}

export async function removeHolidayAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    await removeHoliday(viewer, zId.parse(fd.get("id")));
    refresh();
    return ok("Holiday removed.");
  });
}

const importSchema = z.object({ year: z.coerce.number().int(), lists: z.string().max(200) });

export async function importHolidayListsAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const { year, lists } = parseForm(importSchema, fd);
    const { added, skipped } = await importHolidayLists(viewer, year, parseImportGroups(lists.split(",")));
    refresh();
    return ok(added ? `${added} holidays added${skipped ? `, ${skipped} were already in the calendar` : ""}.` : "Every holiday in those lists is already in the calendar. Nothing was added.");
  });
}

const copySchema = z.object({ fromYear: z.coerce.number().int(), toYear: z.coerce.number().int() });

export async function copyYearAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const { fromYear, toYear } = parseForm(copySchema, fd);
    const { added, skipped } = await copyHolidayYear(viewer, fromYear, toYear);
    refresh();
    return ok(added ? `${added} holidays copied as inactive drafts${skipped ? ` (${skipped} skipped)` : ""}. Confirm each date, then activate it.` : "Nothing to copy: those holidays are already in that year.");
  });
}
