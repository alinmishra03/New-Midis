import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { db, type Tx } from "@/crm/db";
import { departments, designSheetAliases, designSheetRecords, designSheetRuns, designSheetUploads, employees, projectMembers, projects, taskComments, tasks, users, type DesignDecision } from "@/crm/db/schema";
import { AppError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import { deleteStored, putPrivateObject } from "@/crm/lib/storage";
import { zonedToInstant } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { extractEntries, isEmptyTitle, isWorkSheet, nameKey, sheetProblem, WORK_SHEETS } from "./parse";
import { buildPlan, type Plan, type PlanEntry, type Snapshot } from "./plan";
import { readWorkbook, WorkbookError, XLSX_MAX_BYTES } from "./xlsx";

/*
 * Designer Work import: one workbook → preview → confirmed import into
 * Tasks & Projects. Super Admin only, one-way, and separate from the
 * Development sheet import (its tables and code are not used here).
 *
 * - Nothing is written to projects or tasks before a confirmed import, which
 *   recomputes the plan inside its transaction and refuses to run unless it is
 *   exactly the previewed one.
 * - Nothing is ever deleted, no task field is changed after creation, and an
 *   update edited in the CRM is only overwritten if a Super Admin says so.
 * - No notifications or emails are sent.
 */

const ENTITY = { entityType: "integration", entityId: "design_sheet" } as const;
const LOCK = 7_140_014; // this import's advisory lock

export function assertSuperAdmin(viewer: Viewer) {
  if (viewer.role.key !== "super_admin") throw new ForbiddenError("Only a Super Admin can manage the Designer Work import.");
}

/** One change at a time: uploads, decisions, previews and imports wait for each other. */
const locked = <T>(work: (tx: Tx) => Promise<T>) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK})`);
    return work(tx);
  });

export function isDesignSchemaMissing(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) if (x.code === "42P01" || x.code === "42703") return true;
  return false;
}

const currentUpload = (tx: Tx) => tx.query.designSheetUploads.findFirst({ where: eq(designSheetUploads.state, "current") });

/* ------------------------------------------------------------------ uploads */

export async function uploadWorkbook(viewer: Viewer, file: { name: string; size: number; bytes: () => Promise<ArrayBuffer> }) {
  assertSuperAdmin(viewer);
  if (!/\.xlsx$/i.test(file.name)) throw new AppError(`“${file.name}” isn't an .xlsx workbook. In Google Sheets use File → Download → Microsoft Excel (.xlsx).`);
  if (!file.size) throw new AppError("The file is empty.");
  if (file.size > XLSX_MAX_BYTES) throw new AppError(`The workbook is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${XLSX_MAX_BYTES / 1024 / 1024} MB.`);
  const bytes = new Uint8Array(await file.bytes());
  if (bytes.byteLength !== file.size) throw new AppError("The upload was incomplete. Try again.");
  let sheets;
  try {
    sheets = readWorkbook(bytes);
  } catch (e) {
    if (e instanceof WorkbookError) throw new AppError(e.message);
    throw e;
  }
  const work = sheets.filter((s) => isWorkSheet(s.name));
  if (!work.length) throw new AppError(`This doesn't look like the designer workbook: it has none of the sheets ${WORK_SHEETS.join(", ")}.`);
  const problem = work.map(sheetProblem).find(Boolean);
  if (problem) throw new AppError(problem);
  const absent = WORK_SHEETS.filter((w) => !work.some((s) => nameKey(s.name) === nameKey(w)));

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const uploadedAt = new Date();
  const blobKey = `crm/design-imports/${uploadedAt.toISOString().replace(/[-:.]/g, "")}-${sha256}.xlsx`;
  const fileName = file.name.replace(/[\u0000-\u001f]/g, "").slice(0, 200);
  await putPrivateObject(blobKey, bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  try {
    const replaced = await locked(async (tx) => {
      const [old] = await tx.update(designSheetUploads).set({ state: "replaced" }).where(eq(designSheetUploads.state, "current")).returning({ id: designSheetUploads.id, fileName: designSheetUploads.fileName });
      const [row] = await tx.insert(designSheetUploads).values({ fileName, sizeBytes: file.size, sha256, sheets, blobKey, uploadedById: viewer.userId, uploadedAt }).returning({ id: designSheetUploads.id });
      await audit({ actorUserId: viewer.userId, ...ENTITY, action: old ? "design_sheet.replace" : "design_sheet.upload", summary: old ? `Replaced the designer workbook “${old.fileName}” with “${fileName}”` : `Uploaded the designer workbook “${fileName}”`, metadata: { uploadId: row!.id, sha256, sizeBytes: file.size, sheets: sheets.map((s) => s.name), ...(old ? { replacedUploadId: old.id } : {}) } }, tx);
      return !!old;
    });
    return { fileName, sheets: sheets.map((s) => s.name), absent, replaced };
  } catch (e) {
    // Not recorded: remove only the object written just above.
    await deleteStored(blobKey).catch(() => console.error(`[design-import] couldn't remove the unrecorded original (key=${blobKey})`));
    throw e;
  }
}

