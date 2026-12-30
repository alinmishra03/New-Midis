import { Download } from "lucide-react";
import { ClientMapping, EntriesTable, PeopleMapping, WorkbookActions, WorkbookTables, WorkbookUploadForm, type EntryRow } from "@/components/crm/designer-work";
import { Badge, buttonClass, Card, CardBody, CardHeader, Notice, StatCard, Table, TBody, THead } from "@/components/crm/ui";
import type { Viewer } from "@/crm/auth/dal";
import { extractEntries, isWorkSheet, referenceRows } from "@/crm/integrations/design-sheet/parse";
import type { PlanEntry } from "@/crm/integrations/design-sheet/plan";
import { designOverview, isDesignSchemaMissing } from "@/crm/integrations/design-sheet/service";
import { formatDate, formatDateTime } from "@/crm/lib/time";

/** Only what the browser shows. */
function forBrowser(entry: PlanEntry): EntryRow {
  const e: Partial<PlanEntry> = { ...entry };
  for (const k of ["contentHash", "body", "workType", "employeeIds"] as const) delete e[k];
  return e as EntryRow;
}

/**
 * Settings → Integrations → Designer Work (Super Admin only; the page checks
 * this and so does every service call). Loads on its own: if it can't, the
 * Development sheet import above keeps working.
 */
