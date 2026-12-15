"use server";

import { z } from "zod";
import { ForbiddenError } from "@/crm/auth/dal";
import { canManageBreaks } from "@/crm/auth/feature-roles";
import { type ActionState, ok, parseForm, runAction } from "@/crm/lib/actions";
import { breakScheduleSchema, createBreakSchedule, updateBreakSchedule } from "@/crm/services/break-schedules";

/**
 * Add or change one break period. Super Admin only: refused here before the
 * form is even read, and again by the service, whatever the browser sends.
 */
export async function saveBreakAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    if (!canManageBreaks(viewer)) throw new ForbiddenError("Only a Super Admin can manage break timings.");
    const input = parseForm(breakScheduleSchema, fd);
    const { id, version } = parseForm(z.object({ id: z.uuid().optional(), version: z.string().max(40).optional() }), fd);
    if (id) {
      const r = await updateBreakSchedule(viewer, id, input, version ?? null);
      return ok(r.changed ? "Break timing updated." : "No changes to save.");
    }
    await createBreakSchedule(viewer, input);
    return ok("Break timing added.");
  });
}
