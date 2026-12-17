import { getViewer } from "@/crm/auth/dal";
import { csvResponse } from "@/crm/lib/csv";
import { HOLIDAY_CATEGORY_LABEL, HOLIDAY_CLASSIFICATION_LABEL, HOLIDAY_TYPE_LABEL, weekdayName } from "@/crm/lib/holiday-calendar";
import { todayIn } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { canManageHolidays, listHolidays, MAX_HOLIDAY_YEAR, MIN_HOLIDAY_YEAR } from "@/crm/services/holidays";

/** The holiday calendar of one year as CSV. Any signed-in user; inactive holidays only for those who manage the calendar. */
export async function GET(request: Request) {
  const viewer = await getViewer();
  if (!viewer) return new Response("Sign in required.", { status: 401 });
  const asked = Number(new URL(request.url).searchParams.get("year"));
  const year = Number.isInteger(asked) && asked >= MIN_HOLIDAY_YEAR && asked <= MAX_HOLIDAY_YEAR ? asked : Number(todayIn((await getCompany()).timezone).slice(0, 4));
  const rows = await listHolidays(viewer, year);
  const manage = canManageHolidays(viewer);
  return csvResponse(`holidays-${year}.csv`, [
    ["Date", "Day", "Year", "Holiday", "Holiday type", "Category", "Mandatory or optional", "Company day off", "Applicable sector", "Applicable location", "Date status", "Source authority", "Source reference", ...(manage ? ["Active"] : []), "Description"],
    ...rows.map((h) => [
      h.date,
      weekdayName(h.date),
      h.date.slice(0, 4),
      h.name,
      HOLIDAY_CLASSIFICATION_LABEL[h.classification],
      HOLIDAY_CATEGORY_LABEL[h.category],
      HOLIDAY_TYPE_LABEL[h.type],
      h.type === "public" && h.isActive ? "Yes" : "No",
      h.sector,
      h.location,
      h.dateTentative ? "Tentative" : "Confirmed",
      h.sourceAuthority ?? "",
      h.source ?? "",
      ...(manage ? [h.isActive ? "Yes" : "No"] : []),
      h.description ?? "",
    ]),
  ]);
}