export async function DesignerWork({ viewer, tz }: { viewer: Viewer; tz: string }) {
  let data: Awaited<ReturnType<typeof designOverview>>;
  try {
    data = await designOverview(viewer);
  } catch (e) {
    if (!isDesignSchemaMissing(e)) console.error(`[design-import] couldn't load the section: ${e instanceof Error ? e.name : "error"}`);
    return (
      <Card id="designer-work">
        <CardHeader title="Designer Work" />
        <CardBody>
          <Notice tone="warning">{isDesignSchemaMissing(e) ? "Designer Work isn't set up in this database yet: its migration (0014) hasn't been applied. The Development sheet import above isn't affected." : "Designer Work couldn't be loaded. Refresh the page to try again."}</Notice>
        </CardBody>
      </Card>
    );
  }
  const { upload, current, history, runs, employees, projects, tasks } = data;
  const plan = current?.plan ?? null;
  const editable = current?.mode === "preview";
  const c = plan?.counts;
  const entries = upload ? extractEntries(upload.sheets) : [];
  const reference = upload ? upload.sheets.filter((s) => !isWorkSheet(s.name)).map((s) => ({ name: s.name, rows: referenceRows(s, entries) })) : [];
  const open = plan ? plan.people.filter((p) => p.state === "unresolved").length + plan.clients.filter((x) => x.state === "unresolved").length : 0;

  return (
    <>
      <Card id="designer-work" className="scroll-mt-20">
        <CardHeader title="Designer Work" description="One-way import of the designer workbook into Tasks & Projects. Separate from the Development sheet above. Nothing in the CRM is ever deleted." action={upload ? <Badge tone="success" dot>Uploaded</Badge> : <Badge tone="neutral" dot>No workbook</Badge>} />
        <CardBody className="space-y-4">
          <WorkbookUploadForm hasFile={!!upload} />
          {upload && (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-ui text-c-muted">
              <span className="font-medium text-c-fg">{upload.fileName}</span> {(upload.sizeBytes / 1024).toFixed(0)} KB · {upload.sheets.map((s) => s.name).join(", ")} · {formatDateTime(upload.uploadedAt, tz)}
              <a href={`/crm/api/design-sheet/${upload.id}`} download className={buttonClass("secondary", "sm")}><Download /> Download original</a>
            </p>
          )}
          <WorkbookActions hasFile={!!upload} preview={current?.mode === "preview" ? { runId: current.id, counts: plan!.counts } : null} />
          {upload && !current && <p className="text-ui text-c-muted">Preview to see the proposed mapping. A preview is only valid for the workbook it was made from.</p>}
          {c && current && (
            <div className="space-y-3 border-t border-c-border pt-4">
              <p className="text-sm font-semibold">{editable ? "Preview: nothing has been imported yet" : "Import result"} · {formatDateTime(current.at, tz)}</p>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <StatCard label={editable ? "New entries" : "Updates added"} value={c.new!} tone="success" />
                <StatCard label={editable ? "To resolve" : "Not imported"} value={c.unresolved!} tone={c.unresolved ? "warning" : "success"} hint="shown with sheet and cell" />
                <StatCard label="Changed in the workbook" value={c.changed!} />
                <StatCard label="Unchanged" value={c.unchanged!} hint="already imported" />
                <StatCard label="Duplicates" value={c.duplicate!} hint="counted once" />
                <StatCard label="Ignored" value={c.ignored!} />
                <StatCard label={editable ? "Projects to create" : "Projects created"} value={c.projectsToCreate!} />
                <StatCard label={editable ? "Tasks to create" : "Tasks created"} value={c.tasksToCreate!} />
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      {plan && current && (
        <>
          <Card>
            <CardHeader title="Designers and clients" description="Each client heading becomes a project, and each designer name an employee. Designers become members of the projects they worked on." action={open ? <Badge tone="warning">{open} to resolve</Badge> : undefined} />
            <CardBody className="space-y-5">
              <section aria-label="Designers"><h3 className="text-sm font-semibold">Designers</h3><PeopleMapping people={plan.people} employees={employees} editable={editable} /></section>
              <section aria-label="Clients"><h3 className="text-sm font-semibold">Clients</h3><ClientMapping clients={plan.clients} projects={projects} editable={editable} /></section>
            </CardBody>
          </Card>
          <Card>
            <CardHeader title={editable ? "Proposed entries" : "Imported entries"} description="Each entry becomes one dated update. If the cell names the work, it goes to a task for that work; if it only has a date or file name, it goes to the client's running design task." />
            <CardBody>
              <EntriesTable key={current.mode} entries={plan.entries.map(forBrowser)} tasks={plan.tasks} crmTasks={tasks} employees={employees} mode={current.mode} />
              {plan.missing.length > 0 && (
                <details className="mt-4 text-ui">
                  <summary className="cursor-pointer text-c-muted">{plan.missing.length} imported entries are no longer in the workbook. Their tasks and updates stay in the CRM.</summary>
                  <ul className="mt-2 space-y-1 text-xs text-c-muted">{plan.missing.map((m) => <li key={m.recordId}>{m.sheet} {m.cell} · {m.client} · {formatDate(m.date)} · {m.work || "no details"}</li>)}</ul>
                </details>
              )}
            </CardBody>
          </Card>
        </>
      )}

      {upload && (
        <Card>
          <CardHeader title="Workbook as uploaded" description="Every sheet with its embedded links. The file itself is never changed." />
          <CardBody><WorkbookTables sheets={upload.sheets} /></CardBody>
        </Card>
      )}

      {reference.length > 0 && (
        <Card>
          <CardHeader title={reference.map((r) => r.name).join(", ")} description="For reference only: these sheets have no dates, so nothing in them is imported. “Seems to be” shows the client heading an entry looks like." />
          <CardBody className="grid gap-5 lg:grid-cols-3">
            {reference.map((r) => (
              <section key={r.name} aria-label={r.name}>
                <h3 className="mb-2 text-sm font-semibold">{r.name} <span className="font-normal text-c-subtle tabular">{r.rows.length}</span></h3>
                <ul className="max-h-80 space-y-1.5 overflow-auto pr-2 text-ui">
                  {r.rows.map((x) => (
                    <li key={x.cell}>
                      <span className="mr-2 inline-block w-8 text-xs text-c-subtle tabular">{x.cell}</span>
                      {x.heading && <span className="text-c-muted">{x.heading}: </span>}{x.text}
                      {x.status && <> <Badge>{x.status}</Badge></>}
                      <span className="block pl-10 text-xs text-c-subtle">{x.matches.length ? `Seems to be ${x.matches.join(", ")}` : "No matching client heading"}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </CardBody>
        </Card>
      )}

      {(runs.length > 0 || history.length > 0) && (
        <Card>
          <CardHeader title="Designer Work history" description="Recent imports, the latest preview, and every workbook uploaded." />
          <Table>
            <THead><tr><th>When</th><th>By</th><th>What</th><th>File</th><th>Result</th></tr></THead>
            <TBody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap">{formatDateTime(r.createdAt, tz)}</td>
                  <td>{r.by ?? "—"}</td>
                  <td>{r.mode === "import" ? "Import" : "Preview"}</td>
                  <td>{r.fileName || "—"}</td>
                  <td>{r.status === "failed" ? <Badge tone="danger">{r.error ?? "Failed"}</Badge> : `${r.counts?.new ?? 0} new, ${r.counts?.changed ?? 0} changed, ${r.counts?.unresolved ?? 0} unresolved`}</td>
                </tr>
              ))}
              {history.map((h) => (
                <tr key={h.id}>
                  <td className="whitespace-nowrap">{formatDateTime(h.uploadedAt, tz)}</td>
                  <td>{h.by ?? "—"}</td>
                  <td>Upload</td>
                  <td>{h.fileName}</td>
                  <td className="flex items-center gap-2"><Badge tone={h.state === "current" ? "success" : "neutral"}>{h.state === "current" ? "Current" : h.state === "replaced" ? "Replaced" : "Removed"}</Badge><a href={`/crm/api/design-sheet/${h.id}`} download className="text-c-accent-text hover:underline">Download</a></td>
                </tr>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
    </>
  );
}
