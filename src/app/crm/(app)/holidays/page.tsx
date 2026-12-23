import type { Metadata } from "next";
import Link from "next/link";
import { BadgeCheck, CalendarCheck, ChevronLeft, ChevronRight, CopyPlus, Download, FileDown, PartyPopper, Power, PowerOff, Trash2, X } from "lucide-react";
import { ConfirmAction, SearchInput } from "@/components/crm/forms";
import { HolidayDialog } from "@/components/crm/holiday-forms";
import { Badge, Card, CardHeader, EmptyState, FilterBar, Notice, PageHeader, ResultCount, Table, TBody, THead, Tabs, buttonClass, inputClass, withParams, type Tone } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import {
  ALL_LOCATIONS,
  HOLIDAY_CATEGORIES,
  HOLIDAY_CATEGORY_LABEL,
  HOLIDAY_CLASSIFICATIONS,
  HOLIDAY_CLASSIFICATION_HINT,
  HOLIDAY_CLASSIFICATION_LABEL,
  HOLIDAY_LISTS,
  HOLIDAY_LIST_LABEL,
  IMPORT_GROUPS,
  IMPORT_GROUP_HINT,
  IMPORT_GROUP_LABEL,
  holidayCatalogue,
  isReferenceOnly,
  parseImportGroups,
  weekdayName,
  type HolidayCategory,
  type HolidayClassification,
} from "@/crm/lib/holiday-calendar";
import { daysBetweenInclusive, endOfMonth, formatDate, formatMonth, isoWeekday, todayIn } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { canManageHolidays, holidayYears, listHolidays, MAX_HOLIDAY_YEAR, MIN_HOLIDAY_YEAR, previewHolidayImport, type Holiday, type ImportPreview } from "@/crm/services/holidays";
import { cn } from "@/lib/utils";
import { approveHolidayAction, copyYearAction, importHolidayListsAction, removeHolidayAction, setHolidayActiveAction } from "./actions";

export const metadata: Metadata = { title: "Holiday Calendar" };

