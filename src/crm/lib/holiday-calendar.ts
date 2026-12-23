/**
 * Holiday calendar reference data: labels, the classification rules and the
 * published holiday lists that can be imported. No database access here, so
 * both server and client code may import it.
 */

export const HOLIDAY_CATEGORIES = ["national", "company", "regional", "religious", "optional"] as const;
export type HolidayCategory = (typeof HOLIDAY_CATEGORIES)[number];

export const HOLIDAY_CATEGORY_LABEL: Record<HolidayCategory, string> = {
  national: "National Holiday",
  company: "Company / Civic Holiday",
  regional: "Punjab Regional Holiday",
  religious: "Religious Holiday",
  optional: "Optional Holiday",
};

/**
 * What a holiday is to Midis. Only "mandatory_company" and "company_special"
 * are days off: they alone are stored with type "public", which is what
 * attendance, leave counts, payroll and reports read. Everything else is
 * information and changes no calculation.
 */
export const HOLIDAY_CLASSIFICATIONS = ["mandatory_company", "company_special", "optional_company", "restricted", "government_reference", "bank"] as const;
export type HolidayClassification = (typeof HOLIDAY_CLASSIFICATIONS)[number];

export const HOLIDAY_CLASSIFICATION_LABEL: Record<HolidayClassification, string> = {
  mandatory_company: "Mandatory Company Holiday",
  company_special: "Company Special Holiday",
  optional_company: "Optional Company Holiday",
  restricted: "Restricted Holiday",
  government_reference: "Government Reference Holiday",
  bank: "Bank Holiday",
};

export const HOLIDAY_CLASSIFICATION_HINT: Record<HolidayClassification, string> = {
  mandatory_company: "A day off for everyone at Midis.",
  company_special: "A one-off day off declared by the company.",
  optional_company: "A normal working day unless an employee takes it as leave.",
  restricted: "A restricted holiday an employee may choose; a normal working day otherwise.",
  government_reference: "Observed by government offices. Shown for reference only; not a Midis day off.",
  bank: "Banks are closed. Shown for reference only; not a Midis day off.",
};

/** The stored `type` that goes with a classification. "public" is the only thing calculations treat as a day off. */
export const classificationType = (c: HolidayClassification): "public" | "optional" => (c === "mandatory_company" || c === "company_special" ? "public" : "optional");
/** Government and bank holidays are reference rows: they stay out of the dashboard, the calendar and attendance. */
export const isReferenceOnly = (c: HolidayClassification) => c === "government_reference" || c === "bank";

/** "public" is a mandatory day off; "optional" is not. */
export const HOLIDAY_TYPE_LABEL = { public: "Mandatory", optional: "Optional" } as const;

export const ALL_LOCATIONS = "All locations";
export const DEFAULT_OFFICE_LOCATION = "Punjab";
export const BANK_LOCATION = "Punjab (banks)";
export const COMPANY_SECTOR = "Midis (company policy)";
export const HOLIDAY_SECTORS = [COMPANY_SECTOR, "All establishments", "Punjab Government offices", "Central Government offices", "Punjab and Central Government offices", "Banks"] as const;

export const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;
type Weekday = (typeof WEEKDAYS)[number];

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

/* ------------------------------------------------------------------ lists */

export const HOLIDAY_LISTS = ["national", "punjab_gazetted", "punjab_restricted", "central_gazetted", "central_restricted", "bank"] as const;
export type HolidayList = (typeof HOLIDAY_LISTS)[number];

export const HOLIDAY_LIST_LABEL: Record<HolidayList, string> = {
  national: "National",
  punjab_gazetted: "Punjab gazetted",
  punjab_restricted: "Punjab restricted",
  central_gazetted: "Central gazetted",
  central_restricted: "Central restricted",
  bank: "Bank (NI Act)",
};

const LIST_PHRASE: Record<HolidayList, string> = {
  national: "National holiday.",
  punjab_gazetted: "Gazetted holiday, Government of Punjab.",
  punjab_restricted: "Restricted holiday, Government of Punjab.",
  central_gazetted: "Holiday for Central Government offices in Punjab.",
  central_restricted: "Restricted holiday, Central Government offices.",
  bank: "Bank holiday in Punjab under the Negotiable Instruments Act, 1881.",
};