export async function removeWorkbook(viewer: Viewer) {
  assertSuperAdmin(viewer);
  await locked(async (tx) => {
    const [old] = await tx.update(designSheetUploads).set({ state: "removed" }).where(eq(designSheetUploads.state, "current")).returning({ id: designSheetUploads.id, fileName: designSheetUploads.fileName, sha256: designSheetUploads.sha256 });
    if (!old) throw new AppError("There's no workbook to remove.");
    await audit({ actorUserId: viewer.userId, ...ENTITY, action: "design_sheet.remove", summary: `Removed the designer workbook “${old.fileName}” (nothing in Tasks & Projects changed)`, metadata: { uploadId: old.id, sha256: old.sha256 } }, tx);
  });
}

/* ------------------------------------------------------------------ plan */

const LINK_TEXT = /https?:\/\/[^\s<>"')\]]+/g;

async function snapshot(tx: Tx): Promise<Snapshot> {
  const emps = await tx.select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, department: departments.name }).from(employees).leftJoin(departments, eq(departments.id, employees.departmentId)).where(ne(employees.employmentStatus, "exited")).orderBy(employees.firstName, employees.id);
  const projs = await tx.select({ id: projects.id, name: projects.name, code: projects.code }).from(projects).orderBy(projects.name, projects.id);
  const taskRows = await tx.select({ id: tasks.id, title: tasks.title, projectId: tasks.projectId }).from(tasks).orderBy(tasks.title, tasks.id);
  const records = await tx.select().from(designSheetRecords).orderBy(designSheetRecords.createdAt, designSheetRecords.id);
  const aliases = await tx.select().from(designSheetAliases);
  const ownIds = new Set(records.map((r) => r.commentId).filter((x): x is string => !!x));
  const withLinks = await tx.select({ id: taskComments.id, body: taskComments.body, title: tasks.title }).from(taskComments).innerJoin(tasks, eq(tasks.id, taskComments.taskId)).where(sql`${taskComments.body} ~* 'https?://'`).orderBy(taskComments.createdAt, taskComments.id);
  const described = await tx.select({ body: tasks.description, title: tasks.title }).from(tasks).where(sql`${tasks.description} ~* 'https?://'`).orderBy(tasks.createdAt, tasks.id);
  const crmLinks = new Map<string, string>();
  const note = (body: string, title: string) => {
    for (const l of body.match(LINK_TEXT) ?? []) if (!crmLinks.has(l)) crmLinks.set(l, `task “${title}”`);
  };
  for (const c of withLinks) if (!ownIds.has(c.id)) note(c.body, c.title);
  for (const t of described) note(t.body ?? "", t.title);
  const own = ownIds.size ? await tx.select({ id: taskComments.id, body: taskComments.body }).from(taskComments).where(inArray(taskComments.id, [...ownIds])) : [];
  return {
    employees: emps.map((e) => ({ id: e.id, firstName: e.firstName, name: `${e.firstName} ${e.lastName}`.trim(), department: e.department })),
    projects: projs,
    tasks: taskRows,
    records,
    aliases,
    comments: new Map(own.map((c) => [c.id, c.body])),
    crmLinks,
  };
}

