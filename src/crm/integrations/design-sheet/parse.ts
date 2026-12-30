import { createHash } from "node:crypto";
import type { DesignCell, DesignSheet } from "@/crm/db/schema";
import { columnLetter } from "./xlsx";

/*
 * Pure rules for the designer workbook: which cells belong together, what an
 * entry says, and what is uncertain about it. No database access.
 *
 * Work sheets (Mining, He Capitals, midis): dates in column A, general
 * headings in B–D, then one column per client holding designer names, usually
 * followed by an unnamed or “drive link” column holding the work and its link.
 */

export const WORK_SHEETS = ["Mining", "He Capitals", "midis"] as const;
export const REFERENCE_SHEETS = ["Reports", "Article", "TASK LIST"] as const;

/** Case, spacing and punctuation-insensitive key. */
export const nameKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
export const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
export const isWorkSheet = (name: string) => WORK_SHEETS.some((w) => nameKey(w) === nameKey(name));

const isLinkHeading = (h: string) => /^(drive\s*)?links?$/i.test(squash(h));

export type SourceEntry = {
  /** Stable reference: sheet, client heading and date (not the cell address, which moves when rows are inserted). */
  ref: string;
  sheet: string;
  /** Cells this entry was read from, e.g. "I3, J3". */
  cell: string;
  client: string;
  clientKey: string;
  date: string | null;
  /** Column A as shown. */
  dateText: string;
  designers: string[];
  work: string;
  links: string[];
  /** Whole-row text from columns B–D, if any. */
  rowStatus: string;
  contentHash: string;
  /** Things worth knowing that don't stop an import. */
  notes: string[];
  /** Things a person has to decide. */
  issues: Issue[];
  /** Kind of work named in the cell ("posts", "report"…), or null when it holds only dates, names or file names. */
  workType: string | null;
};
export type Issue = { code: "no_date" | "date_mismatch" | "no_designer" | "no_details" | "unknown_designer" | "ambiguous_designer" | "client_unresolved" | "already_in_crm" | "task_deleted" | "edited_in_crm" | "possible_move" | "target_missing"; text: string };

/* ------------------------------------------------------------ dates in text */

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_WORDS = new RegExp(String.raw`(?<!\d)(\d{1,2})\s*(${MONTHS.join("|")})[a-z]*(?:\s*,?\s*\d{4})?`, "gi");
const DATE_NUMBERS = /(?<![\d(])(\d{1,2})[\s/.-]+(\d{1,2})(?:[\s/.-]+(\d{4}|\d{2}))?(?![\d)])/g;
const EXTENSION = /\.(jpe?g|png|webp|gif|pdf|mp4|mov|psd|ai|svg|pptx?|docx?|zip)\b/gi;
const URL_TEXT = /https?:\/\/\S+/gi;

/** Every day + month the text clearly states (day first, as the workbook writes them). */
export function datesIn(text: string): { day: number; month: number }[] {
  const out: { day: number; month: number }[] = [];
  const add = (day: number, month: number) => day >= 1 && day <= 31 && month >= 1 && month <= 12 && out.push({ day, month });
  const rest = text
    .replace(URL_TEXT, " ")
    .replace(EXTENSION, " ")
    .replace(DATE_WORDS, (_, d, m) => (add(+d, MONTHS.indexOf(String(m).toLowerCase()) + 1), " | "));
  for (const m of rest.matchAll(DATE_NUMBERS)) add(+m[1]!, +m[2]!);
  return out;
}

/* ------------------------------------------------------------ kind of work */

const WORK_TYPES: [string, RegExp][] = [
  ["email template", /\b(e-?)?mail\s*templates?|\btemplates?\b/i],
  ["mailchimp", /mail\s*chimp/i],
  ["posts", /\bposts?\b/i],
  ["report", /reports?\b/i],
  ["article", /\barticles?\b/i],
  ["banner", /\bbanners?\b/i],
  ["thumbnail", /\bthumbnails?\b/i],
  ["qr codes", /\bqr\s*codes?\b/i],
  ["company overview", /\boverview\b/i],
  ["invoice", /\binvoices?\b/i],
  ["analytics", /\banalytics\b/i],
  ["ads", /\bads?\b/i],
  ["design system", /\bdesign system\b/i],
  ["magazine", /\bmagazines?\b/i],
  ["fixture", /\bfixtures?\b/i],
  ["event", /\bevents?\b/i],
  ["video", /\bvideos?\b/i],
  ["logo", /\blogos?\b/i],
  ["brochure", /\bbrochures?\b/i],
  ["presentation", /\b(presentations?|slides?|deck design)\b/i],
];

export function workTypeOf(work: string, client: string): string | null {
  let t = work.replace(URL_TEXT, " ");
  // The client's own name isn't a kind of work (“Magazine” under MAGAZINE).
  const name = squash(client).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s*");
  if (name) t = t.replace(new RegExp(name, "gi"), " ");
  const found = WORK_TYPES.filter(([, re]) => re.test(t)).map(([k]) => k);
  return found.length ? found.sort().join(" + ") : null;
}

