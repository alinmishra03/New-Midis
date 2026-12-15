import "server-only";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db, type Tx } from "@/crm/db";
import { departments, designations, employeeBreakSchedules, employees, users, workSchedules } from "@/crm/db/schema";
import { ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { canManageBreaks } from "@/crm/auth/feature-roles";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import { minutesFromHHMM } from "@/crm/lib/time";

/**
 * Break Timings: each employee's planned break periods.
 *
 * Super Admin only — enforced here, on every read and write, not just by
 * hiding the page. HR and every other role get a ForbiddenError.
 *
 * Configuration only. Attendance (check-in/out, late, worked minutes, the
 * shift's break allowance) never reads these rows, so saving a break changes
 * no attendance figure and no shift.
 */

export const BREAK_TYPES = [
  { value: "lunch", label: "Lunch break" },
  { value: "tea", label: "Tea break" },
  { value: "short", label: "Short break" },
  { value: "other", label: "Other" },
] as const;
export type BreakTypeKey = (typeof BREAK_TYPES)[number]["value"];
export const breakTypeLabel = (k: string) => BREAK_TYPES.find((t) => t.value === k)?.label ?? k;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Longest break period accepted (also a database check). */
export const MAX_BREAK_MINUTES = 720;

function assertBreakManager(viewer: Viewer) {
  if (!canManageBreaks(viewer)) throw new ForbiddenError("Only a Super Admin can manage break timings.");
}

/** Minutes from start to end; a period that ends "earlier" crosses midnight. 0 = start equals end. */
export function breakDuration(startTime: string, endTime: string): number {
  return (minutesFromHHMM(endTime) - minutesFromHHMM(startTime) + 1440) % 1440;
}

/** Whether two periods share any minute, taking midnight-crossing periods into account. */
export function breaksOverlap(a: { startTime: string; durationMinutes: number }, b: { startTime: string; durationMinutes: number }) {
  const as = minutesFromHHMM(a.startTime);
  const bs = minutesFromHHMM(b.startTime);
  return [-1440, 0, 1440].some((k) => as < bs + k + b.durationMinutes && bs + k < as + a.durationMinutes);
}

export const breakScheduleSchema = z
  .object({
    employeeId: z.uuid({ error: "Choose an employee." }),
    breakType: z.enum(["lunch", "tea", "short", "other"], { error: "Choose a break type." }),
    label: z.string().trim().max(60, "At most 60 characters.").optional().transform((v) => v || null),
    startTime: z.string({ error: "Enter a start time." }).regex(HHMM, "Use a time like 13:00."),
    endTime: z.string({ error: "Enter an end time." }).regex(HHMM, "Use a time like 13:30."),
    effectiveFrom: z.iso.date({ error: "Enter a valid date." }).optional().transform((v) => v || null),
    isActive: z
      .enum(["on", "true", "1"])
      .optional()
      .transform((v) => v !== undefined),
  })
  .superRefine((v, ctx) => {
    const d = breakDuration(v.startTime, v.endTime);
    if (d === 0) ctx.addIssue({ code: "custom", path: ["endTime"], message: "The end time must differ from the start time." });
    else if (d > MAX_BREAK_MINUTES) ctx.addIssue({ code: "custom", path: ["endTime"], message: `A break can be at most ${MAX_BREAK_MINUTES / 60} hours.` });
  });
export type BreakScheduleInput = z.infer<typeof breakScheduleSchema>;

type Snapshot = { breakType: string; label: string | null; startTime: string; endTime: string; durationMinutes: number; effectiveFrom: string | null; isActive: boolean };
const snapshot = (r: Snapshot): Snapshot => ({ breakType: r.breakType, label: r.label, startTime: r.startTime, endTime: r.endTime, durationMinutes: r.durationMinutes, effectiveFrom: r.effectiveFrom, isActive: r.isActive });
const describe = (r: Snapshot) => `${breakTypeLabel(r.breakType)}${r.label ? ` (${r.label})` : ""} ${r.startTime}–${r.endTime}`;

/* ---------------------------------------------------------------- reads */

export type BreakRow = Snapshot & { id: string; updatedAt: Date; updatedByName: string | null };
export type EmployeeBreaks = {
  id: string;
  employeeCode: string;
  name: string;
  photoFileId: string | null;
  department: string | null;
  designation: string | null;
  /** The employee's shift, for reference only (never changed here). */
  shift: { name: string; startTime: string; endTime: string; breakAllowanceMinutes: number } | null;
  breaks: BreakRow[];
  lastUpdatedAt: Date | null;
  lastUpdatedByName: string | null;
};

export async function listEmployeeBreaks(viewer: Viewer, filters: { q?: string; show?: "all" | "configured" | "unconfigured" } = {}): Promise<EmployeeBreaks[]> {
  assertBreakManager(viewer);
  const q = filters.q?.trim().toLowerCase();
  const people = await db
    .select({
      id: employees.id,
      employeeCode: employees.employeeCode,
      firstName: employees.firstName,
      lastName: employees.lastName,
      photoFileId: employees.photoFileId,
      department: departments.name,
      designation: designations.title,
      workScheduleId: employees.workScheduleId,
    })
    .from(employees)
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .leftJoin(designations, eq(designations.id, employees.designationId))
    .where(inArray(employees.employmentStatus, ["probation", "active", "notice"]))
    .orderBy(asc(employees.firstName), asc(employees.lastName));

  const [rows, schedules] = await Promise.all([
    people.length
      ? db
          .select({ row: employeeBreakSchedules, updatedByEmail: users.email, updatedByFirst: employees.firstName, updatedByLast: employees.lastName })
          .from(employeeBreakSchedules)
          .leftJoin(users, eq(users.id, employeeBreakSchedules.updatedById))
          .leftJoin(employees, eq(employees.userId, users.id))
          .where(inArray(employeeBreakSchedules.employeeId, people.map((p) => p.id)))
          .orderBy(asc(employeeBreakSchedules.startTime))
      : Promise.resolve([]),
    db.select().from(workSchedules),
  ]);
  const defaultShift = schedules.find((s) => s.isDefault) ?? schedules[0] ?? null;
  const byEmployee = new Map<string, BreakRow[]>();
  for (const r of rows) {
    const list = byEmployee.get(r.row.employeeId) ?? [];
    const byName = r.updatedByFirst ? `${r.updatedByFirst} ${r.updatedByLast ?? ""}`.trim() : r.updatedByEmail;
    list.push({ ...snapshot(r.row), id: r.row.id, updatedAt: r.row.updatedAt, updatedByName: byName ?? null });
    byEmployee.set(r.row.employeeId, list);
  }

  const out: EmployeeBreaks[] = [];
  for (const p of people) {
    const name = `${p.firstName} ${p.lastName}`.trim();
    if (q && !`${name} ${p.employeeCode} ${p.department ?? ""} ${p.designation ?? ""}`.toLowerCase().includes(q)) continue;
    const breaks = (byEmployee.get(p.id) ?? []).sort((a, b) => Number(b.isActive) - Number(a.isActive) || a.startTime.localeCompare(b.startTime));
    if (filters.show === "configured" && !breaks.length) continue;
    if (filters.show === "unconfigured" && breaks.length) continue;
    const latest = breaks.reduce<BreakRow | null>((m, b) => (!m || b.updatedAt > m.updatedAt ? b : m), null);
    const s = schedules.find((x) => x.id === p.workScheduleId) ?? defaultShift;
    out.push({
      id: p.id,
      employeeCode: p.employeeCode,
      name,
      photoFileId: p.photoFileId,
      department: p.department,
      designation: p.designation,
      shift: s ? { name: s.name, startTime: s.startTime, endTime: s.endTime, breakAllowanceMinutes: s.breakAllowanceMinutes } : null,
      breaks,
      lastUpdatedAt: latest?.updatedAt ?? null,
      lastUpdatedByName: latest?.updatedByName ?? null,
    });
  }
  return out;
}

/* --------------------------------------------------------------- writes */

/**
 * Locks the employee row for the rest of the transaction, so two saves for
 * the same employee (a double click, two admins) are checked one after the
 * other and can't both pass the overlap check.
 */
async function lockEmployee(tx: Tx, employeeId: string) {
  const [emp] = await tx
    .select({ id: employees.id, employeeCode: employees.employeeCode, firstName: employees.firstName, lastName: employees.lastName, employmentStatus: employees.employmentStatus })
    .from(employees)
    .where(eq(employees.id, employeeId))
    .for("update");
  if (!emp) throw new AppError("Employee not found.");
  return emp;
}

async function assertNoOverlap(tx: Tx, employeeId: string, candidate: Snapshot, ignoreId?: string) {
  if (!candidate.isActive) return;
  const others = await tx
    .select()
    .from(employeeBreakSchedules)
    .where(and(eq(employeeBreakSchedules.employeeId, employeeId), eq(employeeBreakSchedules.isActive, true), ignoreId ? sql`${employeeBreakSchedules.id} <> ${ignoreId}` : undefined));
  // Periods with different effective dates are successive schedules, not concurrent ones.
  const clash = others.find((o) => (o.effectiveFrom ?? null) === (candidate.effectiveFrom ?? null) && breaksOverlap(o, candidate));
  if (clash) throw new AppError(`This overlaps the employee's active ${describe(clash)}. Change the times or make one of them inactive.`);
}

export async function createBreakSchedule(viewer: Viewer, input: BreakScheduleInput) {
  assertBreakManager(viewer);
  const values: Snapshot = { breakType: input.breakType, label: input.label, startTime: input.startTime, endTime: input.endTime, durationMinutes: breakDuration(input.startTime, input.endTime), effectiveFrom: input.effectiveFrom, isActive: input.isActive };
  return db.transaction(async (tx) => {
    const emp = await lockEmployee(tx, input.employeeId);
    if (emp.employmentStatus === "exited") throw new AppError("This employee has left; their break timings can't be changed.");
    await assertNoOverlap(tx, emp.id, values);
    const [row] = await tx
      .insert(employeeBreakSchedules)
      .values({ ...values, breakType: input.breakType, employeeId: emp.id, createdById: viewer.userId, updatedById: viewer.userId })
      .returning({ id: employeeBreakSchedules.id });
    const name = `${emp.firstName} ${emp.lastName}`.trim();
    await audit(
      {
        actorUserId: viewer.userId,
        action: "break_schedule.create",
        entityType: "employee",
        entityId: emp.id,
        summary: `Added a break for ${name} (${emp.employeeCode}): ${describe(values)}`,
        metadata: { breakScheduleId: row!.id, employeeCode: emp.employeeCode, employeeName: name, before: null, after: values },
      },
      tx,
    );
    return row!.id;
  });
}

/**
 * `expectedUpdatedAt` is the row's updatedAt when the form was opened: if
 * someone saved it since, the change is refused rather than silently
 * overwriting theirs.
 */
export async function updateBreakSchedule(viewer: Viewer, id: string, input: BreakScheduleInput, expectedUpdatedAt?: string | null) {
  assertBreakManager(viewer);
  return db.transaction(async (tx) => {
    const existing = await tx.query.employeeBreakSchedules.findFirst({ where: eq(employeeBreakSchedules.id, id) });
    if (!existing) throw new AppError("That break no longer exists.");
    if (existing.employeeId !== input.employeeId) throw new AppError("A break can't be moved to another employee. Add a new one instead.");
    const emp = await lockEmployee(tx, existing.employeeId);
    if (emp.employmentStatus === "exited") throw new AppError("This employee has left; their break timings can't be changed.");
    // Re-read under the lock, so the comparison below sees the latest save.
    const current = (await tx.query.employeeBreakSchedules.findFirst({ where: eq(employeeBreakSchedules.id, id) }))!;
    if (expectedUpdatedAt && current.updatedAt.toISOString() !== expectedUpdatedAt) {
      throw new AppError("Someone else changed this break while you were editing. Reload the page and try again.");
    }
    const after: Snapshot = { breakType: input.breakType, label: input.label, startTime: input.startTime, endTime: input.endTime, durationMinutes: breakDuration(input.startTime, input.endTime), effectiveFrom: input.effectiveFrom, isActive: input.isActive };
    const before = snapshot(current);
    if (JSON.stringify(before) === JSON.stringify(after)) return { changed: false };
    await assertNoOverlap(tx, emp.id, after, id);
    await tx
      .update(employeeBreakSchedules)
      .set({ ...after, breakType: input.breakType, updatedById: viewer.userId })
      .where(eq(employeeBreakSchedules.id, id));
    const name = `${emp.firstName} ${emp.lastName}`.trim();
    const changedFields = (Object.keys(after) as (keyof Snapshot)[]).filter((k) => before[k] !== after[k]);
    await audit(
      {
        actorUserId: viewer.userId,
        action: "break_schedule.update",
        entityType: "employee",
        entityId: emp.id,
        summary: `Changed a break for ${name} (${emp.employeeCode}): ${describe(before)}${before.isActive ? "" : " [inactive]"} → ${describe(after)}${after.isActive ? "" : " [inactive]"}`,
        metadata: { breakScheduleId: id, employeeCode: emp.employeeCode, employeeName: name, changedFields, before, after },
      },
      tx,
    );
    return { changed: true };
  });
}
