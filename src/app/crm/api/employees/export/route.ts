import { can, getViewer } from "@/crm/auth/dal";
import { audit } from "@/crm/lib/audit";
import { csvStreamResponse, type CsvCell } from "@/crm/lib/csv";
import { exportEmployeeBatches } from "@/crm/services/employees";

const HEADER: CsvCell[] = [
  "Employee code",
  "First name",
  "Last name",
  "Official email",
  "Department",
  "Designation",
  "Reports to",
  "Role",
  "Employment type",
  "Status",
  "Joining date",
];

/**
 * CSV export of the directory with the current filters. Work details only — no personal or salary data.
 * Streamed in batches, so a large directory is never held in memory all at once.
 */
export async function GET(request: Request) {
  const viewer = await getViewer();
  if (!viewer) return new Response("Sign in required.", { status: 401 });
  if (!can(viewer, "employees.view_all")) return new Response("Forbidden.", { status: 403 });

  const sp = new URL(request.url).searchParams;
  const pick = (k: string) => sp.get(k)?.slice(0, 100) || undefined;
  const filters = { q: pick("q"), department: pick("department"), role: pick("role"), status: pick("status") };
  let sent = 0;

  return csvStreamResponse(
    `midis-employees-${new Date().toISOString().slice(0, 10)}.csv`,
    HEADER,
    async function* () {
      try {
        for await (const batch of exportEmployeeBatches(viewer, filters)) {
          yield batch.map((r) => [
            r.employeeCode,
            r.firstName,
            r.lastName,
            r.officialEmail,
            r.department,
            r.designation,
            r.managerName,
            r.role,
            r.employmentType,
            r.employmentStatus,
            r.joiningDate,
          ]);
          sent += batch.length;
        }
      } catch (e) {
        // A read failed. Log it and record the outcome, so the audit trail doesn't show a complete export.
        // The underlying database error only: the query wrapper's own message repeats the query's parameters (names, search text).
        const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
        console.error(`[crm export] employee export failed after ${sent} rows: ${cause instanceof Error ? `${cause.name}: ${cause.message}` : "unknown error"}`);
        await audit({
          actorUserId: viewer.userId,
          action: "employee.export_failed",
          entityType: "employee",
          summary: `Employee CSV export failed after ${sent} records`,
        }).catch(() => {});
        throw e;
      }
    },
    (count) => audit({ actorUserId: viewer.userId, action: "employee.export", entityType: "employee", summary: `Exported ${count} employee records to CSV` }),
  );
}
