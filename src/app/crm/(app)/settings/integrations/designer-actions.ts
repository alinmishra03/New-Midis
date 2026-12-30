"use server";

import { z } from "zod";
import { decideEntry, importWorkbook, mapClient, mapPerson, previewWorkbook, removeWorkbook } from "@/crm/integrations/design-sheet/service";
import { fail, ok, runAction, zDate, zId, type ActionState } from "@/crm/lib/actions";

/** Designer Work import. Super Admin only (checked again in every service call). */

const text = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim() || undefined;
const zKey = z.string().min(1).max(500);

export async function previewDesignAction(): Promise<ActionState> {
  return runAction(async (viewer) => {
    const c = (await previewWorkbook(viewer)).plan.counts;
    return ok(`Preview ready: ${c.new} new, ${c.changed} changed, ${c.unresolved} to resolve. Nothing was imported.`);
  });
}

export async function removeDesignAction(): Promise<ActionState> {
  return runAction(async (viewer) => {
    await removeWorkbook(viewer);
    return ok("Workbook removed. Nothing in Tasks & Projects changed.");
  });
}

export async function importDesignAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const c = await importWorkbook(viewer, zId.parse(fd.get("previewRunId")));
    return ok(`Imported: ${c.projectsToCreate} projects and ${c.tasksToCreate} tasks created, ${c.new} dated updates added, ${c.changed} updated.`);
  });
}

export async function mapDesignerAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const target = text(fd, "target");
    if (!target) return fail("Choose an employee.");
    await mapPerson(viewer, zKey.parse(fd.get("key")), target === "auto" || target === "ignore" ? target : zId.parse(target));
    return ok("Saved. The preview is updated.");
  });
}

export async function mapClientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const target = text(fd, "target");
    if (!target) return fail("Choose a project.");
    await mapClient(viewer, zKey.parse(fd.get("key")), target === "create" || target === "ignore" ? target : zId.parse(target), text(fd, "projectName"));
    return ok("Saved. The preview is updated.");
  });
}

export async function decideEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const action = z.enum(["auto", "task", "update", "ignore", "use_sheet", "keep_crm"]).safeParse(fd.get("action"));
    if (!action.success) return fail("Choose what to do with this entry.");
    const date = text(fd, "date");
    const employeeId = text(fd, "employeeId");
    if (date && !zDate.safeParse(date).success) return fail("Enter a valid date.");
    await decideEntry(viewer, zKey.parse(fd.get("ref")), { action: action.data, title: text(fd, "title"), target: text(fd, "target"), date, employeeId: employeeId ? zId.parse(employeeId) : undefined });
    return ok("Saved. The preview is updated.");
  });
}
