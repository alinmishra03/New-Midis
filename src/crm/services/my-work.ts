import "server-only";
import { and, asc, count, desc, eq, exists, inArray, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/crm/db";
import { departments, projectMembers, projects, tasks } from "@/crm/db/schema";
import type { Viewer } from "@/crm/auth/dal";
import { readDetail } from "@/crm/lib/project-catalog";
import { TASK_STATUSES, type TaskStatus } from "./tasks";
import { peopleNamedOn } from "./workbook-people";

/*
 * My Work: a designer's or developer's own projects and tasks: those assigned
 * to them, and those the imported sheets name them on. Read-only;
 * status changes go through setTaskProgress (services/tasks.ts), which checks
 * who may change the task.
 *
 * Every query is limited to the signed-in person's employee id, whatever their
 * role: tasks.view_all or managing a team doesn't widen this page. Other
 * people's tasks are never returned.
 */

/** Designers and developers are ordinary employees told apart by department, matched as the sheet imports do. */
const DEPARTMENTS = { codes: ["DES", "DEV"], names: ["Design", "Development"] };

export async function hasMyWork(viewer: Viewer): Promise<boolean> {
  if (!viewer.employee?.departmentId) return false;
  const d = await db.query.departments.findFirst({ where: eq(departments.id, viewer.employee.departmentId), columns: { code: true, name: true } });
  return !!d && (DEPARTMENTS.codes.includes(d.code ?? "") || DEPARTMENTS.names.includes(d.name));
}

/** The client, where the CRM knows it: a "Client:" line, or the text the designer workbook import writes. */
export function clientOf(description: string | null): string | null {
  return readDetail(description, "Client") ?? description?.match(/^Design work for (.+?)\. Created by the Designer Work import/)?.[1] ?? null;
}

export type MyWorkFilter = "open" | "all" | TaskStatus;
export const isMyWorkFilter = (v: unknown): v is MyWorkFilter => v === "open" || v === "all" || TASK_STATUSES.some((s) => s.key === v);

export const MY_WORK_PAGE = 25;
const UNASSIGNED_SHOWN = 100;

export async function myWork(viewer: Viewer, opts: { filter: MyWorkFilter; q?: string; page: number }) {
  const me = viewer.employee?.id;
  if (!me) return null;
  const named = await peopleNamedOn();
  const namedMe = [...named].filter(([, people]) => people.some((p) => p.id === me)).map(([id]) => id);
  const mine = or(eq(tasks.assigneeId, me), inArray(tasks.id, namedMe))!;
  const memberOf = db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.employeeId, me));

  const conds: SQL[] = [mine];
  if (opts.filter === "open") conds.push(ne(tasks.status, "completed"));
  else if (opts.filter !== "all") conds.push(eq(tasks.status, opts.filter));
  if (opts.q) {
    const like = `%${opts.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conds.push(sql`(${tasks.title} ilike ${like} or ${projects.name} ilike ${like})`);
  }
  const taskFields = { id: tasks.id, title: tasks.title, status: tasks.status, priority: tasks.priority, progress: tasks.progress, dueDate: tasks.dueDate, projectName: projects.name, projectDescription: projects.description };
  // Nobody is assigned or named: project members can already open these; nobody here can change them.
  const unassigned = and(isNull(tasks.assigneeId), notInArray(tasks.id, [...named.keys()]), ne(tasks.status, "completed"), inArray(tasks.projectId, memberOf));

  const [byStatus, [found], rows, projectRows, openByProject, [unassignedCount], unassignedRows] = await Promise.all([
    db.select({ status: tasks.status, n: count() }).from(tasks).where(mine).groupBy(tasks.status),
    db.select({ n: count() }).from(tasks).leftJoin(projects, eq(projects.id, tasks.projectId)).where(and(...conds)),
    db
      .select(taskFields)
      .from(tasks)
      .leftJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(...conds))
      .orderBy(sql`${tasks.dueDate} asc nulls last`, desc(tasks.updatedAt), asc(tasks.id))
      .limit(MY_WORK_PAGE)
      .offset((opts.page - 1) * MY_WORK_PAGE),
    db
      .select({ id: projects.id, name: projects.name, status: projects.status, dueDate: projects.dueDate, description: projects.description, canOpen: sql<boolean>`(${projects.ownerId} is not distinct from ${me} or ${inArray(projects.id, memberOf)})` })
      .from(projects)
      .where(or(eq(projects.ownerId, me), inArray(projects.id, memberOf), exists(db.select({ x: sql`1` }).from(tasks).where(and(mine, eq(tasks.projectId, projects.id))))))
      .orderBy(asc(projects.name)),
    db.select({ projectId: tasks.projectId, n: count() }).from(tasks).where(and(mine, ne(tasks.status, "completed"))).groupBy(tasks.projectId),
    db.select({ n: count() }).from(tasks).where(unassigned),
    db.select(taskFields).from(tasks).leftJoin(projects, eq(projects.id, tasks.projectId)).where(unassigned).orderBy(asc(projects.name), asc(tasks.title)).limit(UNASSIGNED_SHOWN),
  ]);

  const n = (s: TaskStatus) => byStatus.find((r) => r.status === s)?.n ?? 0;
  const all = byStatus.reduce((t, r) => t + r.n, 0);
  const withClient = ({ projectDescription, ...t }: (typeof rows)[number]) => ({ ...t, client: clientOf(projectDescription) });
  return {
    counts: { open: all - n("completed"), all, todo: n("todo"), in_progress: n("in_progress"), review: n("review"), completed: n("completed") } satisfies Record<MyWorkFilter, number>,
    total: found!.n,
    tasks: rows.map((t) => ({ ...withClient(t), sharedWith: (named.get(t.id) ?? []).filter((p) => p.id !== me).map((p) => p.name) })),
    projects: projectRows.map(({ description, ...p }) => ({ ...p, client: clientOf(description), openTasks: openByProject.find((o) => o.projectId === p.id)?.n ?? 0 })),
    unassigned: { total: unassignedCount!.n, tasks: unassignedRows.map(withClient) },
  };
}
