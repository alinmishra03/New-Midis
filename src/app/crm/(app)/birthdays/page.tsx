import { ArrowDownUp, Cake, Filter } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { BirthdayDialog } from "@/components/crm/birthday-forms";
import { SearchInput } from "@/components/crm/forms";
// From ui.tsx, not forms.tsx: forms.tsx is a client module, so a server page importing a value from it gets a stub, not the class string.
import { inputClass } from "@/components/crm/ui";
import { Badge, ButtonLink, Card, EmptyState, FilterBar, PageHeader, PersonCell, ResultCount, Table, Tabs, TBody, THead, buttonClass, withParams } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import { canManageBirthdays } from "@/crm/auth/feature-roles";
import { formatDateShort, formatWeekday } from "@/crm/lib/time";
import { birthdayOverview, UPCOMING_DAYS, type BirthdaySort, type BirthdayView } from "@/crm/services/birthdays";

export const metadata: Metadata = { title: "Birthdays" };

const BASE = "/crm/birthdays";
const one = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 100) : undefined);
const VIEWS: BirthdayView[] = ["today", "upcoming", "all", "missing"];
const SORTS: { value: BirthdaySort; label: string }[] = [
  { value: "next", label: "Next birthday first" },
  { value: "month", label: "Calendar order (Jan–Dec)" },
  { value: "name", label: "Name" },
  { value: "department", label: "Department" },
  { value: "code", label: "Employee ID" },
];

function when(daysUntil: number | null, nextDate: string | null) {
  if (daysUntil === null || !nextDate) return null;
  if (daysUntil === 0) return <Badge tone="accent" dot>Today</Badge>;
  if (daysUntil === 1) return <span className="text-c-fg">Tomorrow</span>;
  return (
    <span className="tabular text-c-muted">
      {formatWeekday(nextDate)}, {formatDateShort(nextDate)} <span className="text-xs text-c-subtle">· in {daysUntil} days</span>
    </span>
  );
}

/**
 * HR and Super Admin only. Everyone else gets the CRM's 404; the data
 * functions and the save action refuse them independently.
 */
export default async function BirthdaysPage({ searchParams }: PageProps<"/crm/birthdays">) {
  const viewer = await requireViewer();
  if (!canManageBirthdays(viewer)) notFound();
  const sp = await searchParams;
  const viewParam = one(sp.view) as BirthdayView | undefined;
  const sortParam = one(sp.sort) as BirthdaySort | undefined;
  const q = one(sp.q);
  const view: BirthdayView = viewParam && VIEWS.includes(viewParam) ? viewParam : "upcoming";
  const sort: BirthdaySort = sortParam && SORTS.some((s) => s.value === sortParam) ? sortParam : "next";
  const { today, rows, counts } = await birthdayOverview(viewer, { q, view, sort });
  const current = { q, view: view === "upcoming" ? undefined : view, sort: sort === "next" ? undefined : sort };

  const empty: Record<BirthdayView, { title: string; description: string }> = {
    today: { title: "No birthdays today", description: "Check the upcoming list for the next ones." },
    upcoming: { title: `No birthdays in the next ${UPCOMING_DAYS} days`, description: "The full list is under All employees." },
    all: { title: "No current employees", description: "Birthdays can be added once employees are added." },
    missing: { title: "Every current employee has a birthday on record", description: "Nothing to add." },
  };

  return (
    <>
      <PageHeader title="Birthdays" description="Employees' birthdays, shown as day and month. HR and Super Admins can add missing birthdays and correct wrong ones." />
      <Tabs
        active={view}
        tabs={[
          { key: "today", label: "Today", href: withParams(BASE, current, { view: "today" }), count: counts.today },
          { key: "upcoming", label: `Next ${UPCOMING_DAYS} days`, href: withParams(BASE, current, { view: undefined }), count: counts.upcoming },
          { key: "all", label: "All employees", href: withParams(BASE, current, { view: "all" }), count: counts.total },
          { key: "missing", label: "Missing birthday", href: withParams(BASE, current, { view: "missing" }), count: counts.missing },
        ]}
      />

      <Card>
        <FilterBar role="search">
          {view !== "upcoming" && <input type="hidden" name="view" value={view} />}
          <SearchInput name="q" defaultValue={q} placeholder="Search by name, employee ID or department" aria-label="Search employees" />
          <label className="relative block sm:w-60">
            <span className="sr-only">Sort by</span>
            <ArrowDownUp aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-c-subtle" />
            <select name="sort" defaultValue={sort} className={`${inputClass} pl-9`}>
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className={buttonClass("secondary")}>
            <Filter /> Apply
          </button>
          {(q || sort !== "next") && (
            <ButtonLink href={withParams(BASE, { view: current.view }, {})} variant="ghost">
              Clear
            </ButtonLink>
          )}
          <ResultCount>
            {rows.length} {rows.length === 1 ? "employee" : "employees"}
            {view === "all" ? ` · ${counts.recorded} with a birthday on record` : ""}
          </ResultCount>
        </FilterBar>

        {rows.length ? (
          <Table className="[&_table]:min-w-0 sm:[&_table]:min-w-[46rem]">
            <THead>
              <tr>
                <th>Employee</th>
                <th className="hidden sm:table-cell">Employee ID</th>
                <th className="hidden md:table-cell">Department</th>
                <th>Birthday</th>
                <th className="hidden sm:table-cell">Next</th>
                <th className="text-right">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </THead>
            <TBody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="max-w-[18rem]">
                    <PersonCell name={r.name} sub={<><span className="sm:hidden">{r.employeeCode}{r.designation ? " · " : ""}</span>{r.designation}</>} photoFileId={r.photoFileId} href={`/crm/employees/${r.id}`} />
                  </td>
                  <td className="tabular hidden text-c-muted sm:table-cell">{r.employeeCode}</td>
                  <td className="hidden text-c-muted md:table-cell">{r.department ?? "—"}</td>
                  <td className="tabular sm:whitespace-nowrap">{r.dateOfBirth ? <span className="font-medium text-c-fg">{r.birthday}</span> : <span className="text-c-subtle">Not set</span>}</td>
                  <td className="hidden whitespace-nowrap sm:table-cell">{when(r.daysUntil, r.nextDate) ?? <span className="text-c-subtle">—</span>}</td>
                  <td className="text-right">
                    <BirthdayDialog employee={{ id: r.id, name: r.name, code: r.employeeCode }} dateOfBirth={r.dateOfBirth} today={today} />
                  </td>
                </tr>
              ))}
            </TBody>
          </Table>
        ) : (
          <EmptyState icon={<Cake />} title={q ? "No one matches that search" : empty[view].title} description={q ? "Try a different name or employee ID." : empty[view].description} />
        )}
      </Card>
      <p className="mt-3 text-xs text-c-subtle">A birthday on 29 February is celebrated on 28 February in years that are not leap years.</p>
    </>
  );
}
