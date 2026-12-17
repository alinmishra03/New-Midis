import type { Metadata } from "next";
import Link from "next/link";
import { CalendarCheck, ChevronLeft, ChevronRight, CopyPlus, Download, FileDown, PartyPopper, Power, PowerOff, Trash2 } from "lucide-react";
import { ConfirmAction, SearchInput } from "@/components/crm/forms";
import { HolidayDialog } from "@/components/crm/holiday-forms";
import { Badge, Card, CardHeader, EmptyState, FilterBar, Notice, PageHeader, ResultCount, Table, TBody, THead, Tabs, buttonClass, inputClass, withParams, type Tone } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import { ALL_LOCATIONS, HOLIDAY_CATEGORIES, HOLIDAY_CATEGORY_LABEL, PUBLISHED_CALENDARS, weekdayName, type HolidayCategory } from "@/crm/lib/holiday-calendar";
import { daysBetweenInclusive, endOfMonth, formatDate, formatMonth, isoWeekday, todayIn } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { canManageHolidays, holidayYears, listHolidays, MAX_HOLIDAY_YEAR, MIN_HOLIDAY_YEAR, type Holiday } from "@/crm/services/holidays";
import { cn } from "@/lib/utils";
import { copyYearAction, importCalendarAction, removeHolidayAction, setHolidayActiveAction } from "./actions";

export const metadata: Metadata = { title: "Holiday Calendar" };

