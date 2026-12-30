import "server-only";
import { and, eq, inArray, isNotNull, ne } from "drizzle-orm";
import { db } from "@/crm/db";
import { departments, designSheetAliases, designSheetRecords, employees, projectMembers, sheetSyncAliases, sheetSyncRecords, tasks } from "@/crm/db/schema";
import { matchPerson } from "@/crm/integrations/design-sheet/plan";
import { isDesignSchemaMissing } from "@/crm/integrations/design-sheet/service";
import { nameKey, splitPeople } from "@/crm/integrations/dev-sheet/parse";

/*
 * Who the imported sheets name on a task. A task has one assignee, but a
 * workbook entry can name several people; they all work on it, so they all see
 * it in My Work and may update its status, with nobody assigning it by hand.
 *
 * Read from the rows the two imports keep (Settings → Integrations), with each
 * import's own matching and the Super Admin's name mappings. Changes nothing.
 *
 * Assigning the task in the CRM to somebody the sheets don't name takes it over:
 * from then on it is only that person's.
 */

export type NamedPerson = { id: string; name: string };

export async function peopleNamedOn(taskIds?: string[]): Promise<Map<string, NamedPerson[]>> {
  const out = new Map<string, NamedPerson[]>();
  if (taskIds && !taskIds.length) return out;
  const [design, dev] = await Promise.all([
    db
      .select({ taskId: tasks.id, projectId: tasks.projectId, assigneeId: tasks.assigneeId, source: designSheetRecords.source, decision: designSheetRecords.decision })
      .from(designSheetRecords)
      .innerJoin(tasks, eq(tasks.id, designSheetRecords.taskId))
      .where(and(isNotNull(designSheetRecords.importedAt), taskIds && inArray(tasks.id, taskIds)))
      // Task pages must keep working on a database that doesn't have the Designer Work tables yet.
      .catch((e) => {
        if (isDesignSchemaMissing(e)) return [];
        throw e;
      }),
    db
      .select({ taskId: tasks.id, assigneeId: tasks.assigneeId, source: sheetSyncRecords.source })
      .from(sheetSyncRecords)
      .innerJoin(tasks, eq(tasks.id, sheetSyncRecords.taskId))
      .where(and(eq(sheetSyncRecords.kind, "task_update"), ne(sheetSyncRecords.state, "ignored"), taskIds && inArray(tasks.id, taskIds))),
  ]);
  if (!design.length && !dev.length) return out;

  const projectIds = [...new Set(design.flatMap((r) => r.projectId ?? []))];
  const [staff, members, designAliases, devAliases, devIgnored] = await Promise.all([
    db
      .select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, department: departments.name, code: departments.code })
      .from(employees)
      .leftJoin(departments, eq(departments.id, employees.departmentId))
      .where(ne(employees.employmentStatus, "exited")),
    projectIds.length ? db.select({ projectId: projectMembers.projectId, employeeId: projectMembers.employeeId }).from(projectMembers).where(inArray(projectMembers.projectId, projectIds)) : [],
    design.length ? db.select().from(designSheetAliases).where(eq(designSheetAliases.kind, "person")) : [],
    db.select().from(sheetSyncAliases).where(eq(sheetSyncAliases.kind, "person")),
    db.select({ key: sheetSyncRecords.fingerprint }).from(sheetSyncRecords).where(and(eq(sheetSyncRecords.kind, "person"), eq(sheetSyncRecords.decision, "ignore"))),
  ]);
  const people = new Map(staff.map((e) => [e.id, { ...e, name: `${e.firstName} ${e.lastName}`.trim() }]));
  const assignee = new Map<string, string | null>();
  const add = (taskId: string, employeeId: string | null | undefined) => {
    const p = employeeId ? people.get(employeeId) : undefined;
    if (!p) return false;
    const list = out.get(taskId) ?? [];
    if (!list.some((x) => x.id === p.id)) out.set(taskId, [...list, { id: p.id, name: p.name }]);
    return true;
  };

  // Designers: a first name is enough, but only among the project's members (the import adds everyone it names).
  const designAlias = new Map(designAliases.map((a) => [a.alias, a]));
  const memberKeys = new Set(members.map((m) => `${m.projectId}|${m.employeeId}`));
  for (const r of design) {
    assignee.set(r.taskId, r.assigneeId);
    const onProject = [...people.values()].filter((e) => !r.projectId || memberKeys.has(`${r.projectId}|${e.id}`));
    let found = false;
    for (const name of r.source.designers) {
      const a = designAlias.get(nameKey(name));
      if (a?.mode === "ignore") continue;
      const m = a?.employeeId ? null : matchPerson(name, onProject);
      const id = a?.employeeId ?? (m && "employee" in m ? m.employee.id : null);
      if (id && onProject.some((e) => e.id === id)) found = add(r.taskId, id) || found;
    }
    // Nobody named in the workbook: the person a Super Admin chose for the entry.
    if (!found) add(r.taskId, r.decision?.employeeId);
  }

  // Developers: a full name in the Development department.
  const devAlias = new Map(devAliases.map((a) => [a.alias, a.employeeId]));
  const ignored = new Set(devIgnored.map((x) => x.key));
  const developers = [...people.values()].filter((e) => e.code === "DEV" || e.department === "Development");
  for (const r of dev) {
    assignee.set(r.taskId, r.assigneeId);
    for (const name of splitPeople(r.source["Frontend Developer"] ?? "", r.source["Backend Developer"] ?? "")) {
      const key = nameKey(name);
      if (ignored.has(key)) continue;
      const same = developers.filter((e) => nameKey(e.name) === key);
      add(r.taskId, devAlias.get(key) ?? (same.length === 1 ? same[0]!.id : null));
    }
  }

  for (const [taskId, list] of out) {
    const owner = assignee.get(taskId);
    if (owner && !list.some((p) => p.id === owner)) out.delete(taskId);
  }
  return out;
}

/** Whether the imported sheets name this employee on the task. */
export async function isNamedOn(taskId: string, employeeId: string): Promise<boolean> {
  return !!(await peopleNamedOn([taskId])).get(taskId)?.some((p) => p.id === employeeId);
}