export type ListEntry = {
  date: string;
  /** The weekday printed in the source; checked against the date by the tests. */
  weekday: Weekday;
  name: string;
  /** Other names the same occasion is printed or stored under. */
  aliases?: string[];
  category: HolidayCategory;
  /** The date depends on the sighting of the moon and may be revised officially. */
  tentative?: boolean;
  /** Something HR should check before relying on this row. */
  confirm?: string;
};

export type PublishedList = { authority: string; reference: string; entries: ListEntry[] };
export type YearCatalogue = { year: number; lists: Record<HolidayList, PublishedList> };

const e = (date: string, weekday: Weekday, name: string, category: HolidayCategory, extra: Partial<ListEntry> = {}): ListEntry => ({ date, weekday, name, category, ...extra });

const MOON = "Date depends on the sighting of the moon and may be revised by official notification.";
const CENTRAL_PICK = "One of the three optional central holidays; the choice for Punjab is taken from the Punjab Postal Circle list. Confirm with the local Central Government Employees Welfare Coordination Committee.";

/**
 * 2027.
 *
 * Punjab: Department of Personnel notification No. 06/03/2026-2PP3/551 dated
 * 15.10.2026: 32 gazetted holidays and 27 restricted occasions (29 dates).
 * Raksha Bandhan is not a holiday in it (offices open late), so it is absent
 * from the Punjab lists.
 *
 * Central: DoPT O.M. F.No. 12/2/2023-JCA dated 16.07.2026. Offices outside
 * Delhi observe the 14 compulsory holidays of para 2 plus three chosen from
 * the 12 optional occasions of para 3.1; for Punjab those three are Holi,
 * Janmashtami and an additional day for Dussehra. The restricted list is
 * Annexure II of the O.M. (drawn up for Delhi; committees elsewhere may vary it).
 *
 * Bank: Punjab notification No. 06/03/2026-2PP3/556 under Section 25 of the
 * Negotiable Instruments Act, 1881: 16 holidays. This is a separate schedule
 * from the government-office list.
 */