async function planFor(tx: Tx, upload: typeof designSheetUploads.$inferSelect): Promise<Plan> {
  return buildPlan(extractEntries(upload.sheets), await snapshot(tx));
}

/** Records a run. Only the newest run keeps its full plan. */
async function saveRun(tx: Tx, viewer: Viewer, upload: typeof designSheetUploads.$inferSelect, mode: "preview" | "import", plan: Plan) {
  await tx.update(designSheetRuns).set({ plan: null }).where(isNotNull(designSheetRuns.plan));
  const [run] = await tx.insert(designSheetRuns).values({ mode, status: "succeeded", uploadId: upload.id, fileName: upload.fileName, planHash: plan.hash, plan, counts: plan.counts, actorUserId: viewer.userId, createdAt: new Date() }).returning({ id: designSheetRuns.id });
  return run!.id;
}

const latestRun = (tx: Tx) => tx.query.designSheetRuns.findFirst({ orderBy: [desc(designSheetRuns.createdAt), desc(designSheetRuns.id)], where: eq(designSheetRuns.status, "succeeded") });

export async function previewWorkbook(viewer: Viewer) {
  assertSuperAdmin(viewer);
  return locked(async (tx) => {
    const upload = await currentUpload(tx);
    if (!upload) throw new AppError("Upload the designer workbook first.");
    const plan = await planFor(tx, upload);
    return { runId: await saveRun(tx, viewer, upload, "preview", plan), plan };
  });
}

/* ------------------------------------------------------------------ decisions */

/** Runs a change to the mapping against the current preview, then previews again so the page always shows its effect. */
async function decide(viewer: Viewer, change: (tx: Tx, plan: Plan) => Promise<string>) {
  assertSuperAdmin(viewer);
  return locked(async (tx) => {
    const upload = await currentUpload(tx);
    const run = await latestRun(tx);
    if (!upload || !run?.plan || run.mode !== "preview" || run.uploadId !== upload.id) throw new AppError("The preview is out of date. Preview again first.");
    const summary = await change(tx, run.plan as Plan);
    await audit({ actorUserId: viewer.userId, ...ENTITY, action: "design_sheet.review", summary }, tx);
    await saveRun(tx, viewer, upload, "preview", await planFor(tx, upload));
  });
}

const upsertAlias = (tx: Tx, v: Omit<typeof designSheetAliases.$inferInsert, "id" | "updatedAt">) => {
  const values = { employeeId: null, projectId: null, projectName: null, ...v };
  return tx.insert(designSheetAliases).values(values).onConflictDoUpdate({ target: [designSheetAliases.kind, designSheetAliases.alias], set: { ...values, updatedAt: new Date() } });
};

/** A designer name → an employee, or import without that name. "auto" goes back to matching by name. */
export async function mapPerson(viewer: Viewer, key: string, target: string) {
  return decide(viewer, async (tx, plan) => {
    const p = plan.people.find((x) => x.key === key);
    if (!p) throw new AppError("That name isn't in the workbook any more. Preview again.");
    if (target === "auto") {
      await tx.delete(designSheetAliases).where(and(eq(designSheetAliases.kind, "person"), eq(designSheetAliases.alias, key)));
      return `Designer name “${p.name}” set back to automatic matching`;
    }
    if (target === "ignore") {
      await upsertAlias(tx, { kind: "person", alias: key, mode: "ignore", createdById: viewer.userId });
      return `Designer name “${p.name}” will be left out of the import`;
    }
    const e = await tx.query.employees.findFirst({ where: and(eq(employees.id, target), ne(employees.employmentStatus, "exited")), columns: { id: true, firstName: true, lastName: true } });
    if (!e) throw new AppError("Choose a current employee.");
    await upsertAlias(tx, { kind: "person", alias: key, mode: "link", employeeId: e.id, createdById: viewer.userId });
    return `Mapped the designer name “${p.name}” to ${e.firstName} ${e.lastName}`.trim();
  });
}