/** A readable title from the cell text: dates, links, file endings and designers' names removed. Never just a name or date. */
export function titleFrom(work: string, designers: string[]): string {
  let t = work.replace(URL_TEXT, " ").replace(EXTENSION, " ").replace(/\(\d+\)/g, " ").replace(DATE_WORDS, " ").replace(DATE_NUMBERS, " ");
  for (const d of designers) t = t.replace(new RegExp(`(?<![\\p{L}])${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}])`, "giu"), " ");
  t = squash(t.replace(/(^|\s)\d{1,2}(?=\s|$)/g, " ")).replace(/^[\s\-–,.:]+|[\s\-–,:]+$/g, "");
  return t.length > 140 ? `${t.slice(0, 137).trimEnd()}…` : t;
}

/** Whether a title typed by a person is only a designer's name, a date or a number. */
export const isEmptyTitle = (title: string, designers: string[]) => !/\p{L}/u.test(titleFrom(title, designers));

/* ------------------------------------------------------------ extraction */

export const splitNames = (cell: string) => {
  const seen = new Map<string, string>();
  for (const p of cell.split(/[,;&/+\n]|\band\b/i)) {
    const name = squash(p);
    if (nameKey(name) && !seen.has(nameKey(name))) seen.set(nameKey(name), name);
  }
  return [...seen.values()];
};

export const contentHash = (e: { date: string | null; designers: string[]; work: string; links: string[]; rowStatus: string }) => hash(e.date, e.designers.map(nameKey).sort(), squash(e.work).toLowerCase(), [...e.links].sort(), squash(e.rowStatus).toLowerCase());

type ClientColumn = { col: number; heading: string; key: string; details: number[]; occurrence: number };

/** Client columns and the detail columns that follow each (headed “drive link”, or not headed at all). */
export function clientColumns(sheet: DesignSheet): ClientColumn[] {
  const header = sheet.rows.find((r) => r.n === 1)?.c ?? {};
  const out: ClientColumn[] = [];
  const seen = new Map<string, number>();
  for (let col = 5; col <= sheet.cols; col++) {
    const h = squash(header[col]?.v ?? "");
    if (h && !isLinkHeading(h)) {
      const key = nameKey(h) || h;
      const occurrence = (seen.get(key) ?? 0) + 1;
      seen.set(key, occurrence);
      out.push({ col, heading: h, key, details: [], occurrence });
    } else out.at(-1)?.details.push(col);
  }
  return out;
}

export function sheetProblem(sheet: DesignSheet): string | null {
  const header = sheet.rows.find((r) => r.n === 1)?.c ?? {};
  if (!/^dates?$/i.test(squash(header[1]?.v ?? ""))) return `The “${sheet.name}” sheet doesn't have DATE in cell A1.`;
  if (!clientColumns(sheet).length) return `The “${sheet.name}” sheet has no client headings from column E onward.`;
  return null;
}

