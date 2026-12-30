"use client";

import { Check, ChevronLeft, ChevronRight, DatabaseZap, ExternalLink, Eye, Pencil, Search, Upload, X } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { decideEntryAction, importDesignAction, mapClientAction, mapDesignerAction, previewDesignAction, removeDesignAction } from "@/app/crm/(app)/settings/integrations/designer-actions";
import type { DesignSheet } from "@/crm/db/schema";
import type { Plan, PlanClient, PlanEntry, PlanPerson } from "@/crm/integrations/design-sheet/plan";
import { cn } from "@/lib/utils";
import { ActionForm, ConfirmAction, SubmitButton, inputClass, type ActionState } from "./forms";
import { Badge, buttonClass, type Tone } from "./ui";

type Option = { value: string; label: string };
export type EntryRow = Omit<PlanEntry, "contentHash" | "body" | "workType" | "employeeIds">;

const STATUS: Record<PlanEntry["status"], { label: string; done: string; tone: Tone }> = {
  new: { label: "New", done: "Imported", tone: "success" },
  changed: { label: "Changed", done: "Updated", tone: "info" },
  unresolved: { label: "To resolve", done: "Not imported", tone: "warning" },
  duplicate: { label: "Duplicate", done: "Duplicate", tone: "neutral" },
  unchanged: { label: "Unchanged", done: "Unchanged", tone: "neutral" },
  ignored: { label: "Ignored", done: "Ignored", tone: "neutral" },
};
const ORDER = ["unresolved", "new", "changed", "duplicate", "unchanged", "ignored"] as const;

const showDate = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "No date");
const columnLetter = (n: number): string => (n <= 0 ? "" : columnLetter(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)));

/* ------------------------------------------------------------------ file */

async function sendWorkbook(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const res = await fetch("/crm/api/design-sheet", { method: "POST", body: fd });
    const r = (await res.json()) as { ok: boolean; message: string };
    return { ok: r.ok, message: r.message, at: Date.now() };
  } catch {
    return { ok: false, message: "The upload didn't finish. Try again.", at: Date.now() };
  }
}

const never = () => () => {};

export function WorkbookUploadForm({ hasFile }: { hasFile: boolean }) {
  // False in the server's HTML. Until the page's scripts run, a click would submit the form natively: the page reloads with ?file=… and the file is lost.
  const ready = useSyncExternalStore(never, () => true, () => false);
  return (
    <ActionForm action={sendWorkbook} resetOnSuccess className="flex flex-wrap items-end gap-2">
      <label className="min-w-0 flex-1 basis-56 text-ui font-medium">
        <span className="mb-1.5 block">{hasFile ? "Replace the workbook" : "Designer workbook (.xlsx)"}</span>
        <input type="file" name="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" required className={inputClass} />
      </label>
      {/* `disabled` is passed only when true: any other value would override the button's own busy state. */}
      <SubmitButton size="sm" variant={hasFile ? "secondary" : "primary"} pendingLabel="Reading…" {...(ready ? {} : { disabled: true })}>
        <Upload /> {hasFile ? "Replace" : "Upload"}
      </SubmitButton>
    </ActionForm>
  );
}

export function WorkbookActions({ hasFile, preview }: { hasFile: boolean; preview: { runId: string; counts: Record<string, number> } | null }) {
  const c = preview?.counts;
  const importable = !!c && c.new! + c.changed! > 0;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <ActionForm action={previewDesignAction}>
        <SubmitButton variant="secondary" size="sm" pendingLabel="Previewing…" {...(hasFile ? {} : { disabled: true })}>
          <Eye /> {preview ? "Preview again" : "Preview import"}
        </SubmitButton>
      </ActionForm>
      {importable && (
        <ConfirmAction
          action={importDesignAction}
          fields={{ previewRunId: preview!.runId }}
          label="Import previewed changes"
          icon={<DatabaseZap />}
          variant="primary"
          title="Import this preview?"
          description={`Creates ${c.projectsToCreate} projects and ${c.tasksToCreate} tasks, adds ${c.new} dated updates and changes ${c.changed}. ${c.unresolved} unresolved entries are left out and can be imported later. No notifications are sent.`}
          confirmLabel="Import"
        />
      )}
      {hasFile && <ConfirmAction action={removeDesignAction} fields={{}} label="Remove workbook" icon={<X />} variant="ghost" confirmVariant="danger" title="Remove the workbook?" description="The preview is discarded. Nothing already imported into Tasks & Projects changes, and the original stays downloadable below." confirmLabel="Remove" />}
    </div>
  );
}

