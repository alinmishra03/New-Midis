"use server";

import { ForbiddenError } from "@/crm/auth/dal";
import { canManageBirthdays } from "@/crm/auth/feature-roles";
import { type ActionState, ok, parseForm, runAction } from "@/crm/lib/actions";
import { birthdaySchema, setBirthday } from "@/crm/services/birthdays";

/**
 * Add or correct an employee's date of birth. HR and Super Admin only:
 * refused here before the form is read, and again by the service.
 */
export async function saveBirthdayAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    if (!canManageBirthdays(viewer)) throw new ForbiddenError("Only HR or a Super Admin can manage birthdays.");
    const input = parseForm(birthdaySchema, fd);
    const r = await setBirthday(viewer, input);
    return ok(!r.changed ? "No changes to save." : r.added ? "Birthday added." : "Birthday updated.");
  });
}
