/**
 * Holiday calendar reference data: category labels and the published
 * calendars that can be imported. No database access here, so both server and
 * client code may import it.
 */

export const HOLIDAY_CATEGORIES = ["national", "company", "regional", "religious", "optional"] as const;
export type HolidayCategory = (typeof HOLIDAY_CATEGORIES)[number];

export const HOLIDAY_CATEGORY_LABEL: Record<HolidayCategory, string> = {
  national: "National Holiday",
  company: "Company Holiday",
  regional: "Punjab Regional Holiday",
  religious: "Religious Holiday",
  optional: "Optional Holiday",
};

/** "public" is a mandatory day off; "optional" is a restricted holiday. */
export const HOLIDAY_TYPE_LABEL = { public: "Mandatory", optional: "Optional" } as const;

export const ALL_LOCATIONS = "All locations";
export const DEFAULT_OFFICE_LOCATION = "Punjab";

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

/** The weekday name of an ISO date, computed in UTC so it never shifts with the server timezone. */
export function weekdayName(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return WEEKDAYS[(new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() + 6) % 7]!;
}

/** True for a real calendar date written YYYY-MM-DD (rejects 2027-02-30). */
export function isRealDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
}

/** Lower-case letters and digits only, for comparing holiday names. */
export const normalizeHolidayName = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "");

export type CalendarEntry = {
  date: string;
  /** The weekday printed in the notification; checked against the date by the tests. */
  weekday: (typeof WEEKDAYS)[number];
  name: string;
  /** Other names the same holiday may already be stored under. */
  aliases?: string[];
  type: "public" | "optional";
  category: HolidayCategory;
  /** The date depends on the sighting of the moon and may be revised officially. */
  tentative?: boolean;
  description?: string;
};

export type PublishedCalendar = {
  key: string;
  year: number;
  title: string;
  location: string;
  source: string;
  entries: CalendarEntry[];
};

const MOON = "Date depends on the sighting of the moon and may be revised by official notification.";
const GAZ = "Gazetted holiday, Government of Punjab.";
const RH = "Restricted holiday, Government of Punjab. Not a company-wide day off.";

const g = (date: string, weekday: CalendarEntry["weekday"], name: string, category: HolidayCategory, extra: Partial<CalendarEntry> = {}): CalendarEntry => ({
  date,
  weekday,
  name,
  type: "public",
  category,
  ...extra,
  description: extra.tentative ? `${GAZ} ${MOON}` : GAZ,
});
const r = (date: string, weekday: CalendarEntry["weekday"], name: string, extra: Partial<CalendarEntry> = {}): CalendarEntry => ({
  date,
  weekday,
  name,
  type: "optional",
  category: "optional",
  ...extra,
  description: extra.tentative ? `${RH} ${MOON}` : RH,
});

/**
 * Government of Punjab holidays for calendar year 2027, transcribed from the
 * Department of Personnel notification. Gazetted holidays are mandatory;
 * restricted holidays are optional. Raksha Bandhan (17 August 2027) is not a
 * holiday in the notification (offices open late), so it is not listed.
 */