/* ------------------------------------------------------------------ workbook as uploaded */

export function WorkbookTables({ sheets }: { sheets: DesignSheet[] }) {
  const [active, setActive] = useState(0);
  const [query, setQuery] = useState("");
  const sheet = sheets[Math.min(active, sheets.length - 1)]!;
  const columns = Array.from({ length: sheet.cols }, (_, i) => i + 1);
  const q = query.trim().toLowerCase();
  const rows = q ? sheet.rows.filter((r) => String(r.n) === q || Object.values(r.c).some((c) => c.v.toLowerCase().includes(q))) : sheet.rows;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div role="tablist" aria-label="Sheets" className="flex flex-wrap gap-1.5">
        {sheets.map((s, i) => (
          <button key={s.name} type="button" role="tab" aria-selected={i === active} onClick={() => setActive(i)} className={buttonClass(i === active ? "primary" : "secondary", "sm")}>
            {s.name} <span className="tabular opacity-70">{s.rows.length}</span>
          </button>
        ))}
      </div>
      <label className="relative block w-full sm:w-64">
        <span className="sr-only">Search the {sheet.name} sheet</span>
        <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-c-subtle" />
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search cells or row number" className={cn(inputClass, "pl-9")} />
      </label>
      </div>
      {/* `relative` keeps the links' screen-reader labels (absolutely positioned) inside this box; without it they stretch the whole page. */}
      <div className="c-scroll-x relative max-h-[28rem] overflow-auto rounded-lg border border-c-border" tabIndex={0} role="region" aria-label={`${sheet.name} sheet`}>
        <table className="border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-c-surface-2 text-c-subtle">
            <tr>
              <th className="border-b border-c-border px-2 py-1.5 font-medium">#</th>
              {columns.map((c) => (
                <th key={c} className="border-b border-l border-c-border px-2 py-1.5 font-medium">{columnLetter(c)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.n} className="odd:bg-c-fg/[0.015]">
                <td className="border-b border-c-divider px-2 py-1.5 align-top text-c-subtle tabular">{r.n}</td>
                {columns.map((c) => {
                  const cell = r.c[c];
                  return (
                    <td key={c} className="max-w-64 min-w-20 border-b border-l border-c-divider px-2 py-1.5 align-top break-words whitespace-pre-wrap">
                      {cell?.l ? <WebLink href={cell.l}>{cell.v || "(link)"}</WebLink> : cell?.v}
                    </td>
                  );
                })}
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={columns.length + 1} className="px-4 py-6 text-center text-ui text-c-muted">No rows match.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function WebLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={href} className="text-c-accent-text hover:underline">
      {children} <ExternalLink aria-hidden className="inline size-3 align-[-1px]" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/* ------------------------------------------------------------------ mapping */

/** Name, what it maps to, and the form: three columns on wide screens, two on tablets (form on the right), stacked on phones. */
const MAP_ROW = "grid items-center gap-x-4 gap-y-1 py-2 text-ui md:grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-[13rem_minmax(0,1fr)_auto]";
const MAP_FORM = "flex flex-wrap items-center gap-2 md:col-start-2 md:row-span-2 md:row-start-1 md:justify-end xl:col-start-3 xl:row-span-1";
const CLIENTS_SHOWN = 8;

export function PeopleMapping({ people, employees, editable }: { people: PlanPerson[]; employees: Option[]; editable: boolean }) {
  return (
    <ul className="divide-y divide-c-divider">
      {people.map((p) => (
        <li key={p.key} className={MAP_ROW}>
          <span className="font-medium">
            {p.name} <span className="font-normal text-c-subtle tabular">· {p.entries} entries</span>
          </span>
          <span className="min-w-0">
            {p.state === "link" ? <>→ {p.employeeName} {!p.decided && <span className="text-c-subtle">(matched by name)</span>}</> : p.state === "ignore" ? <span className="text-c-muted">Left out of the import</span> : <span className="text-c-danger">{p.reason}</span>}
          </span>
          {editable && (
            <ActionForm key={`${p.state}-${p.employeeId}-${p.decided}`} action={mapDesignerAction} className={MAP_FORM}>
              <input type="hidden" name="key" value={p.key} />
              <select name="target" aria-label={`Employee for ${p.name}`} defaultValue={p.state === "ignore" ? "ignore" : p.employeeId ?? ""} className={cn(inputClass, "min-w-0 flex-1 pr-8 md:w-56 md:flex-none")}>
                <option value="">Choose…</option>
                <option value="auto">Match by name</option>
                <option value="ignore">Leave this name out</option>
                {employees.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              <SubmitButton size="sm" variant="secondary">Save</SubmitButton>
            </ActionForm>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ClientMapping({ clients, projects, editable }: { clients: PlanClient[]; projects: Option[]; editable: boolean }) {
  const [all, setAll] = useState(false);
  // Clients that still need a project come first, so the short list never hides them behind settled ones.
  const ordered = [...clients].sort((a, b) => Number(b.state === "unresolved") - Number(a.state === "unresolved"));
  return (
    <>
    <ul className="divide-y divide-c-divider">
      {ordered.map((c, i) => (
        // Hidden rather than left out, so an unsaved choice survives “Show fewer”.
        <li key={c.key} className={!all && i >= CLIENTS_SHOWN ? "hidden" : MAP_ROW}>
          <span className="min-w-0">
            <span className="font-medium">{c.name}</span>
            <span className="block text-xs text-c-subtle">{c.sheets.join(", ")} · {c.entries} entries</span>
          </span>
          <span className="min-w-0">
            {c.state === "create" ? <>New project <strong className="font-medium">{c.projectName}</strong></> : c.state === "link" ? <>→ {c.projectName}</> : c.state === "ignore" ? <span className="text-c-muted">Not imported</span> : <span className="text-c-danger">Choose a project</span>}
            {c.state !== "link" && c.similar.length > 0 && <span className="block text-xs text-c-muted">Already in the CRM: {c.similar.join(", ")}</span>}
          </span>
          {editable && <ClientForm key={`${c.state}-${c.projectId}-${c.projectName}`} client={c} projects={projects} />}
        </li>
      ))}
    </ul>
    {clients.length > CLIENTS_SHOWN && (
      <button type="button" aria-expanded={all} onClick={() => setAll(!all)} className={buttonClass("secondary", "sm", "mt-2")}>
        {all ? "Show fewer clients" : `Show all ${clients.length} clients`}
      </button>
    )}
    </>
  );
}

function ClientForm({ client: c, projects }: { client: PlanClient; projects: Option[] }) {
  const [target, setTarget] = useState(c.state === "unresolved" ? "" : c.state === "link" ? c.projectId! : c.state);
  return (
    <ActionForm action={mapClientAction} className={MAP_FORM}>
      <input type="hidden" name="key" value={c.key} />
      <select name="target" aria-label={`Project for ${c.name}`} value={target} onChange={(e) => setTarget(e.target.value)} className={cn(inputClass, "min-w-0 flex-1 basis-full pr-8 md:w-48 md:flex-none md:basis-auto")}>
        <option value="">Choose…</option>
        <option value="create">Create a new project</option>
        <option value="ignore">Don&apos;t import this client</option>
        {projects.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {target === "create" && <input name="projectName" aria-label={`New project name for ${c.name}`} defaultValue={c.state === "link" ? `${c.name} – Design` : c.projectName} maxLength={200} className={cn(inputClass, "min-w-0 flex-1 basis-40 md:w-48 md:flex-none md:basis-auto")} />}
      <SubmitButton size="sm" variant="secondary">Save</SubmitButton>
    </ActionForm>
  );
}

/* ------------------------------------------------------------------ entries */

const PAGE = 25;

export function EntriesTable({ entries, tasks, crmTasks, employees, mode }: { entries: EntryRow[]; tasks: Plan["tasks"]; crmTasks: Option[]; employees: Option[]; mode: "preview" | "import" }) {
  const counts = useMemo(() => Object.fromEntries(ORDER.map((s) => [s, entries.filter((e) => e.status === s).length])), [entries]);
  const [status, setStatus] = useState<string>(counts.unresolved && mode === "preview" ? "unresolved" : "all");
  const [sheet, setSheet] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const sheets = [...new Set(entries.map((e) => e.sheet))];
  const q = query.trim().toLowerCase();
  const shown = entries.filter((e) => (status === "all" || e.status === status) && (sheet === "all" || e.sheet === sheet) && (!q || `${e.client} ${e.work} ${e.designers.join(" ")} ${e.cell} ${e.taskTitle ?? ""}`.toLowerCase().includes(q)));
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const current = Math.min(page, pages - 1);
  const reset = () => setPage(0);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap gap-1.5">
        {(["all", ...ORDER] as const).map((s) => (
          <button key={s} type="button" aria-pressed={status === s} onClick={() => { setStatus(s); reset(); }} className={buttonClass(status === s ? "primary" : "secondary", "sm")}>
            {s === "all" ? "All" : mode === "import" ? STATUS[s].done : STATUS[s].label} <span className="tabular opacity-70">{s === "all" ? entries.length : counts[s]}</span>
          </button>
        ))}
        </div>
        <div className="flex w-full gap-2 xl:w-auto">
        <select aria-label="Sheet" value={sheet} onChange={(e) => { setSheet(e.target.value); reset(); }} className={cn(inputClass, "w-36 shrink-0 pr-8")}>
          <option value="all">All sheets</option>
          {sheets.map((s) => <option key={s}>{s}</option>)}
        </select>
        <label className="relative min-w-0 flex-1 xl:w-64 xl:flex-none">
          <span className="sr-only">Search entries</span>
          <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-c-subtle" />
          <input type="search" value={query} onChange={(e) => { setQuery(e.target.value); reset(); }} placeholder="Client, work, designer or cell" className={cn(inputClass, "pl-9")} />
        </label>
        </div>
      </div>

      <ul className="divide-y divide-c-divider rounded-lg border border-c-border">
        {shown.slice(current * PAGE, (current + 1) * PAGE).map((e) => {
          const st = STATUS[e.status];
          const canDecide = mode === "preview" && (e.status !== "unchanged") && !(e.status === "changed" && !e.decision);
          return (
            <li key={e.ref} className="space-y-1 px-4 py-2.5 text-ui">
              {/* Phone: status and date on one line, the rest below. Tablet: columns, with the task under the work. Wide: one row. */}
              <div className="flex flex-wrap items-start gap-x-4 gap-y-1 md:grid md:grid-cols-[5.5rem_9rem_5.5rem_minmax(0,1fr)_6.5rem] xl:grid-cols-[5.5rem_10rem_6rem_minmax(0,1fr)_minmax(0,1fr)_6.5rem]">
                <span><Badge tone={st.tone}>{mode === "import" ? st.done : st.label}</Badge></span>
                <span className="order-1 min-w-0 basis-full md:order-none md:row-span-2 xl:row-span-1">
                  <span className="block font-medium">{e.client}</span>
                  <span className="block text-xs text-c-subtle">{e.sheet} · {e.cell}</span>
                </span>
                <span className="ml-auto tabular md:ml-0">{showDate(e.finalDate)}</span>
                <span className="order-2 min-w-0 basis-full md:order-none">
                  <span className="block break-words">{e.work || <span className="text-c-subtle">No work details</span>}</span>
                  <span className="block text-xs text-c-muted">
                    {e.employeeNames.join(", ") || e.designers.join(", ") || "No designer"}
                    {e.links.map((l, i) => <span key={l}> · <WebLink href={l}>{e.links.length > 1 ? `Link ${i + 1}` : "Link"}</WebLink></span>)}
                  </span>
                </span>
                <span className="order-3 min-w-0 flex-1 text-xs text-c-muted md:order-none md:col-start-4 md:row-start-2 xl:col-start-5 xl:row-start-1">
                  {e.taskTitle && e.status !== "duplicate" && e.status !== "ignored" && (
                    <>{e.status === "unchanged" ? "In task" : e.status === "changed" ? (mode === "import" ? "Updated its entry in" : "Updates its entry in") : mode === "import" && e.status === "new" ? (e.createsTask ? "Created task" : "Added to") : e.createsTask ? "Creates task" : "Adds an update to"} <strong className="font-medium text-c-fg">{e.taskTitle}</strong></>
                  )}
                  {e.decision && <span className="mt-0.5 flex items-center gap-1"><Check aria-hidden className="size-3" /> Your decision</span>}
                </span>
                {canDecide && (
                  <button type="button" aria-expanded={open === e.ref} onClick={() => setOpen(open === e.ref ? null : e.ref)} className={buttonClass(e.status === "unresolved" ? "secondary" : "ghost", "sm", "order-4 md:order-none md:col-start-5 md:row-start-1 md:justify-self-end xl:col-start-6")}>
                    <Pencil /> {e.status === "unresolved" ? "Resolve" : "Change"}
                  </button>
                )}
              </div>
              {e.issues.map((i) => <p key={i.code + i.text} className="text-xs text-c-danger">{i.text}</p>)}
              {e.before && <p className="text-xs text-c-muted">Was: {showDate(e.before.date)} · {e.before.designers.join(", ") || "no designer"} · {e.before.work || "no details"}{e.before.links.join() !== e.links.join() ? " · link changed" : ""}</p>}
              {e.notes.length > 0 && <p className="text-xs text-c-subtle">{e.notes.join(" ")}</p>}
              {open === e.ref && canDecide && <EntryForm entry={e} tasks={tasks.filter((t) => t.clientKey === e.clientKey)} crmTasks={crmTasks} employees={employees} onSaved={() => setOpen(null)} />}
            </li>
          );
        })}
        {!shown.length && <li className="px-4 py-6 text-center text-ui text-c-muted">No entries match.</li>}
      </ul>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-ui text-c-muted">
          <span className="tabular">Page {current + 1} of {pages}</span>
          <button type="button" disabled={!current} onClick={() => setPage(current - 1)} className={buttonClass("secondary", "sm")}><ChevronLeft /> Previous</button>
          <button type="button" disabled={current >= pages - 1} onClick={() => setPage(current + 1)} className={buttonClass("secondary", "sm")}>Next <ChevronRight /></button>
        </div>
      )}
    </div>
  );
}

function EntryForm({ entry: e, tasks, crmTasks, employees, onSaved }: { entry: EntryRow; tasks: Plan["tasks"]; crmTasks: Option[]; employees: Option[]; onSaved: () => void }) {
  const imported = !!e.before;
  const [action, setAction] = useState(imported ? "keep_crm" : e.decision && e.decision !== "use_sheet" ? e.decision : "update");
  const actions: [string, string][] = imported
    ? [["keep_crm", "Keep the CRM's version"], ["use_sheet", "Use the workbook's version"]]
    : [["update", "Add a dated update to a task"], ["task", "Create a task"], ["ignore", "Don't import"], ...(e.decision ? [["auto", "Clear my decision"] as [string, string]] : [])];
  const details = action === "update" || action === "task" || action === "use_sheet";
  // Unresolved names and clients are settled in the mapping lists, for all their entries at once.
  const mapping = e.issues.some((i) => ["unknown_designer", "ambiguous_designer", "client_unresolved"].includes(i.code));
  return (
    <ActionForm action={decideEntryAction} onSuccess={onSaved} className="flex flex-wrap items-end gap-3 rounded-lg border border-c-border bg-c-surface-2 p-3">
      <input type="hidden" name="ref" value={e.ref} />
      <label className="max-w-full text-xs font-medium">
        <span className="mb-1 block">What to do</span>
        <select name="action" value={action} onChange={(ev) => setAction(ev.target.value)} className={cn(inputClass, "w-60 max-w-full pr-8")}>
          {actions.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </label>
      {action === "task" && (
        <label className="min-w-0 flex-1 basis-56 text-xs font-medium">
          <span className="mb-1 block">Task title</span>
          <input name="title" required maxLength={200} defaultValue={e.createsTask ? e.taskTitle ?? "" : ""} placeholder="What the work is" className={inputClass} />
        </label>
      )}
      {action === "update" && (
        <label className="min-w-0 flex-1 basis-56 text-xs font-medium">
          <span className="mb-1 block">Task</span>
          <select name="target" defaultValue={tasks.some((t) => t.key === e.taskKey) ? e.taskKey! : ""} className={cn(inputClass, "pr-8")}>
            <option value="">Choose…</option>
            {tasks.length > 0 && <optgroup label={`${e.client}: tasks in this import`}>{tasks.map((t) => <option key={t.key} value={t.key}>{t.title}{t.taskId ? "" : " (new)"}</option>)}</optgroup>}
            {crmTasks.length > 0 && <optgroup label="Tasks already in the CRM">{crmTasks.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</optgroup>}
          </select>
        </label>
      )}
      {details && (
        <label className="max-w-full text-xs font-medium">
          <span className="mb-1 block">Date</span>
          <input type="date" name="date" defaultValue={e.finalDate ?? ""} className={cn(inputClass, "w-40 max-w-full")} />
        </label>
      )}
      {details && !e.designers.length && (
        <label className="max-w-full text-xs font-medium">
          <span className="mb-1 block">Designer</span>
          <select name="employeeId" defaultValue="" className={cn(inputClass, "w-52 max-w-full pr-8")}>
            <option value="">Not named</option>
            {employees.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
      )}
      <SubmitButton size="sm">Save</SubmitButton>
      {mapping && <p className="w-full text-xs text-c-muted">Choose the designer or project under “Designers” or “Clients” above first; that settles every entry with the same name.</p>}
    </ActionForm>
  );
}
