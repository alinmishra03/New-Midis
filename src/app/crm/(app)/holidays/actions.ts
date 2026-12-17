"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ok, parseForm, runAction, zCheckbox, zId, type ActionState } from "@/crm/lib/actions";
import { HOLIDAY_CATEGORIES } from "@/crm/lib/holiday-calendar";
import { copyHolidayYear, createHoliday, importPublishedCalendar, removeHoliday, setHolidayActive, updateHoliday } from "@/crm/services/holidays";

/* Permission (`calendar.manage`) is enforced inside each service function, not here. */

const holidaySchema = z.object({
  id: zId.optional(),
  name: z.string().trim().min(2, "Name the holiday.").max(120),
  date: z.iso.date({ error: "Choose a date." }),
  type: z.enum(["public", "optional"], { error: "Choose mandatory or optional." }),
  category: z.enum(HOLIDAY_CATEGORIES, { error: "Choose a category." }),
  location: z.string().trim().max(80).optional().transform((v) => v || "All locations"),
  description: z.string().trim().max(500).optional().transform((v) => v || null),
  source: z.string().trim().max(300).optional().transform((v) => v || null),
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

export async function importCalendarAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const { added, skipped } = await importPublishedCalendar(viewer, z.string().max(40).parse(fd.get("key")));
    refresh();
    return ok(added ? `${added} holidays added${skipped ? `, ${skipped} were already in the calendar` : ""}.` : "Every holiday in that calendar is already here. Nothing was added.");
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