/** A client heading → an existing project, a new one, or not imported. */
export async function mapClient(viewer: Viewer, key: string, target: string, newName?: string) {
  return decide(viewer, async (tx, plan) => {
    const c = plan.clients.find((x) => x.key === key);
    if (!c) throw new AppError("That client isn't in the workbook any more. Preview again.");
    if (target === "ignore") {
      await upsertAlias(tx, { kind: "client", alias: key, mode: "ignore", createdById: viewer.userId });
      return `Client “${c.name}” will not be imported`;
    }
    if (target === "create") {
      const projectName = (newName?.trim() || `${c.name} – Design`).slice(0, 200);
      await upsertAlias(tx, { kind: "client", alias: key, mode: "create", projectName, createdById: viewer.userId });
      return `Client “${c.name}” gets a new project “${projectName}”`;
    }
    const p = await tx.query.projects.findFirst({ where: eq(projects.id, target), columns: { id: true, name: true, code: true } });
    if (!p) throw new AppError("Choose a project.");
    await upsertAlias(tx, { kind: "client", alias: key, mode: "link", projectId: p.id, createdById: viewer.userId });
    return `Mapped the client “${c.name}” to the project ${p.name} (${p.code})`;
  });
}

export type EntryInput = { action: "auto" | "task" | "update" | "ignore" | "use_sheet" | "keep_crm"; title?: string; target?: string; date?: string; employeeId?: string };

/** What to do with one entry. The decision holds only while the entry's content stays as it is now. */
export async function decideEntry(viewer: Viewer, ref: string, input: EntryInput) {
  return decide(viewer, async (tx, plan) => {
    const e = plan.entries.find((x) => x.ref === ref);
    if (!e) throw new AppError("That entry isn't in the workbook any more. Preview again.");
    const where = `${e.sheet} ${e.cell} (${e.client})`;
    const rec = e.recordId ? await tx.query.designSheetRecords.findFirst({ where: eq(designSheetRecords.id, e.recordId) }) : undefined;
    const by = { decidedById: viewer.userId, updatedAt: new Date() };

    if (rec?.importedAt) {
      if (input.action !== "use_sheet" && input.action !== "keep_crm") throw new AppError("This entry is already imported. Choose whether to keep the CRM's version or use the workbook's.");
      if (e.status !== "unresolved" && e.status !== "changed") throw new AppError("This entry hasn't changed in the workbook.");
      if (input.action === "keep_crm") {
        await tx.update(designSheetRecords).set({ contentHash: e.contentHash, source: sourceOf(e), decision: null, ...by }).where(eq(designSheetRecords.id, rec.id));
        return `Kept the CRM's version of ${where}`;
      }
      await tx.update(designSheetRecords).set({ decision: { action: "use_sheet", contentHash: e.contentHash, ...(input.date ? { date: input.date } : {}) }, ...by }).where(eq(designSheetRecords.id, rec.id));
      return `The workbook's version of ${where} will replace the edited update`;
    }

    if (input.action === "auto") {
      if (rec) await tx.delete(designSheetRecords).where(eq(designSheetRecords.id, rec.id));
      return `Cleared the decision for ${where}`;
    }
    if (input.action === "use_sheet" || input.action === "keep_crm") throw new AppError("This entry hasn't been imported yet.");
    const decision: DesignDecision = { action: input.action, contentHash: e.contentHash };
    if (input.action !== "ignore") {
      if (!e.date && !input.date) throw new AppError("This entry has no date in the workbook. Enter one.");
      if (input.date) decision.date = input.date;
      if (input.employeeId) decision.employeeId = input.employeeId;
    }
    if (input.action === "task") {
      const title = input.title?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
      if (isEmptyTitle(title, [...e.designers, ...plan.people.map((p) => p.name)])) throw new AppError("Enter a task title that says what the work is, not only a name or a date.");
      decision.title = title;
    }
    if (input.action === "update") {
      const t = input.target ?? "";
      if (t.startsWith("id:")) {
        if (!/^id:[0-9a-f-]{36}$/i.test(t) || !(await tx.query.tasks.findFirst({ where: eq(tasks.id, t.slice(3)), columns: { id: true } }))) throw new AppError("Choose an existing task.");
      } else if (!plan.tasks.some((x) => x.key === t && x.clientKey === e.clientKey)) throw new AppError("Choose the task to add this update to.");
      decision.target = t;
    }
    await tx
      .insert(designSheetRecords)
      .values({ sourceRef: e.ref, contentHash: e.contentHash, source: sourceOf(e), decision, decidedById: viewer.userId })
      .onConflictDoUpdate({ target: designSheetRecords.sourceRef, set: { contentHash: e.contentHash, source: sourceOf(e), decision, ...by } });
    return input.action === "ignore" ? `${where} will not be imported` : input.action === "task" ? `${where} creates the task “${decision.title}”` : `${where} is added to a chosen task`;
  });
}