export const PUNJAB_2027: PublishedCalendar = {
  key: "punjab-2027",
  year: 2027,
  title: "Government of Punjab holidays 2027",
  location: DEFAULT_OFFICE_LOCATION,
  source: "Govt. of Punjab, Dept. of Personnel (Personnel Policy-3 Branch) Notification No. 06/03/2026-2PP3/551 dated 15.10.2026; Punjab Govt. Gazette dated 30.10.2026",
  entries: [
    g("2027-01-15", "Friday", "Parkash Gurpurab Sri Guru Gobind Singh Ji", "religious", { aliases: ["Guru Gobind Singh Jayanti", "Guru Gobind Singh Ji Gurpurab"] }),
    g("2027-01-26", "Tuesday", "Republic Day", "national"),
    g("2027-02-20", "Saturday", "Birthday of Sri Guru Ravidas Ji", "regional", { aliases: ["Guru Ravidas Jayanti"] }),
    g("2027-03-06", "Saturday", "Maha Shivratri", "religious", { aliases: ["Maha Shivaratri", "Mahashivratri"] }),
    g("2027-03-10", "Wednesday", "Eid-ul-Fitr", "religious", { aliases: ["Id-ul-Fitr", "Eid ul Fitr", "Eid"], tentative: true }),
    g("2027-03-23", "Tuesday", "Holi", "religious"),
    g("2027-03-23", "Tuesday", "Shaheedi Diwas of Shaheed-e-Azam Bhagat Singh, Sukhdev and Rajguru Ji", "regional", { aliases: ["Shaheedi Diwas", "Shaheedi Diwas of Bhagat Singh, Sukhdev and Rajguru"] }),
    g("2027-03-26", "Friday", "Good Friday", "religious"),
    g("2027-04-08", "Thursday", "Birthday of Sri Guru Nabha Dass Ji", "regional"),
    g("2027-04-14", "Wednesday", "Vaisakhi", "regional", { aliases: ["Baisakhi"] }),
    g("2027-04-14", "Wednesday", "Birthday of Dr. B. R. Ambedkar", "company", { aliases: ["Ambedkar Jayanti", "Dr. Ambedkar Jayanti"] }),
    g("2027-04-15", "Thursday", "Ram Navami", "religious", { aliases: ["Sri Ram Navami"] }),
    g("2027-04-19", "Monday", "Mahavir Jayanti", "religious"),
    g("2027-05-01", "Saturday", "May Day", "company", { aliases: ["Labour Day"] }),
    g("2027-05-08", "Saturday", "Bhagwan Parshuram Jayanti", "religious", { aliases: ["Parshuram Jayanti"] }),
    g("2027-05-17", "Monday", "Eid-ul-Zuha (Bakrid)", "religious", { aliases: ["Id-ul-Zuha", "Bakrid", "Eid-ul-Zuha", "Eid-ul-Adha"], tentative: true }),
    g("2027-06-08", "Tuesday", "Shaheedi Diwas of Sri Guru Arjan Dev Ji", "regional", { aliases: ["Martyrdom Day of Sri Guru Arjan Dev Ji"] }),
    g("2027-06-18", "Friday", "Kabir Jayanti", "religious"),
    g("2027-07-31", "Saturday", "Shaheedi Diwas of Shaheed Udham Singh Ji", "regional", { aliases: ["Martyrdom Day of Shaheed Udham Singh Ji"] }),
    g("2027-08-15", "Sunday", "Independence Day", "national"),
    g("2027-08-25", "Wednesday", "Janmashtami", "religious", { aliases: ["Janam Ashtami", "Krishna Janmashtami"] }),
    g("2027-09-30", "Thursday", "Maharaja Agrasen Jayanti", "religious"),
    g("2027-10-02", "Saturday", "Gandhi Jayanti", "national", { aliases: ["Birthday of Mahatma Gandhi Ji", "Mahatma Gandhi's Birthday"] }),
    g("2027-10-09", "Saturday", "Dussehra", "religious", { aliases: ["Dussehra (Vijayadashami)", "Vijayadashami"] }),
    g("2027-10-15", "Friday", "Birthday of Maharishi Valmiki Ji", "religious", { aliases: ["Maharishi Valmiki Jayanti", "Valmiki Jayanti"] }),
    g("2027-10-29", "Friday", "Diwali", "religious", { aliases: ["Deepavali", "Diwali (Deepavali)"] }),
    g("2027-10-30", "Saturday", "Vishwakarma Day", "regional"),
    g("2027-11-14", "Sunday", "Gurpurab of Sri Guru Nanak Dev Ji", "religious", { aliases: ["Guru Nanak Dev Ji Gurpurab", "Guru Nanak Jayanti", "Guru Nanak's Birthday", "Birthday of Sri Guru Nanak Dev Ji"] }),
    g("2027-11-16", "Tuesday", "Shaheedi Diwas of S. Kartar Singh Sarabha Ji", "regional"),
    g("2027-12-03", "Friday", "Shaheedi Diwas of Sri Guru Tegh Bahadur Ji", "regional", { aliases: ["Guru Tegh Bahadur Ji Martyrdom Day", "Martyrdom Day of Sri Guru Tegh Bahadur Ji"] }),
    g("2027-12-25", "Saturday", "Christmas", "religious", { aliases: ["Christmas Day"] }),
    g("2027-12-28", "Tuesday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),

    r("2027-01-01", "Friday", "New Year's Day", { aliases: ["New Year Day", "New Year"] }),
    r("2027-01-13", "Wednesday", "Lohri"),
    r("2027-01-27", "Wednesday", "Nirvan Diwas of Bhagwan Adinath Ji"),
    r("2027-02-11", "Thursday", "Basant Panchami / Birthday of Satguru Ram Singh Ji", { aliases: ["Basant Panchami"] }),
    r("2027-03-08", "Monday", "International Women's Day"),
    r("2027-03-23", "Tuesday", "Hola Mohalla"),
    r("2027-05-20", "Thursday", "Buddha Purnima"),
    r("2027-06-14", "Monday", "Nirjala Ekadashi"),
    r("2027-06-16", "Wednesday", "Muharram", { tentative: true }),
    r("2027-06-29", "Tuesday", "Death Anniversary of Maharaja Ranjit Singh Ji"),
    r("2027-08-15", "Sunday", "Milad-un-Nabi (Id-e-Milad)", { aliases: ["Milad-un-Nabi", "Id-e-Milad", "Eid-e-Milad"], tentative: true }),
    r("2027-09-01", "Wednesday", "First Parkash Utsav of Sri Guru Granth Sahib Ji"),
    r("2027-09-04", "Saturday", "Samvatsari Diwas"),
    r("2027-09-05", "Sunday", "Birthday of Baba Jiwan Singh Ji"),
    r("2027-09-09", "Thursday", "Birthday of Baba Sri Chand Ji"),
    r("2027-09-12", "Sunday", "Saragarhi Day"),
    r("2027-09-14", "Tuesday", "Anant Chaturdashi"),
    r("2027-09-28", "Tuesday", "Birthday of Shaheed Bhagat Singh Ji"),
    r("2027-10-16", "Saturday", "Birthday of Baba Banda Singh Bahadur Ji"),
    r("2027-10-17", "Sunday", "Parkash Gurpurab Sri Guru Ram Das Ji"),
    r("2027-10-18", "Monday", "Karwa Chauth", { aliases: ["Karva Chauth"] }),
    r("2027-10-30", "Saturday", "Govardhan Puja"),
    r("2027-10-31", "Sunday", "Gurgaddi Diwas of Sri Guru Granth Sahib Ji"),
    r("2027-11-01", "Monday", "New Punjab Day"),
    r("2027-11-04", "Thursday", "Chhath Puja"),
    r("2027-11-10", "Wednesday", "Birthday of Sant Namdev Ji"),
    r("2027-12-26", "Sunday", "Shaheedi Sabha, Sri Fatehgarh Sahib"),
    r("2027-12-27", "Monday", "Shaheedi Sabha, Sri Fatehgarh Sahib"),
    r("2027-12-29", "Wednesday", "Shaheedi Sabha, Sri Fatehgarh Sahib"),
  ],
};

export const PUBLISHED_CALENDARS: PublishedCalendar[] = [PUNJAB_2027];
export const publishedCalendar = (key: string) => PUBLISHED_CALENDARS.find((c) => c.key === key);