const CATEGORY_TONE: Record<HolidayCategory, Tone> = { national: "accent", company: "info", regional: "success", religious: "warning", optional: "neutral" };
const CLASSIFICATION_TONE: Record<HolidayClassification, Tone> = { mandatory_company: "accent", company_special: "accent", optional_company: "neutral", restricted: "neutral", government_reference: "info", bank: "warning" };
const DAY_INITIALS = ["M", "T", "W", "T", "F", "S", "S"];
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const many = (v: string | string[] | undefined) => (Array.isArray(v) ? v : v ? v.split(",") : []);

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
  const kind = HOLIDAY_CLASSIFICATIONS.find((c) => c === one(sp.kind));
  const askedMonth = Number(one(sp.month));
  const month = Number.isInteger(askedMonth) && askedMonth >= 1 && askedMonth <= 12 ? askedMonth : year === thisYear ? Number(today.slice(5, 7)) : 1;

  const manage = canManageHolidays(viewer);
  const importing = manage && one(sp.import) === "1";
  const groups = importing ? parseImportGroups(many(sp.lists)) : [];
  const [all, years, previous, preview] = await Promise.all([
    listHolidays(viewer, year),
    holidayYears(viewer),
    manage ? listHolidays(viewer, year - 1) : Promise.resolve([]),
    importing && groups.length ? previewHolidayImport(viewer, year, groups) : Promise.resolve(null),
  ]);
  const params = { year: String(year), view: view === "list" ? undefined : view, q: q || undefined, category, kind };
  const href = (changes: Record<string, string | undefined>) => withParams("/crm/holidays", params, changes);

  const needle = q.toLowerCase();
  const rows = all.filter((h) => (!category || h.category === category) && (!kind || h.classification === kind) && (!needle || `${h.name} ${h.description ?? ""} ${h.location} ${h.sector}`.toLowerCase().includes(needle)));
  const active = all.filter((h) => h.isActive);
  /** What applies to Midis staff: company holidays and the restricted/optional days they may choose. */
  const company_ = active.filter((h) => !isReferenceOnly(h.classification));
  const daysOff = active.filter((h) => h.type === "public");
  const optional = company_.filter((h) => h.type === "optional");
  const government = active.filter((h) => h.classification === "government_reference");
  const bank = active.filter((h) => h.classification === "bank");
  const upcoming = company_.filter((h) => h.date >= today).slice(0, 6);
  const tentative = active.filter((h) => h.dateTentative);
  const sources = [...new Set(active.flatMap((h) => (h.source && !h.source.startsWith("Copied from") ? h.source.split(" | ") : [])))];
  const locations = [...new Set(all.map((h) => h.location))];
  const hasCatalogue = !!holidayCatalogue(year);
  const yearOptions = [...new Set([...years, thisYear, thisYear + 1, year])].sort((a, b) => a - b);

  return (
    <>
      <PageHeader
        title="Holiday Calendar"
        description="Company holidays for the year, with the government and bank holiday lists for reference. Only company holidays are days off; restricted and optional holidays are working days unless you take one as leave."
        actions={
          <>
            <a href={`/crm/api/holidays/export?year=${year}`} className={buttonClass("secondary")}>
              <Download /> Export CSV
            </a>
            {manage && (
              <Link href={href({ import: "1", view: undefined, month: undefined })} className={buttonClass("secondary")}>
                <FileDown /> Import {year} Government &amp; Company Holiday Lists
              </Link>
            )}
            {manage && previous.some((h) => h.isActive && !isReferenceOnly(h.classification)) && (
              <ConfirmAction
                action={copyYearAction}
                fields={{ fromYear: String(year - 1), toYear: String(year) }}
                label={`Copy from ${year - 1}`}
                icon={<CopyPlus />}
                size="md"
                title={`Copy ${year - 1} company holidays into ${year}?`}
                description="Each company holiday is copied as an inactive draft with its date marked tentative. Government and bank lists are not copied; they are published afresh each year. Nothing takes effect until you confirm the date and activate it."
                confirmLabel="Copy as drafts"
              />
            )}
            {manage && <HolidayDialog defaultDate={year === thisYear ? today : `${year}-01-01`} locations={locations} />}
          </>
        }
      />

      {importing && <ImportPanel year={year} groups={groups} preview={preview} hasCatalogue={hasCatalogue} previousYear={previous.some((h) => h.isActive)} closeHref={href({})} />}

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
          {active.length} {active.length === 1 ? "holiday" : "holidays"} in {year}: {daysOff.length} company {daysOff.length === 1 ? "day" : "days"} off · {optional.length} optional or restricted
          {government.length > 0 && ` · ${government.length} government reference`}
          {bank.length > 0 && ` · ${bank.length} bank`}
          {` · ${tentative.length} tentative`}
        </p>
      </div>

      {manage && hasCatalogue && !importing && government.length === 0 && bank.length === 0 && optional.length === 0 && (
        <Notice tone="info" className="mb-4">
          Only {active.length} {active.length === 1 ? "holiday is" : "holidays are"} recorded for {year}. The Punjab Government, Central Government and bank holiday lists for {year} are ready to import.{" "}
          <Link href={href({ import: "1", view: undefined, month: undefined })} className="font-medium underline">
            Review and import
          </Link>
        </Notice>
      )}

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
          {tentative.length === 1 ? "One date is" : `${tentative.length} dates are`} tentative and may be revised officially: {[...new Set(tentative.map((h) => h.name))].join(", ")}.
        </Notice>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          {all.length === 0 ? (
            <Card>
              <EmptyState icon={<PartyPopper />} title={`No holidays for ${year} yet`} description={manage ? "Add holidays one by one, import the published lists, or copy last year's company holidays as drafts." : "The calendar for this year has not been published yet."} />
            </Card>
          ) : view === "year" ? (
            <YearView year={year} holidays={company_} today={today} monthHref={(m) => href({ view: "month", month: String(m) })} />
          ) : view === "month" ? (
            <MonthView year={year} month={month} holidays={company_} reference={active.filter((h) => isReferenceOnly(h.classification))} today={today} href={(m) => href({ view: "month", month: String(m) })} />
          ) : (
            <Card>
              <FilterBar action="/crm/holidays">
                <input type="hidden" name="year" value={year} />
                <SearchInput name="q" defaultValue={q} placeholder="Search holidays" aria-label="Search holidays" className="sm:max-w-64" />
                <select name="kind" defaultValue={kind ?? ""} aria-label="Holiday type" className={cn(inputClass, "pr-8 sm:w-60")}>
                  <option value="">All holiday types</option>
                  {HOLIDAY_CLASSIFICATIONS.map((c) => (
                    <option key={c} value={c}>
                      {HOLIDAY_CLASSIFICATION_LABEL[c]}
                    </option>
                  ))}
                </select>
                <select name="category" defaultValue={category ?? ""} aria-label="Category" className={cn(inputClass, "pr-8 sm:w-52")}>
                  <option value="">All categories</option>
                  {HOLIDAY_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {HOLIDAY_CATEGORY_LABEL[c]}
                    </option>
                  ))}
                </select>
                <button type="submit" className={buttonClass("secondary")}>
                  Filter
                </button>
                {(q || category || kind) && (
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
                            <Badge tone={CLASSIFICATION_TONE[h.classification]}>{HOLIDAY_CLASSIFICATION_LABEL[h.classification]}</Badge>
                            <Badge tone={h.type === "public" ? "accent" : "neutral"}>{h.type === "public" ? "Mandatory" : "Optional"}</Badge>
                            {h.dateTentative && <Badge tone="warning">Tentative date</Badge>}
                            {!h.isActive && <Badge tone="danger">Inactive</Badge>}
                          </span>
                          {h.description && <span className="mt-1 block text-xs text-c-muted">{h.description}</span>}
                          {(h.sourceAuthority || h.source) && (
                            <span className="mt-0.5 block text-xs text-c-subtle wrap-break-word">
                              Source: {[h.sourceAuthority, h.source].filter(Boolean).join(" — ")}
                            </span>
                          )}
                        </td>
                        <td className="align-top">
                          <Badge tone={CATEGORY_TONE[h.category]}>{HOLIDAY_CATEGORY_LABEL[h.category]}</Badge>
                        </td>
                        <td className="hidden align-top md:table-cell">
                          {h.sector}
                          <span className="block text-xs text-c-muted">{h.location}</span>
                        </td>
                        {manage && (
                          <td className="align-top whitespace-nowrap text-right">
                            {h.type === "optional" && h.classification !== "bank" && h.isActive && (
                              <ConfirmAction
                                action={approveHolidayAction}
                                fields={{ id: h.id }}
                                label=""
                                ariaLabel={`Approve ${h.name} as a company holiday`}
                                icon={<BadgeCheck />}
                                variant="ghost"
                                size="icon"
                                title={`Make ${h.name} a company holiday?`}
                                description={`${formatDate(h.date)} becomes a Mandatory Company Holiday: a day off for everyone, left out of attendance, leave counts and payroll working days. You can change it back with Edit.`}
                                confirmLabel="Approve as company holiday"
                              />
                            )}
                            <HolidayDialog holiday={{ id: h.id, name: h.name, date: h.date, classification: h.classification, category: h.category, location: h.location, sector: h.sector, description: h.description, sourceAuthority: h.sourceAuthority, source: h.source, dateTentative: h.dateTentative, isActive: h.isActive }} locations={locations} />
                            <ConfirmAction
                              action={setHolidayActiveAction}
                              fields={{ id: h.id, active: h.isActive ? "0" : "1" }}
                              label=""
                              ariaLabel={`${h.isActive ? "Deactivate" : "Activate"} ${h.name}`}
                              icon={h.isActive ? <PowerOff /> : <Power />}
                              variant="ghost"
                              size="icon"
                              title={`${h.isActive ? "Deactivate" : "Activate"} ${h.name}?`}
                              description={h.isActive ? "It is hidden from employees and no longer counts as a holiday anywhere." : h.type === "public" ? "It becomes a day off for everyone and is left out of attendance, leave counts and payroll working days." : "It is shown to employees again. It is not a day off."}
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
            <ul className="space-y-2.5 px-5 py-4 text-ui text-c-muted">
              {HOLIDAY_CLASSIFICATIONS.map((c) => (
                <li key={c}>
                  <Badge tone={CLASSIFICATION_TONE[c]}>{HOLIDAY_CLASSIFICATION_LABEL[c]}</Badge> {HOLIDAY_CLASSIFICATION_HINT[c]}
                </li>
              ))}
              <li>A holiday that falls on your weekly off does not add another day off.</li>
            </ul>
            {sources.length > 0 && (
              <div className="border-t border-c-divider px-5 py-3 text-xs text-c-subtle">
                <p className="mb-1">Dates as per:</p>
                <ul className="list-disc space-y-1 pl-4">
                  {sources.map((s) => (
                    <li key={s} className="wrap-break-word">
                      {s}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

/** Choose the lists to import, see exactly what would be added, then confirm. Nothing is saved until the confirmation. */
function ImportPanel({ year, groups, preview, hasCatalogue, previousYear, closeHref }: { year: number; groups: string[]; preview: ImportPreview | null; hasCatalogue: boolean; previousYear: boolean; closeHref: string }) {
  const catalogue = holidayCatalogue(year);
  const sourceLists = preview ? HOLIDAY_LISTS.filter((l) => preview.items.some((i) => i.lists.includes(l))) : [];
  const stat = (label: string, value: number) => (
    <div className="rounded-lg border border-c-border bg-c-surface-2 px-3 py-2">
      <dt className="text-xs text-c-muted">{label}</dt>
      <dd className="tabular text-lg font-semibold">{value}</dd>
    </div>
  );
  return (
    <Card className="mb-4">
      <CardHeader
        title={`Import ${year} Government & Company Holiday Lists`}
        description="Choose the lists, preview what would be added, then confirm. Existing holidays are never overwritten."
        action={
          <Link href={closeHref} className={buttonClass("ghost", "icon")} aria-label="Close import">
            <X />
          </Link>
        }
      />
      {!hasCatalogue ? (
        <div className="px-5 py-4">
          <Notice tone="info">
            No published government or bank lists are held for {year} yet. They are added to the CRM once the notifications for that year are issued. Until then{previousYear ? `, use “Copy from ${year - 1}” to start from last year's company holidays, or` : ""} add holidays one by one.
          </Notice>
        </div>
      ) : (
        <>
          <form action="/crm/holidays" className="space-y-3 px-5 py-4">
            <input type="hidden" name="year" value={year} />
            <input type="hidden" name="import" value="1" />
            <fieldset className="grid grid-cols-1 gap-x-6 gap-y-2.5 md:grid-cols-2">
              <legend className="sr-only">Lists to import</legend>
              {IMPORT_GROUPS.map((g) => (
                <label key={g} className="flex items-start gap-2.5 text-sm">
                  <input type="checkbox" name="lists" value={g} defaultChecked={groups.includes(g)} className="mt-0.5 size-4 rounded border-c-border-strong accent-[var(--c-accent)]" />
                  <span>
                    {IMPORT_GROUP_LABEL[g]}
                    <span className="block text-xs text-c-subtle">{IMPORT_GROUP_HINT[g]}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <button type="submit" className={buttonClass("secondary")}>
              Preview
            </button>
          </form>
          {groups.includes("company") && (
            <div className="px-5 pb-4">
              <Notice tone="info">
                There is no universal holiday list for private companies, so none is imported. Midis company holidays are set by HR: use “Add holiday” and choose Mandatory, Optional or Company Special{previousYear ? `, or “Copy from ${year - 1}”` : ""}. To adopt a government holiday, import it and use “Approve as company holiday”.
              </Notice>
            </div>
          )}
          {preview && (
            <div className="border-t border-c-divider">
              <dl className="grid grid-cols-2 gap-2 px-5 py-4 sm:grid-cols-3 lg:grid-cols-6">
                {stat("Total holidays found", preview.totals.found)}
                {stat("New holidays", preview.totals.fresh)}
                {stat("Existing duplicates", preview.totals.existing)}
                {stat("Optional holidays", preview.totals.optional)}
                {stat("Tentative dates", preview.totals.tentative)}
                {stat("Need HR confirmation", preview.totals.needConfirmation)}
              </dl>
              <p className="px-5 pb-3 text-xs text-c-muted">
                Of the new holidays, {preview.totals.mandatory} would be company days off (national holidays). All others are saved as government reference, restricted or bank holidays and change no attendance, leave or payroll calculation until HR approves them.
              </p>
              {sourceLists.length > 0 && catalogue && (
                <div className="border-t border-c-divider px-5 py-3 text-xs text-c-muted">
                  <h3 className="mb-1 font-medium text-c-fg">Source authority and reference of the chosen lists</h3>
                  <ul className="space-y-1">
                    {sourceLists.map((l) => (
                      <li key={l} className="wrap-break-word">
                        <span className="font-medium">{HOLIDAY_LIST_LABEL[l]}:</span> {catalogue.lists[l].authority}
                        {catalogue.lists[l].reference && ` — ${catalogue.lists[l].reference}`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {preview.items.length > 0 && (
                <div className="max-h-112 overflow-y-auto border-t border-c-divider">
                  <Table>
                    <THead>
                      <tr>
                        <th>Date</th>
                        <th>Holiday</th>
                        <th>Saved as</th>
                        <th className="hidden md:table-cell">Listed in</th>
                        <th>Status</th>
                      </tr>
                    </THead>
                    <TBody>
                      {preview.items.map((i) => (
                        <tr key={`${i.pool}-${i.date}-${i.name}`} className={i.status === "existing" ? "text-c-muted" : undefined}>
                          <td className="tabular whitespace-nowrap align-top">
                            {formatDate(i.date)}
                            <span className="block text-xs text-c-muted">{i.weekday}</span>
                          </td>
                          <td className="align-top">
                            <span className="font-medium">{i.name}</span>
                            {i.status === "new" &&
                              i.confirm.map((c) => (
                                <span key={c} className="mt-0.5 block text-xs text-c-muted">
                                  {c}
                                </span>
                              ))}
                          </td>
                          <td className="align-top">
                            <Badge tone={CLASSIFICATION_TONE[i.classification]}>{HOLIDAY_CLASSIFICATION_LABEL[i.classification]}</Badge>
                            <span className="mt-1 block text-xs text-c-muted">{i.sector}</span>
                          </td>
                          <td className="hidden align-top text-xs md:table-cell">{i.lists.map((l) => HOLIDAY_LIST_LABEL[l]).join(", ")}</td>
                          <td className="align-top">
                            <span className="flex flex-wrap gap-1">
                              {i.status === "new" ? <Badge tone="success">New</Badge> : <Badge>Already in calendar{i.existingName && i.existingName !== i.name ? ` as ${i.existingName}` : ""}</Badge>}
                              {i.tentative && <Badge tone="warning">Tentative date</Badge>}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </TBody>
                  </Table>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-c-divider px-5 py-3">
                <p className="text-ui text-c-muted">{preview.totals.fresh ? `${preview.totals.fresh} new ${preview.totals.fresh === 1 ? "holiday" : "holidays"} will be added. ${preview.totals.existing} already in the calendar will be left as they are.` : preview.totals.found ? "Everything in the chosen lists is already in the calendar." : "The chosen lists hold no published dates."}</p>
                {preview.totals.fresh > 0 && (
                  <ConfirmAction
                    action={importHolidayListsAction}
                    fields={{ year: String(year), lists: preview.groups.join(",") }}
                    label={`Import ${preview.totals.fresh} ${preview.totals.fresh === 1 ? "holiday" : "holidays"}`}
                    icon={<FileDown />}
                    variant="primary"
                    size="md"
                    title={`Import ${preview.totals.fresh} holidays for ${year}?`}
                    description={`${preview.totals.mandatory} become company days off. ${preview.totals.fresh - preview.totals.mandatory} are saved for reference and change no calculation. ${preview.totals.existing} holidays already in the calendar are left exactly as they are. Staff get one notification in the CRM; no email is sent.`}
                    confirmLabel="Import"
                  />
                )}
              </div>
            </div>
          )}
        </>
      )}
    </Card>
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
        <span aria-hidden className="size-3 rounded-full bg-c-accent-soft ring-1 ring-c-accent/30 ring-inset" /> Company day off
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className="size-3 rounded-full ring-1 ring-c-border-strong ring-inset" /> Optional or restricted holiday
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

function MonthView({ year, month, holidays, reference, today, href }: { year: number; month: number; holidays: Holiday[]; reference: Holiday[]; today: string; href: (m: number) => string }) {
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const inMonth = holidays.filter((h) => h.date.startsWith(prefix));
  const refInMonth = reference.filter((h) => h.date.startsWith(prefix));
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
                  <Badge tone={CLASSIFICATION_TONE[h.classification]}>{HOLIDAY_CLASSIFICATION_LABEL[h.classification]}</Badge>
                  {h.dateTentative && <Badge tone="warning">Tentative date</Badge>}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<PartyPopper />} title="No company holidays this month" />
        )}
      </div>
      {refInMonth.length > 0 && (
        <div className="border-t border-c-divider px-5 py-3">
          <h3 className="mb-1.5 text-xs font-medium text-c-muted">Government and bank holidays this month (for reference, not days off)</h3>
          <ul className="space-y-1 text-xs text-c-muted">
            {refInMonth.map((h) => (
              <li key={h.id}>
                <span className="tabular">{formatDate(h.date)}</span> · {h.name} · {HOLIDAY_CLASSIFICATION_LABEL[h.classification]}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