const sourceOf = (e: PlanEntry) => ({ sheet: e.sheet, cell: e.cell, client: e.client, clientKey: e.clientKey, date: e.date, work: e.work, links: e.links, designers: e.designers });

/* ------------------------------------------------------------------ import */

export async function importWorkbook(viewer: Viewer, previewRunId: string) {
  assertSuperAdmin(viewer);
  const company = await getCompany();
  try {
    return await locked(async (tx) => {
      const run = await latestRun(tx);
      if (!run || run.id !== previewRunId || run.mode !== "preview") throw new AppError("Something changed after this preview. Preview again before importing.");
      const upload = await currentUpload(tx);
      if (!upload || run.uploadId !== upload.id) throw new AppError("The workbook changed since the preview. Preview again before importing.");
      const plan = await planFor(tx, upload);
      if (plan.hash !== run.planHash) throw new AppError("Tasks, projects or employees changed in the CRM since the preview. Preview again before importing.");
      if (!plan.counts.new && !plan.counts.changed) throw new AppError("There's nothing new to import.");
      await apply(tx, viewer, plan, company.timezone);
      await saveRun(tx, viewer, upload, "import", plan);
      await audit({ actorUserId: viewer.userId, ...ENTITY, action: "design_sheet.import", summary: `Imported the designer workbook “${upload.fileName}”: ${plan.counts.projectsToCreate} projects and ${plan.counts.tasksToCreate} tasks created, ${plan.counts.new} dated updates added, ${plan.counts.changed} updated`, metadata: { uploadId: upload.id, sha256: upload.sha256, ...plan.counts } }, tx);
      return plan.counts;
    });
  } catch (e) {
    if (!(e instanceof AppError)) {
      console.error(`[design-import] failed: ${e instanceof Error ? e.name : "error"}`);
      await db.insert(designSheetRuns).values({ mode: "import", status: "failed", fileName: "", error: "The import failed unexpectedly. Nothing was changed.", actorUserId: viewer.userId }).catch(() => undefined);
      throw new AppError("The import failed unexpectedly. Nothing was changed.");
    }
    throw e;
  }
}

