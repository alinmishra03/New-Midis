import type { DesignDecision, designSheetAliases, designSheetRecords } from "@/crm/db/schema";
import { formatDate } from "@/crm/lib/time";
import { hash, isEmptyTitle, nameKey, titleFrom, type Issue, type SourceEntry } from "./parse";

/*
 * Turns workbook entries into a proposed import. Pure: the same workbook,
 * decisions and CRM state always give the same plan, so an import can check
 * it is applying exactly what was previewed.
 *
 * Mapping: client heading → project; each entry → one dated update (a task
 * comment). The task is
 *   - the client's task for that kind of work, when the cell names one
 *     (“Acme Posts”, “Birch Email Template”), or
 *   - the client's running “design work” task, when the cell has only dates,
 *     names or file names. A date or a designer's name never becomes a title.
 */

export type RecordRow = typeof designSheetRecords.$inferSelect;
export type AliasRow = typeof designSheetAliases.$inferSelect;
export type Emp = { id: string; name: string; firstName: string; department: string | null };
export type Snapshot = {
  employees: Emp[];
  projects: { id: string; name: string; code: string }[];
  /** Tasks that decisions or earlier imports refer to. */
  tasks: { id: string; title: string; projectId: string | null }[];
  records: RecordRow[];
  aliases: AliasRow[];
  /** Current text of the comments this import wrote. */
  comments: Map<string, string>;
  /** Links found in tasks and comments that this import didn't write → where. */
  crmLinks: Map<string, string>;
};

export type EntryStatus = "new" | "changed" | "unchanged" | "duplicate" | "unresolved" | "ignored";
export type PlanEntry = SourceEntry & {
  status: EntryStatus;
  /** Record this entry continues (set when it was imported or decided on before). */
  recordId: string | null;
  finalDate: string | null;
  employeeIds: string[];
  employeeNames: string[];
  taskKey: string | null;
  taskTitle: string | null;
  /** True for the entry whose import creates the task. */
  createsTask: boolean;
  taskId: string | null;
  body: string | null;
  before: { date: string | null; work: string; links: string[]; designers: string[] } | null;
  decision: DesignDecision["action"] | null;
};
export type PlanTask = { key: string; title: string; clientKey: string; taskId: string | null; assigneeId: string | null; updates: number };
export type PlanClient = { key: string; name: string; sheets: string[]; entries: number; state: "create" | "link" | "ignore" | "unresolved"; projectId: string | null; projectName: string; similar: string[]; decided: boolean };
export type PlanPerson = { key: string; name: string; entries: number; state: "link" | "ignore" | "unresolved"; employeeId: string | null; employeeName: string | null; reason: string | null; decided: boolean };
export type Missing = { recordId: string; sheet: string; cell: string; client: string; date: string | null; work: string; taskId: string | null };
export type Plan = { entries: PlanEntry[]; tasks: PlanTask[]; clients: PlanClient[]; people: PlanPerson[]; missing: Missing[]; counts: Record<string, number>; hash: string };

const runningKey = (clientKey: string) => `${clientKey}|running`;

/** “Yearly Report” → “Acme – Yearly Report”; titles that already name the client stay as written. */
const withClient = (title: string, client: string) => {
  const t = nameKey(title);
  return client.split(/\s+/).some((w) => nameKey(w).length >= 3 && t.includes(nameKey(w).slice(0, 4))) || t.includes(nameKey(client).slice(0, 4)) ? title : `${client} – ${title}`;
};

export function matchPerson(name: string, employees: Emp[]): { employee: Emp } | { reason: string } {
  const k = nameKey(name);
  const full = employees.filter((e) => nameKey(e.name) === k);
  const found = full.length ? full : employees.filter((e) => nameKey(e.firstName) === k);
  if (found.length === 1) return { employee: found[0]! };
  if (!found.length) return { reason: `No current employee is called “${name}”.` };
  return { reason: `${found.length} employees could be “${name}”: ${found.map((e) => `${e.name}${e.department ? ` (${e.department})` : ""}`).join(", ")}.` };
}

