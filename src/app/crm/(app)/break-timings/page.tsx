import { Coffee, Filter } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BreakDialog } from "@/components/crm/break-forms";
import { inputClass, SearchInput } from "@/components/crm/forms";
import { Badge, ButtonLink, Card, EmptyState, FilterBar, Notice, PageHeader, PersonCell, ResultCount, Table, TBody, THead, buttonClass } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import { canManageBreaks } from "@/crm/auth/feature-roles";
import { formatClock, formatDate, formatDateTime, formatMinutes, shiftLabel } from "@/crm/lib/time";
import { breakTypeLabel, listEmployeeBreaks } from "@/crm/services/break-schedules";
import { getCompany } from "@/crm/services/company";

export const metadata: Metadata = { title: "Break Timings" };

const one = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 100) : undefined);
const SHOW = ["all", "configured", "unconfigured"] as const;

/**
 * Super Admin only. Everyone else gets the CRM's 404, so the page doesn't
 * confirm it exists; the data functions and the save action refuse them
 * independently.
 */
export default async function BreakTimingsPage({ searchParams }: PageProps<"/crm/break-timings">) {
  const viewer = await requireViewer();
  if (!canManageBreaks(viewer)) notFound();
  const sp = await searchParams;
  const showParam = one(sp.show);
  const show = (SHOW as readonly string[]).includes(showParam ?? "") ? (showParam as (typeof SHOW)[number]) : "all";
  const q = one(sp.q);
  const [rows, company] = await Promise.all([listEmployeeBreaks(viewer, { q, show }), getCompany()]);
  const configured = rows.filter((r) => r.breaks.length).length;

  return (
    <>
      <PageHeader title="Break Timings" description="Planned break periods for each employee. Only Super Admins can see and change this page." />
      <Notice tone="info" className="mb-5">
        Break timings are a schedule for reference. Saving them does not change shifts, check-in or check-out, late marks, attendance status or working hours.
      </Notice>

      <Card>
        <FilterBar role="search">
          <SearchInput name="q" defaultValue={q} placeholder="Search by name, employee ID or department" aria-label="Search employees" />
          <select name="show" defaultValue={show} aria-label="Which employees" className={`${inputClass} sm:w-52`}>
            <option value="all">All current employees</option>
            <option value="configured">With break timings</option>
            <option value="unconfigured">Without break timings</option>
          </select>
          <button type="submit" className={buttonClass("secondary")}>
            <Filter /> Filter
          </button>
          {(q || show !== "all") && (
            <ButtonLink href="/crm/break-timings" variant="ghost">
              Clear
            </ButtonLink>
          )}
          <ResultCount>
            {rows.length} {rows.length === 1 ? "employee" : "employees"}
            {show === "all" && rows.length > 0 ? ` · ${configured} with breaks` : ""}
          </ResultCount>
        </FilterBar>

        {rows.length ? (
          <Table className="[&_table]:min-w-0 sm:[&_table]:min-w-[52rem]">
            <THead>
              <tr>
                <th>Employee</th>
                <th className="hidden sm:table-cell">Employee ID</th>
                <th>Break schedule</th>
                <th className="hidden lg:table-cell">Last updated</th>
                <th className="hidden text-right sm:table-cell">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </THead>
            <TBody>
              {rows.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="max-w-[16rem] !align-top">
                    <PersonCell name={r.name} sub={<><span className="sm:hidden">{r.employeeCode}{r.designation || r.department ? " · " : ""}</span>{[r.designation, r.department].filter(Boolean).join(" · ")}</>} photoFileId={r.photoFileId} href={`/crm/employees/${r.id}`} />
                    {r.shift && (
                      <p className="mt-1.5 pl-11 text-xs text-c-subtle">
                        {shiftLabel(r.shift)} · allowance {formatMinutes(r.shift.breakAllowanceMinutes)}
                      </p>
                    )}
                  </td>
                  <td className="tabular hidden !align-top text-c-muted sm:table-cell">{r.employeeCode}</td>
                  <td className="!align-top">
                    {r.breaks.length ? (
                      <ul className="space-y-1.5">
                        {r.breaks.map((b) => (
                          <li key={b.id} className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${b.isActive ? "" : "opacity-60"}`}>
                            <Badge tone={b.isActive ? "accent" : "neutral"}>{breakTypeLabel(b.breakType)}</Badge>
                            {b.label && <span className="text-c-fg">{b.label}</span>}
                            <span className="tabular text-c-fg">
                              {formatClock(b.startTime)} – {formatClock(b.endTime)}
                            </span>
                            <span className="tabular text-xs text-c-muted">{formatMinutes(b.durationMinutes)}</span>
                            {b.effectiveFrom && <span className="text-xs text-c-subtle">from {formatDate(b.effectiveFrom)}</span>}
                            {!b.isActive && <Badge>Inactive</Badge>}
                            <BreakDialog
                              employee={{ id: r.id, name: r.name, code: r.employeeCode }}
                              initial={{ id: b.id, breakType: b.breakType, label: b.label, startTime: b.startTime, endTime: b.endTime, effectiveFrom: b.effectiveFrom, isActive: b.isActive, version: b.updatedAt.toISOString() }}
                            />
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="text-c-subtle">No break timings set</span>
                    )}
                    <div className="mt-2 sm:hidden">
                      <BreakDialog employee={{ id: r.id, name: r.name, code: r.employeeCode }} />
                    </div>
                    {r.lastUpdatedAt && (
                      <p className="mt-2 text-xs text-c-subtle lg:hidden">
                        Updated {formatDateTime(r.lastUpdatedAt, company.timezone)}
                        {r.lastUpdatedByName ? ` by ${r.lastUpdatedByName}` : ""}
                      </p>
                    )}
                  </td>
                  <td className="hidden !align-top text-ui text-c-muted lg:table-cell">
                    {r.lastUpdatedAt ? (
                      <>
                        <span className="tabular block">{formatDateTime(r.lastUpdatedAt, company.timezone)}</span>
                        {r.lastUpdatedByName && <span className="block text-xs text-c-subtle">by {r.lastUpdatedByName}</span>}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="hidden !align-top text-right sm:table-cell">
                    <BreakDialog employee={{ id: r.id, name: r.name, code: r.employeeCode }} />
                  </td>
                </tr>
              ))}
            </TBody>
          </Table>
        ) : (
          <EmptyState
            icon={<Coffee />}
            title={q || show !== "all" ? "No employees match those filters" : "No current employees"}
            description={q || show !== "all" ? "Try a different search, or clear the filters." : "Break timings can be set once employees are added."}
          />
        )}
      </Card>
    </>
  );
}