async function apply(tx: Tx, viewer: Viewer, plan: Plan, timezone: string) {
  const at = (date: string) => zonedToInstant(date, "12:00", timezone);
  const adding = plan.entries.filter((e) => e.status === "new");
  const changing = plan.entries.filter((e) => e.status === "changed");
  const design = await tx.query.departments.findFirst({ where: or(eq(departments.code, "DES"), eq(departments.name, "Design")), columns: { id: true } });

  /* projects: only for clients that need a new task */
  const projectOf = new Map(plan.clients.filter((c) => c.projectId).map((c) => [c.key, c.projectId!]));
  const codes = new Set((await tx.select({ code: projects.code }).from(projects)).map((p) => p.code));
  for (const c of plan.clients) {
    if (c.state !== "create" || !plan.tasks.some((t) => !t.taskId && t.clientKey === c.key)) continue;
    const base = `DES-${c.key.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 14) || "CLIENT"}`;
    let code = base;
    for (let i = 2; codes.has(code); i++) code = `${base}-${i}`;
    codes.add(code);
    const [p] = await tx.insert(projects).values({ name: c.projectName, code, status: "active", departmentId: design?.id ?? null, description: `Design work for ${c.name}. Created by the Designer Work import (${c.sheets.join(", ")}).` }).returning({ id: projects.id });
    projectOf.set(c.key, p!.id);
    await upsertAlias(tx, { kind: "client", alias: c.key, mode: "link", projectId: p!.id, createdById: viewer.userId });
    await audit({ actorUserId: viewer.userId, action: "project.import", entityType: "project", entityId: p!.id, summary: `Created project “${c.projectName}” from the designer workbook` }, tx);
  }

  /* tasks */
  const taskOf = new Map<string, string>();
  for (const t of plan.tasks) {
    if (t.taskId) {
      taskOf.set(t.key, t.taskId);
      continue;
    }
    // The workbook has no completion or approval that could be trusted per client, so none is recorded.
    const client = plan.clients.find((c) => c.key === t.clientKey)!;
    const [row] = await tx.insert(tasks).values({ projectId: projectOf.get(t.clientKey)!, title: t.title, description: `Imported from the designer workbook (${client.name}). Each day's work and links are in the comments. Completion and approval are not taken from the workbook.`, status: "in_progress", assigneeId: t.assigneeId }).returning({ id: tasks.id });
    taskOf.set(t.key, row!.id);
    await audit({ actorUserId: viewer.userId, action: "task.import", entityType: "task", entityId: row!.id, summary: `Created from the designer workbook (${t.updates} dated update${t.updates === 1 ? "" : "s"})` }, tx);
  }

  /* one dated update per new entry */
  const now = new Date();
  const newRows = adding.map((e) => ({ e, id: randomUUID(), taskId: taskOf.get(e.taskKey!)! }));
  for (let i = 0; i < newRows.length; i += 200) {
    const part = newRows.slice(i, i + 200);
    await tx.insert(taskComments).values(part.map(({ e, id, taskId }) => ({ id, taskId, authorId: e.employeeIds[0] ?? viewer.employee?.id ?? null, body: e.body!, createdAt: at(e.finalDate!) })));
    const set = { contentHash: sql`excluded.content_hash`, source: sql`excluded.source`, taskKey: sql`excluded.task_key`, taskId: sql`excluded.task_id`, commentId: sql`excluded.comment_id`, appliedBody: sql`excluded.applied_body`, importedAt: now, updatedAt: now };
    await tx
      .insert(designSheetRecords)
      .values(part.map(({ e, id, taskId }) => ({ sourceRef: e.ref, contentHash: e.contentHash, source: sourceOf(e), taskKey: e.taskKey, taskId, commentId: id, appliedBody: e.body, importedAt: now })))
      .onConflictDoUpdate({ target: designSheetRecords.sourceRef, set });
  }

  /* entries that changed in the workbook: their own update is rewritten; the task itself is left alone */
  for (const e of changing) {
    const rec = (await tx.query.designSheetRecords.findFirst({ where: eq(designSheetRecords.id, e.recordId!) }))!;
    await tx.update(taskComments).set({ body: e.body!, createdAt: at(e.finalDate!), ...(e.employeeIds[0] ? { authorId: e.employeeIds[0] } : {}) }).where(eq(taskComments.id, rec.commentId!));
    if (rec.taskId) await audit({ actorUserId: viewer.userId, action: "task.import_update", entityType: "task", entityId: rec.taskId, summary: `Updated the ${e.finalDate} design update from the designer workbook` }, tx);
  }
  // Imported entries follow their row if its date, heading or sheet was corrected.
  const refOf = new Map((await tx.select({ id: designSheetRecords.id, ref: designSheetRecords.sourceRef }).from(designSheetRecords)).map((x) => [x.id, x.ref]));
  for (const e of plan.entries) {
    if (!e.recordId || (e.status !== "changed" && e.status !== "unchanged")) continue;
    if (e.status === "unchanged" && refOf.get(e.recordId) === e.ref) continue;
    await tx.delete(designSheetRecords).where(and(eq(designSheetRecords.sourceRef, e.ref), ne(designSheetRecords.id, e.recordId)));
    await tx.update(designSheetRecords).set({ sourceRef: e.ref, source: sourceOf(e), decision: null, updatedAt: now, ...(e.status === "changed" ? { contentHash: e.contentHash, appliedBody: e.body } : {}) }).where(eq(designSheetRecords.id, e.recordId));
  }

  /* everyone named on the work can open its project */
  const touched = [...newRows.map(({ e, taskId }) => ({ e, taskId })), ...changing.filter((e) => e.taskId).map((e) => ({ e, taskId: e.taskId! }))];
  if (touched.length) {
    const projectByTask = new Map((await tx.select({ id: tasks.id, projectId: tasks.projectId }).from(tasks).where(inArray(tasks.id, [...new Set(touched.map((x) => x.taskId))]))).map((t) => [t.id, t.projectId]));
    const members = new Map<string, { projectId: string; employeeId: string }>();
    for (const { e, taskId } of touched) for (const employeeId of e.employeeIds) {
      const projectId = projectByTask.get(taskId);
      if (projectId) members.set(`${projectId}|${employeeId}`, { projectId, employeeId });
    }
    if (members.size) await tx.insert(projectMembers).values([...members.values()]).onConflictDoNothing();
  }
}