export function buildPlan(source: SourceEntry[], s: Snapshot): Plan {
  const employees = new Map(s.employees.map((e) => [e.id, e]));
  const projects = new Map(s.projects.map((p) => [p.id, p]));
  const tasksById = new Map(s.tasks.map((t) => [t.id, t]));
  const alias = new Map(s.aliases.map((a) => [`${a.kind}|${a.alias}`, a]));

  /* ---- people ---- */
  const people = new Map<string, PlanPerson>();
  for (const e of source)
    for (const name of e.designers) {
      const key = nameKey(name);
      const p = people.get(key);
      if (p) {
        p.entries++;
        continue;
      }
      const a = alias.get(`person|${key}`);
      const base = { key, name, entries: 1, employeeId: null, employeeName: null, reason: null };
      if (a?.mode === "ignore") people.set(key, { ...base, state: "ignore", decided: true });
      else if (a?.employeeId && employees.has(a.employeeId)) people.set(key, { ...base, state: "link", employeeId: a.employeeId, employeeName: employees.get(a.employeeId)!.name, decided: true });
      else {
        const m = matchPerson(name, s.employees);
        people.set(key, "employee" in m ? { ...base, state: "link", employeeId: m.employee.id, employeeName: m.employee.name, decided: false } : { ...base, state: "unresolved", reason: m.reason, decided: false });
      }
    }

  /* ---- match entries to earlier records ---- */
  const byRef = new Map(s.records.map((r) => [r.sourceRef, r]));
  const presentRefs = new Set(source.map((e) => e.ref));
  const vanished = s.records.filter((r) => r.importedAt && !presentRefs.has(r.sourceRef));
  const claimed = new Set<string>();
  const signature = (x: { work: string; links: string[] }) => (x.links.length || x.work ? hash(x.work.toLowerCase(), [...x.links].sort()) : null);
  // A renamed heading (“Brich metals” → “Birch Metals”) keeps the project and tasks it already has.
  const canon = new Map<string, string>();
  for (const r of s.records) if (r.importedAt && r.taskKey && !r.taskKey.startsWith("id:")) canon.set(r.source.clientKey, r.taskKey.split("|")[0]!);
  const known = new Set(canon.keys());
  for (const e of source) {
    if (known.has(e.clientKey) || canon.has(e.clientKey) || !e.links.length || alias.has(`client|${e.clientKey}`)) continue;
    const r = vanished.find((x) => x.source.clientKey !== e.clientKey && x.source.date === e.date && signature(x.source) === signature(e));
    if (r) canon.set(e.clientKey, canon.get(r.source.clientKey) ?? r.source.clientKey);
  }
  const canonical = (clientKey: string) => canon.get(clientKey) ?? clientKey;

  /* ---- clients ---- */
  const clients = new Map<string, PlanClient>();
  for (const e of source) {
    const c = clients.get(e.clientKey);
    if (c) {
      c.entries++;
      if (!c.sheets.includes(e.sheet)) c.sheets.push(e.sheet);
      continue;
    }
    const a = alias.get(`client|${e.clientKey}`) ?? alias.get(`client|${canonical(e.clientKey)}`);
    const same = s.projects.filter((p) => nameKey(p.name) === e.clientKey);
    const similar = s.projects.filter((p) => e.clientKey.length >= 4 && nameKey(p.name).includes(e.clientKey)).map((p) => `${p.name} (${p.code})`);
    const defaultName = `${e.client} – Design`;
    const base = { key: e.clientKey, name: e.client, sheets: [e.sheet], entries: 1, similar, projectId: null, projectName: a?.projectName || defaultName, decided: !!a };
    if (a?.mode === "ignore") clients.set(e.clientKey, { ...base, state: "ignore" });
    else if (a?.mode === "link") {
      const p = a.projectId ? projects.get(a.projectId) : undefined;
      clients.set(e.clientKey, p ? { ...base, state: "link", projectId: p.id, projectName: `${p.name} (${p.code})` } : { ...base, state: "unresolved", decided: false });
    } else if (a?.mode === "create") clients.set(e.clientKey, { ...base, state: "create" });
    // The CRM already has a project with exactly this name, or with the name we'd use: a person chooses.
    else clients.set(e.clientKey, { ...base, state: same.length || s.projects.some((p) => nameKey(p.name) === nameKey(defaultName)) ? "unresolved" : "create" });
  }

  const tasks = new Map<string, PlanTask>();
  const taskOfKey = new Map<string, string>();
  const deletedKeys = new Set<string>();
  for (const r of s.records) if (r.taskKey && r.importedAt) {
    if (r.taskId && tasksById.has(r.taskId)) taskOfKey.set(r.taskKey, r.taskId);
    else deletedKeys.add(r.taskKey);
  }

  const seen = new Map<string, SourceEntry>();
  const entries: PlanEntry[] = source.map((e) => {
    const client = clients.get(e.clientKey)!;
    const issues = [...e.issues];
    const notes = [...e.notes];
    const out: PlanEntry = { ...e, issues, notes, status: "new", recordId: null, finalDate: e.date, employeeIds: [], employeeNames: [], taskKey: null, taskTitle: null, createsTask: false, taskId: null, body: null, before: null, decision: null };

    let rec = byRef.get(e.ref);
    if (!rec?.importedAt) {
      // An entry imported earlier whose date, heading or sheet has since been corrected: the same work, not new work.
      const sig = signature(e);
      const moved = sig ? vanished.filter((r) => !claimed.has(r.id) && signature(r.source) === sig && (r.source.links.length > 0 || r.source.clientKey === e.clientKey || r.source.date === e.date)) : [];
      if (moved.length === 1) {
        rec = moved[0]!;
        claimed.add(rec.id);
        notes.push(`Imported earlier from ${rec.source.sheet} ${rec.source.cell} (${rec.source.client}, ${rec.source.date ? formatDate(rec.source.date) : "no date"}).`);
      } else if (moved.length > 1) issues.push({ code: "possible_move", text: "This may be work that was imported earlier from another row or column." });
    }
    out.recordId = rec?.id ?? null;
    const decision = rec?.decision && rec.decision.contentHash === e.contentHash ? rec.decision : null;
    out.decision = decision?.action ?? null;

    // The same client, date and content twice in the workbook (e.g. the same client on two sheets).
    const dupKey = hash(e.clientKey, e.date, e.links.length ? [...e.links].sort() : e.work.toLowerCase(), e.links.length ? "" : e.designers.map(nameKey).sort());
    const first = seen.get(dupKey);
    if (!first) seen.set(dupKey, e);
    else if (!rec?.importedAt && !decision) {
      out.status = "duplicate";
      const sameDesigners = hash(first.designers.map(nameKey).sort()) === hash(e.designers.map(nameKey).sort());
      notes.push(`Same client, date and content as ${first.sheet} ${first.cell}; counted once.${sameDesigners ? "" : ` The designers differ there: ${first.designers.join(", ") || "none"}.`}`);
      return out;
    }

    /* people */
    const blocked: Issue[] = [];
    for (const name of e.designers) {
      const p = people.get(nameKey(name))!;
      if (p.state === "link" && !out.employeeIds.includes(p.employeeId!)) {
        out.employeeIds.push(p.employeeId!);
        out.employeeNames.push(p.employeeName!);
      } else if (p.state === "unresolved") blocked.push({ code: /employees could be/.test(p.reason!) ? "ambiguous_designer" : "unknown_designer", text: p.reason! });
    }
    if (decision?.employeeId && employees.has(decision.employeeId) && !out.employeeIds.length) {
      out.employeeIds.push(decision.employeeId);
      out.employeeNames.push(employees.get(decision.employeeId)!.name);
    }
    out.finalDate = decision?.date ?? e.date;

    const body = () =>
      [
        `Design update · ${formatDate(out.finalDate)}`,
        `Designer${out.employeeNames.length === 1 ? "" : "s"}: ${out.employeeNames.join(", ") || "not named in the workbook"}`,
        `Work: ${e.work || "no details in the workbook"}`,
        ...e.links.map((l) => `Link: ${l}`),
        ...(e.rowStatus ? [`Row status in the workbook: ${e.rowStatus}`] : []),
        `Source: ${e.sheet}, ${e.client}, ${e.cell}`,
      ].join("\n");

    /* already imported */
    if (rec?.importedAt) {
      out.taskKey = rec.taskKey;
      out.taskId = rec.taskId;
      out.taskTitle = rec.taskId ? (tasksById.get(rec.taskId)?.title ?? null) : null;
      out.status = "unchanged";
      out.issues = [];
      if (!rec.commentId) {
        notes.push("Its update was deleted in the CRM; it isn't added again.");
        return out;
      }
      if (rec.contentHash === e.contentHash) return out;
      out.before = { date: rec.source.date, work: rec.source.work, links: rec.source.links, designers: rec.source.designers };
      const current = s.comments.get(rec.commentId);
      const edited = current !== rec.appliedBody;
      out.issues = [...issues.filter((i) => !decision && i.code !== "no_details" && i.code !== "no_designer"), ...blocked, ...(edited && decision?.action !== "use_sheet" ? [{ code: "edited_in_crm" as const, text: "This entry changed in the workbook and its update was edited in the CRM." }] : [])];
      if (!out.finalDate && !out.issues.some((i) => i.code === "no_date")) out.issues.push({ code: "no_date", text: "This entry needs a date." });
      out.status = out.issues.length ? "unresolved" : "changed";
      out.body = body();
      return out;
    }

    if (client.state === "ignore" || decision?.action === "ignore") {
      out.status = "ignored";
      out.issues = [];
      return out;
    }

    /* target task */
    let title = `${e.client} – design work`;
    let key = runningKey(canonical(e.clientKey));
    if (decision?.action === "task") {
      title = decision.title!;
      key = `${canonical(e.clientKey)}|title:${nameKey(title)}`;
    } else if (decision?.action === "update" && decision.target) {
      if (decision.target.startsWith("id:")) {
        const t = tasksById.get(decision.target.slice(3));
        key = decision.target;
        title = t?.title ?? "";
        if (t) out.taskId = t.id;
        else blocked.push({ code: "target_missing", text: "The task chosen for this entry no longer exists." });
      } else {
        key = decision.target;
        if (key !== runningKey(canonical(e.clientKey))) title = "";
      }
    } else if (e.workType) {
      const words = titleFrom(e.work, e.designers);
      if (!isEmptyTitle(words, e.designers)) [title, key] = [withClient(words, e.client), `${canonical(e.clientKey)}|type:${e.workType}`];
    }
    out.taskKey = key;
    out.taskTitle = title;
    if (!out.taskId) out.taskId = taskOfKey.get(key) ?? null;
    if (!out.taskId && deletedKeys.has(key) && decision?.action !== "task") blocked.push({ code: "task_deleted", text: "The task this work belongs to was deleted in the CRM. Create a new task, add it to another one, or ignore it." });
    if (client.state === "unresolved") blocked.push({ code: "client_unresolved", text: client.similar.length ? `The CRM already has ${client.similar.join(", ")}. Choose the project for “${e.client}”.` : `Choose the project for “${e.client}”.` });
    if (!decision) {
      const where = e.links.map((l) => s.crmLinks.get(l)).find(Boolean);
      if (where) issues.push({ code: "already_in_crm", text: `This link is already in the CRM (${where}).` });
    }
    // A decision settles the entry's own questions; names, projects and deleted tasks still have to be settled.
    out.issues = [...(decision ? [] : issues), ...blocked];
    if (!out.finalDate && !out.issues.some((i) => i.code === "no_date")) out.issues.push({ code: "no_date", text: "This entry needs a date." });
    out.status = out.issues.length ? "unresolved" : "new";
    out.body = body();
    return out;
  });

  /* ---- tasks the new entries need ---- */
  const titleOf = new Map<string, string>();
  for (const e of entries) if (e.taskKey && e.taskTitle && !titleOf.has(e.taskKey)) titleOf.set(e.taskKey, e.taskTitle);
  const designersOf = new Map<string, Set<string>>();
  for (const e of entries) {
    if (e.status !== "new") continue;
    const key = e.taskKey!;
    let t = tasks.get(key);
    if (!t) {
      const title = e.taskId ? tasksById.get(e.taskId)!.title : titleOf.get(key);
      if (!title) {
        // Told to join a planned task that no other entry creates any more.
        e.status = "unresolved";
        e.issues.push({ code: "target_missing", text: "The task chosen for this entry is no longer planned. Choose again." });
        continue;
      }
      tasks.set(key, (t = { key, title, clientKey: e.clientKey, taskId: e.taskId, assigneeId: null, updates: 0 }));
      e.createsTask = !e.taskId;
    }
    e.taskTitle = t.title;
    t.updates++;
    const set = designersOf.get(key) ?? new Set();
    e.employeeIds.forEach((x) => set.add(x));
    designersOf.set(key, set);
  }
  // One designer throughout → assignee. Several → unassigned (all become project members); nobody is singled out.
  for (const t of tasks.values()) if (!t.taskId && designersOf.get(t.key)?.size === 1) t.assigneeId = [...designersOf.get(t.key)!][0]!;

  const missing: Missing[] = vanished.filter((r) => !claimed.has(r.id)).map((r) => ({ recordId: r.id, sheet: r.source.sheet, cell: r.source.cell, client: r.source.client, date: r.source.date, work: r.source.work, taskId: r.taskId }));
  const n = (st: EntryStatus) => entries.filter((e) => e.status === st).length;
  const newTasks = [...tasks.values()].filter((t) => !t.taskId);
  const usedClients = new Set(newTasks.map((t) => t.clientKey));
  const counts = {
    entries: entries.length,
    new: n("new"),
    changed: n("changed"),
    unchanged: n("unchanged"),
    duplicate: n("duplicate"),
    unresolved: n("unresolved"),
    ignored: n("ignored"),
    missing: missing.length,
    tasksToCreate: newTasks.length,
    projectsToCreate: [...clients.values()].filter((c) => c.state === "create" && usedClients.has(c.key)).length,
  };
  const plan = { entries, tasks: [...tasks.values()], clients: [...clients.values()], people: [...people.values()], missing, counts };
  return { ...plan, hash: hash(plan.entries.map((e) => [e.ref, e.status, e.recordId, e.contentHash, e.taskKey, e.taskId, e.finalDate, e.employeeIds, e.body, e.issues.map((i) => i.code)]), plan.tasks, plan.clients.map((c) => [c.key, c.state, c.projectId, c.projectName]), counts) };
}