const CATEGORY_TONE: Record<HolidayCategory, Tone> = { national: "accent", company: "info", regional: "success", religious: "warning", optional: "neutral" };
const DAY_INITIALS = ["M", "T", "W", "T", "F", "S", "S"];
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function HolidaysPage({ searchParams }: PageProps<"/crm/holidays">) {
  const viewer = await requireViewer();
  const sp = await searchParams;
  const company = await getCompany();
  const today = todayIn(company.timezone);
  const thisYear = Number(today.slice(0, 4));
  const asked = Number(one(sp.year));
  const year = Number.isInteger(asked) && asked >= MIN_HOLIDAY_YEAR && asked <= MAX_HOLIDAY_YEAR ? asked : thisYear;
  const view = one(sp.view) === "year" ? "year" : one(sp.view) === "month" ? "month" : "list";
  const q = (one(sp.q) ?? "").trim().slice(0, 80);
  const category = HOLIDAY_CATEGORIES.find((c) => c === one(sp.category));
  const type = one(sp.type) === "public" ? "public" : one(sp.type) === "optional" ? "optional" : undefined;
  const askedMonth = Number(one(sp.month));
  const month = Number.isInteger(askedMonth) && askedMonth >= 1 && askedMonth <= 12 ? askedMonth : year === thisYear ? Number(today.slice(5, 7)) : 1;

  const manage = canManageHolidays(viewer);
  const [all, years, previous] = await Promise.all([listHolidays(viewer, year), holidayYears(viewer), manage ? listHolidays(viewer, year - 1) : Promise.resolve([])]);
  const params = { year: String(year), view: view === "list" ? undefined : view, q: q || undefined, category, type };
  const href = (changes: Record<string, string | undefined>) => withParams("/crm/holidays", params, changes);

  const needle = q.toLowerCase();
  const rows = all.filter((h) => (!category || h.category === category) && (!type || h.type === type) && (!needle || `${h.name} ${h.description ?? ""} ${h.location}`.toLowerCase().includes(needle)));
  const active = all.filter((h) => h.isActive);
  const mandatory = active.filter((h) => h.type === "public");
  const optional = active.filter((h) => h.type === "optional");
  const upcoming = active.filter((h) => h.date >= today).slice(0, 6);
  const tentative = active.filter((h) => h.dateTentative);
  const sources = [...new Set(active.map((h) => h.source).filter((s): s is string => !!s && !s.startsWith("Copied from")))];
  const locations = [...new Set(all.map((h) => h.location))];
  const importable = manage ? PUBLISHED_CALENDARS.filter((c) => c.year === year) : [];
  const yearOptions = [...new Set([...years, thisYear, thisYear + 1, year])].sort((a, b) => a - b);

  return (
    <>
      <PageHeader
        title="Holiday Calendar"
        description="Company holidays for the year. Mandatory holidays are days off for everyone; optional holidays are restricted holidays you may take as leave."
        actions={
          <>
            <a href={`/crm/api/holidays/export?year=${year}`} className={buttonClass("secondary")}>
              <Download /> Export CSV
            </a>
            {importable.map((c) => (
              <ConfirmAction
                key={c.key}
                action={importCalendarAction}
                fields={{ key: c.key }}
                label={`Import ${c.title}`}
                icon={<FileDown />}
                size="md"
                title={`Import ${c.title}?`}
                description={`Adds ${c.entries.filter((e) => e.type === "public").length} gazetted holidays as mandatory and ${c.entries.filter((e) => e.type === "optional").length} restricted holidays as optional. Holidays already in the calendar are left as they are. Staff get one notification in the CRM; no email is sent.`}
                confirmLabel="Import"
              />
            ))}
            {manage && previous.some((h) => h.isActive) && (
              <ConfirmAction
                action={copyYearAction}
                fields={{ fromYear: String(year - 1), toYear: String(year) }}
                label={`Copy from ${year - 1}`}
                icon={<CopyPlus />}
                size="md"
                title={`Copy ${year - 1} holidays into ${year}?`}
                description="Each holiday is copied as an inactive draft with its date marked tentative. Festival dates move every year, so nothing takes effect until you confirm the date and activate it."
                confirmLabel="Copy as drafts"
              />
            )}
            {manage && <HolidayDialog defaultDate={year === thisYear ? today : `${year}-01-01`} locations={locations} />}
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Link href={href({ year: String(year - 1), month: undefined })} className={buttonClass("ghost", "icon")} aria-label={`Show ${year - 1}`}>
          <ChevronLeft />
        </Link>
        <form action="/crm/holidays" className="flex items-center gap-2">
          {view !== "list" && <input type="hidden" name="view" value={view} />}
          <label htmlFor="holiday-year" className="sr-only">
            Year
          </label>
          <select id="holiday-year" name="year" defaultValue={year} className={cn(inputClass, "h-9 w-28 pr-8")}>
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          <button type="submit" className={buttonClass("secondary", "sm")}>
            Show
          </button>
        </form>
        <Link href={href({ year: String(year + 1), month: undefined })} className={buttonClass("ghost", "icon")} aria-label={`Show ${year + 1}`}>
          <ChevronRight />
        </Link>
        <p className="tabular text-ui text-c-muted sm:ml-2">
          {mandatory.length} mandatory · {optional.length} optional
          {tentative.length > 0 && ` · ${tentative.length} tentative`}
        </p>
      </div>

      <Tabs
        active={view}
        tabs={[
          { key: "list", label: "All holidays", href: href({ view: undefined, month: undefined }) },
          { key: "year", label: "Year", href: href({ view: "year", month: undefined }) },
          { key: "month", label: "Month", href: href({ view: "month", month: String(month) }) },
        ]}
      />

      {tentative.length > 0 && (
        <Notice tone="info" className="mb-4">
          {tentative.length === 1 ? "One date is" : `${tentative.length} dates are`} tentative and may be revised officially: {tentative.map((h) => h.name).join(", ")}.
        </Notice>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          {all.length === 0 ? (
            <Card>
              <EmptyState icon={<PartyPopper />} title={`No holidays for ${year} yet`} description={manage ? "Add holidays one by one, import a published calendar, or copy last year as drafts." : "The calendar for this year has not been published yet."} />
            </Card>
          ) : view === "year" ? (
            <YearView year={year} holidays={active} today={today} monthHref={(m) => href({ view: "month", month: String(m) })} />
          ) : view === "month" ? (
            <MonthView year={year} month={month} holidays={active} today={today} href={(m) => href({ view: "month", month: String(m) })} />
          ) : (
            <Card>
              <FilterBar action="/crm/holidays">
                <input type="hidden" name="year" value={year} />
                <SearchInput name="q" defaultValue={q} placeholder="Search holidays" aria-label="Search holidays" className="sm:max-w-64" />
                <select name="category" defaultValue={category ?? ""} aria-label="Category" className={cn(inputClass, "pr-8 sm:w-52")}>
                  <option value="">All categories</option>
                  {HOLIDAY_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {HOLIDAY_CATEGORY_LABEL[c]}
                    </option>
                  ))}
                </select>
                <select name="type" defaultValue={type ?? ""} aria-label="Mandatory or optional" className={cn(inputClass, "pr-8 sm:w-44")}>
                  <option value="">Mandatory and optional</option>
                  <option value="public">Mandatory only</option>
                  <option value="optional">Optional only</option>
                </select>
                <button type="submit" className={buttonClass("secondary")}>
                  Filter
                </button>
                {(q || category || type) && (
                  <Link href={`/crm/holidays?year=${year}`} className={buttonClass("ghost")}>
                    Clear
                  </Link>
                )}
                <ResultCount>
                  {rows.length} of {all.length}
                </ResultCount>
              </FilterBar>
              {rows.length ? (
                <Table>
                  <THead>
                    <tr>
                      <th>Date</th>
                      <th>Holiday</th>
                      <th>Category</th>
                      <th className="hidden md:table-cell">Applies to</th>
                      {manage && (
                        <th className="text-right">
                          <span className="sr-only">Actions</span>
                        </th>
                      )}
                    </tr>
                  </THead>
                  <TBody>
                    {rows.map((h) => (
                      <tr key={h.id} className={!h.isActive || h.date < today ? "text-c-muted" : undefined}>
                        <td className="tabular whitespace-nowrap align-top">
                          {formatDate(h.date)}
                          <span className="block text-xs text-c-muted">{weekdayName(h.date)}</span>
                        </td>
                        <td className="align-top">
                          <span className="font-medium">{h.name}</span>
                          <span className="mt-1 flex flex-wrap gap-1">
                            <Badge tone={h.type === "public" ? "accent" : "neutral"}>{h.type === "public" ? "Mandatory" : "Optional"}</Badge>
                            {h.dateTentative && <Badge tone="warning">Tentative date</Badge>}
                            {!h.isActive && <Badge tone="danger">Inactive</Badge>}
                          </span>
                          {h.description && <span className="mt-1 block text-xs text-c-muted">{h.description}</span>}
                          {manage && h.source && <span className="mt-0.5 block text-xs text-c-subtle">Source: {h.source}</span>}
                        </td>
                        <td className="align-top">
                          <Badge tone={CATEGORY_TONE[h.category]}>{HOLIDAY_CATEGORY_LABEL[h.category]}</Badge>
                        </td>
                        <td className="hidden align-top md:table-cell">{h.location}</td>
                        {manage && (
                          <td className="align-top whitespace-nowrap text-right">
                            <HolidayDialog holiday={{ id: h.id, name: h.name, date: h.date, type: h.type, category: h.category, location: h.location, description: h.description, source: h.source, dateTentative: h.dateTentative, isActive: h.isActive }} locations={locations} />
                            <ConfirmAction
                              action={setHolidayActiveAction}
                              fields={{ id: h.id, active: h.isActive ? "0" : "1" }}
                              label=""
                              ariaLabel={`${h.isActive ? "Deactivate" : "Activate"} ${h.name}`}
                              icon={h.isActive ? <PowerOff /> : <Power />}
                              variant="ghost"
                              size="icon"
                              title={`${h.isActive ? "Deactivate" : "Activate"} ${h.name}?`}
                              description={h.isActive ? "It is hidden from employees and no longer counts as a holiday anywhere." : h.type === "public" ? "It becomes a day off for everyone and is left out of attendance, leave counts and payroll working days." : "It is shown to employees as an optional holiday."}
                              confirmLabel={h.isActive ? "Deactivate" : "Activate"}
                            />
                            <ConfirmAction action={removeHolidayAction} fields={{ id: h.id }} label="" ariaLabel={`Remove ${h.name}`} icon={<Trash2 />} variant="ghost" size="icon" confirmVariant="danger" title={`Remove ${h.name}?`} description="This deletes the holiday record. To keep the record but stop it applying, deactivate it instead." confirmLabel="Remove" />
                          </td>
                        )}
                      </tr>
                    ))}
                  </TBody>
                </Table>
              ) : (
                <EmptyState icon={<PartyPopper />} title="No holidays match" description="Try a different search or clear the filters." />
              )}
            </Card>
          )}
        </div>

        <div className="space-y-4">
          <Card>
            <CardHeader title="Upcoming holidays" description={year === thisYear ? undefined : `In ${year}`} />
            {upcoming.length ? (
              <ul className="divide-y divide-c-divider">
                {upcoming.map((h) => (
                  <li key={h.id} className="flex items-center gap-3 px-5 py-3">
                    <span className="flex w-11 shrink-0 flex-col items-center rounded-lg border border-c-border bg-c-surface-2 py-1 leading-none">
                      <span className="text-2xs text-c-subtle uppercase">{formatMonth(h.date).slice(0, 3)}</span>
                      <span className="tabular mt-0.5 text-sm font-semibold">{Number(h.date.slice(8))}</span>
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm wrap-break-word">{h.name}</span>
                      <span className="text-xs text-c-muted">
                        {weekdayName(h.date)}
                        {h.type === "optional" && " · Optional"}
                        {h.dateTentative && " · Tentative"}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState icon={<CalendarCheck />} title="No more holidays this year" />
            )}
          </Card>
          <Card>
            <CardHeader title="How holidays work" />
            <ul className="space-y-2 px-5 py-4 text-ui text-c-muted">
              <li>
                <Badge tone="accent">Mandatory</Badge> A day off for everyone. No leave request is needed and you are not marked absent.
              </li>
              <li>
                <Badge>Optional</Badge> A restricted holiday. It is a normal working day unless you take it as leave under the Optional Holiday leave type.
              </li>
              <li>A holiday that falls on your weekly off does not add another day off.</li>
            </ul>
            {sources.length > 0 && (
              <p className="border-t border-c-divider px-5 py-3 text-xs text-c-subtle">
                Dates as per: {sources.join("; ")}.
              </p>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

/** One month as a small grid. Mandatory holidays are filled, optional ones outlined. */
function MonthGrid({ year, month, holidays, today, large }: { year: number; month: number; holidays: Holiday[]; today: string; large?: boolean }) {
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const days = daysBetweenInclusive(from, endOfMonth(from));
  const lead = isoWeekday(from) - 1;
  return (
    <div className={cn("grid grid-cols-7 text-center", large ? "gap-1 text-sm" : "gap-0.5 text-xs")}>
      {DAY_INITIALS.map((d, i) => (
        <span key={i} aria-hidden className="py-1 text-2xs font-medium text-c-subtle">
          {d}
        </span>
      ))}
      {Array.from({ length: lead }).map((_, i) => (
        <span key={`pad-${i}`} />
      ))}
      {days.map((d) => {
        const on = holidays.filter((h) => h.date === d);
        const mandatory = on.some((h) => h.type === "public");
        const label = on.map((h) => `${h.name}${h.type === "optional" ? " (optional)" : ""}`).join(", ");
        return (
          <span
            key={d}
            title={label || undefined}
            className={cn(
              "tabular mx-auto flex items-center justify-center rounded-full",
              large ? "size-9" : "size-7",
              mandatory ? "bg-c-accent-soft font-semibold text-c-accent-text ring-1 ring-c-accent/30 ring-inset" : on.length ? "text-c-fg ring-1 ring-c-border-strong ring-inset" : isoWeekday(d) >= 6 ? "text-c-subtle" : "text-c-fg",
              d === today && "outline-2 outline-offset-1 outline-c-accent",
            )}
          >
            {Number(d.slice(8))}
            {label && <span className="sr-only">: {label}</span>}
          </span>
        );
      })}
    </div>
  );
}

function Legend() {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-c-muted">
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="size-3 rounded-full bg-c-accent-soft ring-1 ring-c-accent/30 ring-inset" /> Mandatory holiday
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="size-3 rounded-full ring-1 ring-c-border-strong ring-inset" /> Optional holiday
      </li>
    </ul>
  );
}

function YearView({ year, holidays, today, monthHref }: { year: number; holidays: Holiday[]; today: string; monthHref: (m: number) => string }) {
  return (
    <Card>
      <CardHeader title={`${year} at a glance`} action={<Legend />} />
      <div className="grid grid-cols-1 gap-x-6 gap-y-5 p-5 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => {
          const prefix = `${year}-${String(m).padStart(2, "0")}`;
          const inMonth = holidays.filter((h) => h.date.startsWith(prefix));
          return (
            <section key={m} aria-label={formatMonth(`${prefix}-01`)}>
              <h3 className="mb-1 flex items-baseline justify-between text-sm font-semibold">
                <Link href={monthHref(m)} className="hover:underline">
                  {formatMonth(`${prefix}-01`)}
                </Link>
                {inMonth.length > 0 && <span className="tabular text-xs font-normal text-c-muted">{inMonth.length}</span>}
              </h3>
              <MonthGrid year={year} month={m} holidays={inMonth} today={today} />
            </section>
          );
        })}
      </div>
    </Card>
  );
}

function MonthView({ year, month, holidays, today, href }: { year: number; month: number; holidays: Holiday[]; today: string; href: (m: number) => string }) {
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const inMonth = holidays.filter((h) => h.date.startsWith(prefix));
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-c-divider px-5 py-3">
        <div className="flex items-center gap-1">
          {month > 1 ? (
            <Link href={href(month - 1)} className={buttonClass("ghost", "icon")} aria-label="Previous month">
              <ChevronLeft />
            </Link>
          ) : (
            <span className="size-9" />
          )}
          <h2 className="min-w-36 text-center text-sm font-semibold">{formatMonth(`${prefix}-01`)}</h2>
          {month < 12 && (
            <Link href={href(month + 1)} className={buttonClass("ghost", "icon")} aria-label="Next month">
              <ChevronRight />
            </Link>
          )}
        </div>
        <Legend />
      </div>
      <div className="grid grid-cols-1 gap-6 p-5 md:grid-cols-[18rem_minmax(0,1fr)]">
        <MonthGrid year={year} month={month} holidays={inMonth} today={today} large />
        {inMonth.length ? (
          <ul className="divide-y divide-c-divider">
            {inMonth.map((h) => (
              <li key={h.id} className="flex flex-wrap items-start justify-between gap-2 py-2.5 first:pt-0">
                <span className="min-w-0">
                  <span className="block text-sm font-medium wrap-break-word">{h.name}</span>
                  <span className="text-xs text-c-muted">
                    {formatDate(h.date)} · {weekdayName(h.date)} · {h.location === ALL_LOCATIONS ? "All locations" : h.location}
                  </span>
                </span>
                <span className="flex flex-wrap gap-1">
                  <Badge tone={h.type === "public" ? "accent" : "neutral"}>{h.type === "public" ? "Mandatory" : "Optional"}</Badge>
                  {h.dateTentative && <Badge tone="warning">Tentative date</Badge>}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<PartyPopper />} title="No holidays this month" />
        )}
      </div>
    </Card>
  );
}