const Y2027: YearCatalogue = {
  year: 2027,
  lists: {
    national: {
      authority: "Government of India",
      reference: "",
      entries: [
        e("2027-01-26", "Tuesday", "Republic Day", "national"),
        e("2027-08-15", "Sunday", "Independence Day", "national"),
        e("2027-10-02", "Saturday", "Gandhi Jayanti", "national", { aliases: ["Mahatma Gandhi's Birthday", "Birthday of Mahatma Gandhi Ji", "Birthday of Mahatma Gandhi"] }),
      ],
    },
    punjab_gazetted: {
      authority: "Government of Punjab",
      reference: "Govt. of Punjab, Dept. of Personnel (Personnel Policy-3 Branch) Notification No. 06/03/2026-2PP3/551 dated 15.10.2026; Punjab Govt. Gazette dated 30.10.2026",
      entries: [
        e("2027-01-15", "Friday", "Parkash Gurpurab Sri Guru Gobind Singh Ji", "religious", { aliases: ["Guru Gobind Singh Jayanti", "Guru Gobind Singh Ji Gurpurab", "Guru Gobind Singh's Birthday"] }),
        e("2027-01-26", "Tuesday", "Republic Day", "national"),
        e("2027-02-20", "Saturday", "Birthday of Sri Guru Ravidas Ji", "regional", { aliases: ["Guru Ravidas Jayanti", "Guru Ravidas's Birthday"] }),
        e("2027-03-06", "Saturday", "Maha Shivratri", "religious", { aliases: ["Maha Shivaratri", "Mahashivratri"] }),
        e("2027-03-10", "Wednesday", "Eid-ul-Fitr", "religious", { aliases: ["Id-ul-Fitr", "Eid ul Fitr", "Eid"], tentative: true }),
        e("2027-03-23", "Tuesday", "Holi", "religious"),
        e("2027-03-23", "Tuesday", "Shaheedi Diwas of Shaheed-e-Azam Bhagat Singh, Sukhdev and Rajguru Ji", "regional", { aliases: ["Shaheedi Diwas", "Shaheedi Diwas of Bhagat Singh, Sukhdev and Rajguru"] }),
        e("2027-03-26", "Friday", "Good Friday", "religious"),
        e("2027-04-08", "Thursday", "Birthday of Sri Guru Nabha Dass Ji", "regional"),
        e("2027-04-14", "Wednesday", "Vaisakhi", "regional", { aliases: ["Baisakhi"] }),
        e("2027-04-14", "Wednesday", "Birthday of Dr. B. R. Ambedkar", "company", { aliases: ["Ambedkar Jayanti", "Dr. Ambedkar Jayanti"] }),
        e("2027-04-15", "Thursday", "Ram Navami", "religious", { aliases: ["Sri Ram Navami"] }),
        e("2027-04-19", "Monday", "Mahavir Jayanti", "religious"),
        e("2027-05-01", "Saturday", "May Day", "company", { aliases: ["Labour Day"] }),
        e("2027-05-08", "Saturday", "Bhagwan Parshuram Jayanti", "religious", { aliases: ["Parshuram Jayanti"] }),
        e("2027-05-17", "Monday", "Eid-ul-Zuha (Bakrid)", "religious", { aliases: ["Id-ul-Zuha", "Id-ul-Zuha (Bakrid)", "Bakrid", "Eid-ul-Zuha", "Eid-ul-Adha"], tentative: true }),
        e("2027-06-08", "Tuesday", "Shaheedi Diwas of Sri Guru Arjan Dev Ji", "regional", { aliases: ["Martyrdom Day of Sri Guru Arjan Dev Ji"] }),
        e("2027-06-18", "Friday", "Kabir Jayanti", "religious"),
        e("2027-07-31", "Saturday", "Shaheedi Diwas of Shaheed Udham Singh Ji", "regional", { aliases: ["Martyrdom Day of Shaheed Udham Singh Ji"] }),
        e("2027-08-15", "Sunday", "Independence Day", "national"),
        e("2027-08-25", "Wednesday", "Janmashtami", "religious", { aliases: ["Janam Ashtami", "Krishna Janmashtami", "Janmashtami (Vaishnava)"] }),
        e("2027-09-30", "Thursday", "Maharaja Agrasen Jayanti", "religious"),
        e("2027-10-02", "Saturday", "Gandhi Jayanti", "national", { aliases: ["Birthday of Mahatma Gandhi Ji", "Mahatma Gandhi's Birthday"] }),
        e("2027-10-09", "Saturday", "Dussehra", "religious", { aliases: ["Dussehra (Vijayadashami)", "Dussehra (Vijaya Dashmi)", "Vijayadashami"] }),
        e("2027-10-15", "Friday", "Birthday of Maharishi Valmiki Ji", "religious", { aliases: ["Maharishi Valmiki Jayanti", "Maharishi Valmiki's Birthday", "Valmiki Jayanti"] }),
        e("2027-10-29", "Friday", "Diwali", "religious", { aliases: ["Deepavali", "Diwali (Deepavali)"] }),
        e("2027-10-30", "Saturday", "Vishwakarma Day", "regional"),
        e("2027-11-14", "Sunday", "Gurpurab of Sri Guru Nanak Dev Ji", "religious", { aliases: ["Guru Nanak Dev Ji Gurpurab", "Guru Nanak Jayanti", "Guru Nanak's Birthday", "Birthday of Sri Guru Nanak Dev Ji"] }),
        e("2027-11-16", "Tuesday", "Shaheedi Diwas of S. Kartar Singh Sarabha Ji", "regional"),
        e("2027-12-03", "Friday", "Shaheedi Diwas of Sri Guru Tegh Bahadur Ji", "regional", { aliases: ["Guru Tegh Bahadur Ji Martyrdom Day", "Martyrdom Day of Sri Guru Tegh Bahadur Ji"] }),
        e("2027-12-25", "Saturday", "Christmas", "religious", { aliases: ["Christmas Day"] }),
        e("2027-12-28", "Tuesday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),
      ],
    },
    punjab_restricted: {
      authority: "Government of Punjab",
      reference: "Govt. of Punjab, Dept. of Personnel (Personnel Policy-3 Branch) Notification No. 06/03/2026-2PP3/551 dated 15.10.2026; Punjab Govt. Gazette dated 30.10.2026",
      entries: [
        e("2027-01-01", "Friday", "New Year's Day", "company", { aliases: ["New Year Day", "New Year"] }),
        e("2027-01-13", "Wednesday", "Lohri", "regional"),
        e("2027-01-27", "Wednesday", "Nirvan Diwas of Bhagwan Adinath Ji", "religious"),
        e("2027-02-11", "Thursday", "Basant Panchami / Birthday of Satguru Ram Singh Ji", "religious", { aliases: ["Basant Panchami"] }),
        e("2027-03-08", "Monday", "International Women's Day", "company"),
        e("2027-03-23", "Tuesday", "Hola Mohalla", "regional"),
        e("2027-05-20", "Thursday", "Buddha Purnima", "religious"),
        e("2027-06-14", "Monday", "Nirjala Ekadashi", "religious"),
        e("2027-06-16", "Wednesday", "Muharram", "religious", { tentative: true }),
        e("2027-06-29", "Tuesday", "Death Anniversary of Maharaja Ranjit Singh Ji", "regional"),
        e("2027-08-15", "Sunday", "Milad-un-Nabi (Id-e-Milad)", "religious", { aliases: ["Milad-un-Nabi", "Id-e-Milad", "Eid-e-Milad"], tentative: true }),
        e("2027-09-01", "Wednesday", "First Parkash Utsav of Sri Guru Granth Sahib Ji", "religious"),
        e("2027-09-04", "Saturday", "Samvatsari Diwas", "religious"),
        e("2027-09-05", "Sunday", "Birthday of Baba Jiwan Singh Ji", "regional"),
        e("2027-09-09", "Thursday", "Birthday of Baba Sri Chand Ji", "religious"),
        e("2027-09-12", "Sunday", "Saragarhi Day", "regional"),
        e("2027-09-14", "Tuesday", "Anant Chaturdashi", "religious"),
        e("2027-09-28", "Tuesday", "Birthday of Shaheed Bhagat Singh Ji", "regional"),
        e("2027-10-16", "Saturday", "Birthday of Baba Banda Singh Bahadur Ji", "regional"),
        e("2027-10-17", "Sunday", "Parkash Gurpurab Sri Guru Ram Das Ji", "religious"),
        e("2027-10-18", "Monday", "Karwa Chauth", "religious", { aliases: ["Karva Chauth"] }),
        e("2027-10-30", "Saturday", "Govardhan Puja", "religious"),
        e("2027-10-31", "Sunday", "Gurgaddi Diwas of Sri Guru Granth Sahib Ji", "religious"),
        e("2027-11-01", "Monday", "New Punjab Day", "regional"),
        e("2027-11-04", "Thursday", "Chhath Puja", "religious"),
        e("2027-11-10", "Wednesday", "Birthday of Sant Namdev Ji", "religious"),
        e("2027-12-26", "Sunday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),
        e("2027-12-27", "Monday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),
        e("2027-12-29", "Wednesday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),
      ],
    },
    central_gazetted: {
      authority: "Government of India (DoPT)",
      reference: "Govt. of India, DoPT O.M. F.No. 12/2/2023-JCA dated 16.07.2026 (para 2 and 3.1, offices outside Delhi)",
      entries: [
        e("2027-01-26", "Tuesday", "Republic Day", "national"),
        e("2027-03-10", "Wednesday", "Id-ul-Fitr", "religious", { aliases: ["Eid-ul-Fitr"], tentative: true }),
        e("2027-03-23", "Tuesday", "Holi", "religious", { confirm: CENTRAL_PICK }),
        e("2027-03-26", "Friday", "Good Friday", "religious"),
        e("2027-04-19", "Monday", "Mahavir Jayanti", "religious"),
        e("2027-05-17", "Monday", "Id-ul-Zuha (Bakrid)", "religious", { aliases: ["Eid-ul-Zuha (Bakrid)"], tentative: true }),
        e("2027-05-20", "Thursday", "Buddha Purnima", "religious"),
        e("2027-06-16", "Wednesday", "Muharram", "religious", { tentative: true }),
        e("2027-08-15", "Sunday", "Independence Day", "national"),
        e("2027-08-15", "Sunday", "Milad-un-Nabi (Id-e-Milad)", "religious", { aliases: ["Prophet Mohammad's Birthday"], tentative: true }),
        e("2027-08-25", "Wednesday", "Janmashtami (Vaishnava)", "religious", { aliases: ["Janmashtami"], confirm: CENTRAL_PICK }),
        e("2027-10-02", "Saturday", "Mahatma Gandhi's Birthday", "national", { aliases: ["Gandhi Jayanti"] }),
        e("2027-10-08", "Friday", "Dussehra (Mahanavami)", "religious", { aliases: ["Dussehra (Mahanavmi)", "Additional day for Dussehra"], confirm: CENTRAL_PICK }),
        e("2027-10-09", "Saturday", "Dussehra (Vijaya Dashmi)", "religious", { aliases: ["Dussehra"] }),
        e("2027-10-29", "Friday", "Diwali (Deepavali)", "religious", { aliases: ["Diwali"] }),
        e("2027-11-14", "Sunday", "Guru Nanak's Birthday", "religious"),
        e("2027-12-25", "Saturday", "Christmas Day", "religious", { aliases: ["Christmas"] }),
      ],
    },
    central_restricted: {
      authority: "Government of India (DoPT)",
      reference: "Govt. of India, DoPT O.M. F.No. 12/2/2023-JCA dated 16.07.2026 (Annexure II, restricted holidays)",
      entries: [
        e("2027-01-01", "Friday", "New Year's Day", "company"),
        e("2027-01-14", "Thursday", "Makar Sankranti / Magha Bihu", "religious", { aliases: ["Makar Sankranti", "Maghi"] }),
        e("2027-01-15", "Friday", "Pongal / Guru Gobind Singh's Birthday", "religious", { aliases: ["Guru Gobind Singh's Birthday", "Pongal"] }),
        e("2027-02-11", "Thursday", "Sri Panchami / Basant Panchami", "religious", { aliases: ["Basant Panchami"] }),
        e("2027-02-19", "Friday", "Shivaji Jayanti", "company"),
        e("2027-02-20", "Saturday", "Guru Ravidas's Birthday", "religious"),
        e("2027-03-02", "Tuesday", "Swami Dayananda Saraswati's Birthday", "religious"),
        e("2027-03-05", "Friday", "Jamat-ul-Vida", "religious"),
        e("2027-03-06", "Saturday", "Maha Shivratri", "religious"),
        e("2027-03-22", "Monday", "Holika Dahan / Dolyatra", "religious"),
        e("2027-03-28", "Sunday", "Easter Sunday", "religious"),
        e("2027-04-07", "Wednesday", "Chaitra Sukladi / Gudi Padava / Ugadi / Cheti Chand / 1st Navratra", "religious"),
        e("2027-04-14", "Wednesday", "Vaisakhi / Vishu / Meshadi", "religious", { aliases: ["Vaisakhi"] }),
        e("2027-04-15", "Thursday", "Vaisakhadi (Bengal) / Bahag Bihu (Assam)", "religious"),
        e("2027-05-09", "Sunday", "Guru Rabindranath Tagore's Birthday", "company"),
        e("2027-07-05", "Monday", "Rath Yatra", "religious"),
        e("2027-08-15", "Sunday", "Parsi New Year's Day / Nauroz", "religious"),
        e("2027-08-17", "Tuesday", "Raksha Bandhan", "religious"),
        e("2027-09-04", "Saturday", "Ganesh Chaturthi / Vinayak Chaturthi", "religious"),
        e("2027-09-12", "Sunday", "Onam or Thiru Onam Day", "religious"),
        e("2027-10-06", "Wednesday", "Dussehra (Saptami)", "religious", { confirm: "Printed in only one of the two reproductions of Annexure II that were read. Check the O.M. before relying on it." }),
        e("2027-10-07", "Thursday", "Dussehra (Mahashtami)", "religious"),
        e("2027-10-08", "Friday", "Dussehra (Mahanavmi)", "religious", { aliases: ["Dussehra (Mahanavami)"] }),
        e("2027-10-15", "Friday", "Maharishi Valmiki's Birthday", "religious"),
        e("2027-10-18", "Monday", "Karaka Chaturthi (Karwa Chauth)", "religious", { aliases: ["Karwa Chauth"] }),
        e("2027-10-28", "Thursday", "Naraka Chaturdasi", "religious"),
        e("2027-10-30", "Saturday", "Govardhan Puja", "religious"),
        e("2027-10-31", "Sunday", "Bhai Duj", "religious"),
        e("2027-11-04", "Thursday", "Pratihar Shashthi / Surya Shashthi (Chhath Puja)", "religious", { aliases: ["Chhath Puja"] }),
        e("2027-11-24", "Wednesday", "Guru Teg Bahadur's Martyrdom Day (central date)", "religious"),
        e("2027-12-12", "Sunday", "Hazrat Ali's Birthday", "religious"),
        e("2027-12-24", "Friday", "Christmas Eve", "religious"),
      ],
    },
    bank: {
      authority: "Government of Punjab (Negotiable Instruments Act, 1881)",
      reference: "Govt. of Punjab, Dept. of Personnel (Personnel Policies-3 Branch) Notification No. 06/03/2026-2PP3/556 under Section 25, Negotiable Instruments Act, 1881",
      entries: [
        e("2027-01-26", "Tuesday", "Republic Day", "national"),
        e("2027-02-20", "Saturday", "Birthday of Sri Guru Ravidas Ji", "regional"),
        e("2027-03-06", "Saturday", "Maha Shivratri", "religious"),
        e("2027-03-10", "Wednesday", "Eid-ul-Fitr", "religious", { tentative: true }),
        e("2027-03-23", "Tuesday", "Holi", "religious"),
        e("2027-04-01", "Thursday", "Bank Holiday (Annual Account Closing)", "company"),
        e("2027-04-14", "Wednesday", "Vaisakhi", "regional", { aliases: ["Baisakhi"] }),
        e("2027-05-17", "Monday", "Eid-ul-Zuha (Bakrid)", "religious", { tentative: true }),
        e("2027-08-15", "Sunday", "Independence Day", "national"),
        e("2027-08-25", "Wednesday", "Janmashtami", "religious"),
        e("2027-10-02", "Saturday", "Gandhi Jayanti", "national", { aliases: ["Birthday of Mahatma Gandhi"] }),
        e("2027-10-09", "Saturday", "Dussehra", "religious"),
        e("2027-10-15", "Friday", "Birthday of Maharishi Valmiki Ji", "religious"),
        e("2027-10-29", "Friday", "Diwali", "religious"),
        e("2027-12-03", "Friday", "Shaheedi Diwas of Sri Guru Tegh Bahadur Ji", "regional", { aliases: ["Martyrdom Day of Sri Guru Tegh Bahadur Ji"] }),
        e("2027-12-28", "Tuesday", "Shaheedi Sabha, Sri Fatehgarh Sahib", "regional"),
      ],
    },
  },
};

export const HOLIDAY_CATALOGUES: YearCatalogue[] = [Y2027];
export const holidayCatalogue = (year: number) => HOLIDAY_CATALOGUES.find((c) => c.year === year);

/* ------------------------------------------------------- merged occasions */

/**
 * One row to store: an occasion on a date, with every list that names it.
 * The government lists are merged so the same occasion is never stored twice;
 * bank holidays are a separate schedule and keep their own rows.
 */
export type Occasion = {
  date: string;
  weekday: Weekday;
  name: string;
  /** Normalized forms of every name the occasion is known by, for duplicate checks. */
  keys: string[];
  category: HolidayCategory;
  tentative: boolean;
  lists: HolidayList[];
  pool: "general" | "bank";
  classification: HolidayClassification;
  type: "public" | "optional";
  sector: string;
  location: string;
  sourceAuthority: string;
  source: string;
  description: string;
  /** Reasons HR should look at this row. Empty when nothing needs confirming. */
  confirm: string[];
};

const uniq = <T,>(xs: T[]) => [...new Set(xs)];

function sectorOf(lists: HolidayList[]): string {
  if (lists.includes("bank")) return "Banks";
  if (lists.includes("national")) return "All establishments";
  const punjab = lists.some((l) => l.startsWith("punjab"));
  const central = lists.some((l) => l.startsWith("central"));
  return punjab && central ? "Punjab and Central Government offices" : central ? "Central Government offices" : "Punjab Government offices";
}

/** Every occasion of a year's catalogue, merged and classified. Empty when the year has no catalogue. */
export function catalogueOccasions(year: number): Occasion[] {
  const cat = holidayCatalogue(year);
  if (!cat) return [];
  type Draft = { date: string; weekday: Weekday; name: string; keys: Set<string>; category: HolidayCategory; tentative: boolean; lists: HolidayList[]; notes: string[] };
  const general: Draft[] = [];
  const bank: Draft[] = [];
  for (const list of HOLIDAY_LISTS) {
    for (const en of cat.lists[list].entries) {
      const keys = [en.name, ...(en.aliases ?? [])].map(normalizeHolidayName);
      const pool = list === "bank" ? bank : general;
      const hit = list === "bank" ? undefined : pool.find((d) => d.date === en.date && keys.some((k) => d.keys.has(k)));
      if (hit) {
        keys.forEach((k) => hit.keys.add(k));
        hit.lists.push(list);
        hit.tentative ||= !!en.tentative;
        if (en.confirm) hit.notes.push(en.confirm);
      } else {
        pool.push({ date: en.date, weekday: en.weekday, name: en.name, keys: new Set(keys), category: en.category, tentative: !!en.tentative, lists: [list], notes: en.confirm ? [en.confirm] : [] });
      }
    }
  }
  const finish = (d: Draft, pool: "general" | "bank"): Occasion => {
    const classification: HolidayClassification = pool === "bank" ? "bank" : d.lists.includes("national") ? "mandatory_company" : d.lists.some((l) => l.endsWith("gazetted")) ? "government_reference" : "restricted";
    const confirm = [...d.notes];
    if (d.tentative) confirm.unshift(MOON);
    if (classification === "government_reference") confirm.push("Government offices are closed. HR decides whether Midis observes it.");
    if (classification === "bank") confirm.push("Taken from a news report of the notification, not the notification itself. Check it against the notification or the RBI holiday list.");
    const tail =
      classification === "government_reference"
        ? "Government reference only: not a Midis day off unless HR approves it."
        : classification === "restricted"
          ? "Not a company-wide day off."
          : classification === "bank"
            ? "Reference only: not a Midis day off."
            : "";
    return {
      date: d.date,
      weekday: d.weekday,
      name: d.name,
      keys: [...d.keys],
      category: d.category,
      tentative: d.tentative,
      lists: d.lists,
      pool,
      classification,
      type: classificationType(classification),
      sector: sectorOf(d.lists),
      location: pool === "bank" ? BANK_LOCATION : d.lists.includes("national") ? ALL_LOCATIONS : DEFAULT_OFFICE_LOCATION,
      sourceAuthority: uniq(d.lists.map((l) => cat.lists[l].authority)).join("; "),
      source: uniq(d.lists.map((l) => cat.lists[l].reference).filter(Boolean)).join(" | "),
      description: [...d.lists.map((l) => LIST_PHRASE[l]), tail, d.tentative ? MOON : ""].filter(Boolean).join(" "),
      confirm,
    };
  };
  return [...general.map((d) => finish(d, "general")), ...bank.map((d) => finish(d, "bank"))].sort((a, b) => a.date.localeCompare(b.date) || a.pool.localeCompare(b.pool) * -1 || a.name.localeCompare(b.name));
}

/* ----------------------------------------------------------- import groups */

export const IMPORT_GROUPS = ["punjab", "central", "restricted", "national", "regional_religious", "company", "bank"] as const;
export type ImportGroup = (typeof IMPORT_GROUPS)[number];

export const IMPORT_GROUP_LABEL: Record<ImportGroup, string> = {
  punjab: "Punjab Government",
  central: "Central Government",
  restricted: "Restricted Holidays",
  national: "National Holidays",
  regional_religious: "Regional and Religious Holidays",
  company: "Private-Sector / Company Holidays",
  bank: "Bank Holidays",
};

export const IMPORT_GROUP_HINT: Record<ImportGroup, string> = {
  punjab: "Gazetted holidays of the Government of Punjab. Saved as government reference holidays.",
  central: "Holidays for Central Government offices in Punjab. Saved as government reference holidays.",
  restricted: "Restricted holidays of the Punjab and Central lists. Never a company-wide day off.",
  national: "Republic Day, Independence Day and Gandhi Jayanti. Saved as mandatory company holidays.",
  regional_religious: "Every regional and religious occasion in the government lists, gazetted or restricted.",
  company: "No published list exists for private companies. HR sets these dates with Add holiday.",
  bank: "Punjab bank holidays under the Negotiable Instruments Act. A separate schedule, saved for reference.",
};

export const parseImportGroups = (raw: string[]): ImportGroup[] => IMPORT_GROUPS.filter((g) => raw.includes(g));

/** True when an occasion belongs to any of the chosen groups. */
export function occasionInGroups(o: Occasion, groups: ImportGroup[]): boolean {
  if (o.pool === "bank") return groups.includes("bank");
  return (
    (groups.includes("national") && o.lists.includes("national")) ||
    (groups.includes("punjab") && o.lists.includes("punjab_gazetted")) ||
    (groups.includes("central") && o.lists.includes("central_gazetted")) ||
    (groups.includes("restricted") && (o.lists.includes("punjab_restricted") || o.lists.includes("central_restricted"))) ||
    (groups.includes("regional_religious") && (o.category === "regional" || o.category === "religious"))
  );
}