export function extractEntries(sheets: DesignSheet[]): SourceEntry[] {
  const out: SourceEntry[] = [];
  const allNames = new Set<string>();
  for (const sheet of sheets.filter((s) => isWorkSheet(s.name))) {
    const columns = clientColumns(sheet);
    const headerCells = sheet.rows.find((r) => r.n === 1)?.c ?? {};
    const used = new Map<string, number>();
    for (const row of sheet.rows) {
      if (row.n === 1) continue;
      const a = row.c[1];
      const date = a?.d ?? null;
      const rowStatus = [2, 3, 4].map((c) => squash(row.c[c]?.v ?? "") && `${squash(headerCells[c]?.v ?? "") || columnLetter(c)}: ${squash(row.c[c]!.v)}`).filter(Boolean).join(" · ");
      for (const cc of columns) {
        const nameCell = row.c[cc.col];
        const details = cc.details.map((c) => [c, row.c[c]] as const).filter((x): x is readonly [number, DesignCell] => !!x[1]);
        if (!nameCell && !details.length) continue;
        const designers = splitNames(nameCell?.v ?? "");
        designers.forEach((d) => allNames.add(d));
        const work = details.map(([, c]) => squash(c.v)).filter(Boolean).join(" · ");
        const embedded = [nameCell?.l, ...details.map(([, c]) => c.l)].filter((x): x is string => !!x);
        const typed = (work.match(URL_TEXT) ?? []).filter((u) => URL.canParse(u));
        const links = [...new Set([...embedded, ...typed])];
        const base = `${nameKey(sheet.name)}|${cc.key}|${date ?? `row:${nameKey(a?.v ?? "") || "blank"}`}`;
        const n = (used.get(base) ?? 0) + 1;
        used.set(base, n);

        const issues: Issue[] = [];
        const notes: string[] = [];
        const cells = [...(nameCell ? [cc.col] : []), ...details.map(([c]) => c)].map((c) => `${columnLetter(c)}${row.n}`).join(", ");
        if (!date) issues.push({ code: "no_date", text: `Column A holds ${a?.v ? `“${squash(a.v)}”` : "nothing"}, not a date.` });
        if (!designers.length) issues.push({ code: "no_designer", text: "Work is recorded but no designer is named." });
        if (!work && !links.length) issues.push({ code: "no_details", text: "Only a designer's name: no work details or link." });
        if (date && work) {
          const [, m, d] = date.split("-").map(Number) as [number, number, number];
          const stated = datesIn(work);
          const other = stated.filter((x) => x.day !== d || x.month !== m).map((x) => `${x.day} ${MONTHS[x.month - 1]![0]!.toUpperCase()}${MONTHS[x.month - 1]!.slice(1)}`);
          if (stated.length && other.length === stated.length) issues.push({ code: "date_mismatch", text: `The row's date is ${d} ${MONTHS[m - 1]![0]!.toUpperCase()}${MONTHS[m - 1]!.slice(1)} but the cell says ${[...new Set(other)].join(", ")}.` });
          else if (other.length) notes.push(`The cell also mentions ${[...new Set(other)].join(", ")}.`);
        }
        if (work && !links.length) notes.push("No link in the workbook for this work.");
        if (designers.length > 1 && embedded.length === 1) notes.push("Several designers but one link: a workbook cell keeps only one, so the others' links may be missing.");
        if (typed.some((u) => !embedded.includes(u)) && embedded.length) notes.push("The address typed in the cell differs from its embedded link; both are kept.");
        if (/\b(approved|final|completed?|done)\b/i.test(work)) notes.push("Wording like “approved” or “final” is kept as text only; it doesn't change the status.");
        if (!squash(headerCells[cc.details[0] ?? 0]?.v ?? "") && details.length) notes.push(`The work column has no heading; read as belonging to “${cc.heading}”.`);
        if (rowStatus) notes.push("The row's general status is kept as text only: it doesn't say which client it's about.");

        const core = { date, designers, work, links, rowStatus };
        out.push({ ref: n > 1 ? `${base}|${n}` : base, sheet: sheet.name, cell: cells, client: cc.heading, clientKey: cc.key, dateText: squash(a?.v ?? ""), ...core, contentHash: contentHash(core), notes, issues, workType: work ? workTypeOf(work, cc.heading) : null });
      }
    }
  }
  // Names of other designers written inside the work text, and folders linked from more than one entry.
  const byLink = new Map<string, SourceEntry[]>();
  for (const e of out) for (const l of e.links) byLink.set(l, [...(byLink.get(l) ?? []), e]);
  for (const e of out) {
    const own = new Set(e.designers.map(nameKey));
    const words = new Set(e.work.replace(URL_TEXT, " ").split(/[^\p{L}]+/u).map(nameKey));
    const named = [...allNames].filter((x) => !own.has(nameKey(x)) && words.has(nameKey(x)));
    if (named.length) e.notes.push(`The work text names ${named.join(", ")}, who isn't in the designer cell.`);
    const shared = new Set(e.links.flatMap((l) => byLink.get(l)!).filter((x) => x !== e).map((x) => `${x.sheet} ${x.cell}`));
    if (shared.size) e.notes.push(`Same link as ${[...shared].slice(0, 3).join("; ")}.`);
  }
  return out;
}

/* ------------------------------------------------------------ reference sheets */

export type ReferenceRow = { cell: string; heading: string; text: string; status: string; matches: string[] };

/** Reports, Article and TASK LIST: shown for reference with the client headings they seem to be about. Never imported. */
export function referenceRows(sheet: DesignSheet, entries: SourceEntry[]): ReferenceRow[] {
  const clients = new Map(entries.map((e) => [e.clientKey, e.client]));
  const about = (text: string) => {
    const k = nameKey(text);
    return [...clients].filter(([c]) => c.length >= 4 && k.length >= 3 && (k.includes(c) || c.includes(k))).map(([, name]) => name);
  };
  const isTaskList = nameKey(sheet.name) === nameKey("TASK LIST");
  const header = sheet.rows.find((r) => r.n === 1)?.c ?? {};
  const out: ReferenceRow[] = [];
  for (const row of sheet.rows) {
    if (isTaskList) {
      if (row.n === 1) continue;
      for (const [c, cell] of Object.entries(row.c)) out.push({ cell: `${columnLetter(Number(c))}${row.n}`, heading: squash(header[c]?.v ?? ""), text: squash(cell.v), status: "", matches: about(cell.v) });
    } else {
      const first = Object.keys(row.c).map(Number).sort((a, b) => a - b)[0]!;
      const rest = Object.entries(row.c).filter(([c]) => Number(c) !== first).map(([, c]) => squash(c.v));
      out.push({ cell: `${columnLetter(first)}${row.n}`, heading: "", text: squash(row.c[first]!.v), status: rest.join(" · "), matches: about(row.c[first]!.v) });
    }
  }
  return out;
}