/* ------------------------------------------------------------------ read side */

export async function designOverview(viewer: Viewer) {
  assertSuperAdmin(viewer);
  const [upload, history, runs, emps, projs, taskRows] = await Promise.all([
    db.query.designSheetUploads.findFirst({ where: eq(designSheetUploads.state, "current") }),
    db.select({ id: designSheetUploads.id, state: designSheetUploads.state, fileName: designSheetUploads.fileName, sizeBytes: designSheetUploads.sizeBytes, uploadedAt: designSheetUploads.uploadedAt, by: users.email }).from(designSheetUploads).leftJoin(users, eq(users.id, designSheetUploads.uploadedById)).orderBy(desc(designSheetUploads.uploadedAt)).limit(10),
    db.select({ id: designSheetRuns.id, mode: designSheetRuns.mode, status: designSheetRuns.status, uploadId: designSheetRuns.uploadId, fileName: designSheetRuns.fileName, counts: designSheetRuns.counts, error: designSheetRuns.error, createdAt: designSheetRuns.createdAt, by: users.email }).from(designSheetRuns).leftJoin(users, eq(users.id, designSheetRuns.actorUserId)).where(or(eq(designSheetRuns.mode, "import"), isNotNull(designSheetRuns.plan))).orderBy(desc(designSheetRuns.createdAt)).limit(10),
    db.select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, department: departments.name }).from(employees).leftJoin(departments, eq(departments.id, employees.departmentId)).where(ne(employees.employmentStatus, "exited")).orderBy(employees.firstName),
    db.select({ id: projects.id, name: projects.name, code: projects.code }).from(projects).orderBy(projects.name),
    db.select({ id: tasks.id, title: tasks.title, project: projects.name }).from(tasks).leftJoin(projects, eq(projects.id, tasks.projectId)).orderBy(projects.name, tasks.title),
  ]);
  const withPlan = await db.query.designSheetRuns.findFirst({ where: and(eq(designSheetRuns.status, "succeeded"), isNotNull(designSheetRuns.plan)), orderBy: desc(designSheetRuns.createdAt) });
  // A plan is shown only for the workbook it was made from: replacing or removing the file invalidates it.
  const current = upload && withPlan?.uploadId === upload.id ? { id: withPlan.id, mode: withPlan.mode as "preview" | "import", at: withPlan.createdAt, plan: withPlan.plan as Plan } : null;
  return {
    upload: upload ?? null,
    history,
    runs,
    current,
    employees: emps.map((e) => ({ value: e.id, label: `${e.firstName} ${e.lastName}`.trim() + (e.department ? ` (${e.department})` : "") })),
    projects: projs.map((p) => ({ value: p.id, label: `${p.name} (${p.code})` })),
    tasks: taskRows.map((t) => ({ value: `id:${t.id}`, label: `${t.project ?? "No project"} · ${t.title}` })),
  };
}
