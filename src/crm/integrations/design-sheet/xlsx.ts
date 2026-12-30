import { inflateRawSync } from "node:zlib";
import type { DesignCell, DesignSheet } from "@/crm/db/schema";

/*
 * Reads an .xlsx workbook (a ZIP of XML files) into plain cells with their
 * embedded hyperlinks. Pure: no I/O, no formulas evaluated, nothing fetched.
 * Every size is capped before anything is unpacked.
 */

/** Below the ~4.5 MB request-body limit of Vercel Functions. */
export const XLSX_MAX_BYTES = 4 * 1024 * 1024;
const MAX_UNPACKED = 60 * 1024 * 1024;
const MAX_ENTRIES = 1000;
const MAX_ROWS = 5000;
const MAX_COLS = 300;
const MAX_CELL = 5000;
const MAX_CELLS = 60_000;

/** The file can't be used (message is safe to show). */
export class WorkbookError extends Error {}

/* ---------------------------------------------------------------- zip */

function unzip(bytes: Uint8Array) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 22 || b.readUInt32LE(0) !== 0x04034b50) throw new WorkbookError("This isn't an Excel workbook (.xlsx).");
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new WorkbookError("The workbook is incomplete or damaged.");
  const count = b.readUInt16LE(end + 10);
  if (count > MAX_ENTRIES) throw new WorkbookError("The workbook has too many parts to be read safely.");
  const files = new Map<string, { method: number; packed: number; at: number }>();
  let p = b.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new WorkbookError("The workbook is incomplete or damaged.");
    if (b.readUInt16LE(p + 8) & 1) throw new WorkbookError("The workbook is password-protected. Save a copy without a password.");
    const nameLength = b.readUInt16LE(p + 28);
    files.set(b.toString("utf8", p + 46, p + 46 + nameLength), { method: b.readUInt16LE(p + 10), packed: b.readUInt32LE(p + 20), at: b.readUInt32LE(p + 42) });
    p += 46 + nameLength + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
  }
  let budget = MAX_UNPACKED;
  return (name: string): string | null => {
    const f = files.get(name);
    if (!f) return null;
    const start = f.at + 30 + b.readUInt16LE(f.at + 26) + b.readUInt16LE(f.at + 28);
    const raw = b.subarray(start, start + f.packed);
    if (f.method !== 0 && f.method !== 8) throw new WorkbookError("The workbook uses an unsupported compression method.");
    if (budget <= 0) throw new WorkbookError("The workbook is too large once unpacked.");
    let out: Buffer;
    try {
      out = f.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: budget });
    } catch (e) {
      if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new WorkbookError("The workbook is too large once unpacked.");
      throw new WorkbookError("The workbook is incomplete or damaged.");
    }
    budget -= out.length;
    const text = out.toString("utf8");
    if (/<!DOCTYPE/i.test(text.slice(0, 2000))) throw new WorkbookError("The workbook contains unexpected content.");
    return text;
  };
}

/* ---------------------------------------------------------------- xml */

const NAMED: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const decode = (s: string) =>
  s.includes("&")
    ? s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
        if (name) return NAMED[name] ?? all;
        const n = hex ? parseInt(hex, 16) : Number(dec);
        return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
      })
    : s;

type Attrs = Record<string, string>;
const attrsOf = (s: string): Attrs => {
  const out: Attrs = {};
  // Prefixes are dropped (r:id → id) so files from any producer read the same.
  for (const m of s.matchAll(/([\w.-]+:)?([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) if (m[1] !== "xmlns:") out[m[2]!] = decode(m[3] ?? m[4] ?? "");
  return out;
};

/** A minimal streaming reader: calls back for each opening tag, closing tag and text run. */
function walk(xml: string, on: { open?: (name: string, attrs: () => Attrs) => void; close?: (name: string) => void; text?: (t: string) => void }) {
  const tag = /<(?:!--[\s\S]*?--|!\[CDATA\[([\s\S]*?)\]\]|\?[\s\S]*?\?|(\/?)(?:[\w.-]+:)?([\w.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*))>/g;
  let last = 0;
  for (let m = tag.exec(xml); m; m = tag.exec(xml)) {
    if (m.index > last) on.text?.(decode(xml.slice(last, m.index)));
    last = tag.lastIndex;
    if (m[1] !== undefined) on.text?.(m[1]);
    const name = m[3];
    if (!name) continue;
    if (m[2]) on.close?.(name);
    else {
      const rest = m[4] ?? "";
      on.open?.(name, () => attrsOf(rest));
      if (rest.endsWith("/")) on.close?.(name);
    }
  }
}

/* ---------------------------------------------------------------- cells */

export const columnNumber = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
export const columnLetter = (n: number): string => (n <= 0 ? "" : columnLetter(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)));

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function serialToIso(serial: number, date1904: boolean): string | null {
  const days = Math.floor(serial) + (date1904 ? 1462 : 0);
  if (days < 61 || days > 109_574) return null; // before March 1900 or after 2199: not a real work date
  return new Date(Date.UTC(1899, 11, 30) + days * 86_400_000).toISOString().slice(0, 10);
}

/** The date as the cell's own number format shows it. */
function showDate(isoDate: string, format: string) {
  const [y, m, d] = isoDate.split("-") as [string, string, string];
  const text = format
    .split(";")[0]!
    .replace(/\[[^\]]*\]|"([^"]*)"|\\(.)|[_*]./g, "$1$2")
    .replace(/yyyy|yy|mmmm|mmm|mm|m|dd|d/gi, (t) => {
      const k = t.toLowerCase();
      if (k === "yyyy") return y;
      if (k === "yy") return y.slice(2);
      if (k === "mmmm") return MONTHS[+m - 1]!;
      if (k === "mmm") return MONTHS[+m - 1]!.slice(0, 3);
      if (k === "mm") return m;
      if (k === "m") return String(+m);
      return k === "dd" ? d : String(+d);
    })
    .trim();
  return text;
}
const isDateFormat = (f: string) => /[dy]/i.test(f.replace(/\[[^\]]*\]|"[^"]*"|\\./g, "")) && !/[0#?hs]/i.test(f.replace(/\[[^\]]*\]|"[^"]*"|\\./g, ""));

/** Only web links are kept as links; anything else (javascript:, file:, mailto:) stays out. */
export function webLink(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? raw.trim().slice(0, 2048) : undefined;
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------------- workbook */

export function readWorkbook(bytes: Uint8Array): DesignSheet[] {
  let read: ReturnType<typeof unzip>;
  try {
    read = unzip(bytes);
  } catch (e) {
    if (e instanceof WorkbookError) throw e;
    throw new WorkbookError("The workbook is incomplete or damaged.");
  }
  const wb = read("xl/workbook.xml");
  const wbRels = read("xl/_rels/workbook.xml.rels");
  if (!wb || !wbRels) throw new WorkbookError("This isn't an Excel workbook (.xlsx).");

  const rels = (xml: string | null) => {
    const out = new Map<string, string>();
    if (xml) walk(xml, { open: (n, a) => n === "Relationship" && out.set(a().Id ?? "", a().Target ?? "") });
    return out;
  };
  const targets = rels(wbRels);
  const sheetRefs: { name: string; path: string }[] = [];
  let date1904 = false;
  walk(wb, {
    open: (n, a) => {
      if (n === "workbookPr") date1904 = /^(1|true)$/.test(a().date1904 ?? "");
      if (n !== "sheet") return;
      const t = targets.get(a().id ?? "") ?? "";
      sheetRefs.push({ name: a().name ?? "", path: t.startsWith("/") ? t.slice(1) : `xl/${t}` });
    },
  });
  if (!sheetRefs.length) throw new WorkbookError("The workbook has no sheets.");
  if (sheetRefs.length > 50) throw new WorkbookError("The workbook has more than 50 sheets.");

  const strings: string[] = [];
  let si = "";
  let inT = false;
  let phonetic = false;
  walk(read("xl/sharedStrings.xml") ?? "", {
    open: (n) => {
      if (n === "si") si = "";
      else if (n === "t") inT = true;
      else if (n === "rPh") phonetic = true;
    },
    close: (n) => {
      if (n === "si") strings.push(si);
      else if (n === "t") inT = false;
      else if (n === "rPh") phonetic = false;
    },
    text: (t) => {
      if (inT && !phonetic) si += t;
    },
  });

  const customFormats = new Map<number, string>();
  const styleFormat: string[] = [];
  let inXfs = false;
  walk(read("xl/styles.xml") ?? "", {
    open: (n, a) => {
      if (n === "numFmt") customFormats.set(Number(a().numFmtId), a().formatCode ?? "");
      else if (n === "cellXfs") inXfs = true;
      else if (n === "xf" && inXfs) {
        const f = Number(a().numFmtId ?? 0);
        styleFormat.push(customFormats.get(f) ?? (f >= 14 && f <= 17 ? ["dd/mm/yyyy", "d-mmm-yy", "d-mmm", "mmm-yy"][f - 14]! : f === 22 ? "dd/mm/yyyy" : ""));
      }
    },
    close: (n) => {
      if (n === "cellXfs") inXfs = false;
    },
  });

  let total = 0;
  return sheetRefs.map(({ name, path }) => {
    const xml = read(path);
    if (xml === null) throw new WorkbookError(`The “${name}” sheet couldn't be read.`);
    const linkTargets = rels(read(path.replace(/([^/]+)$/, "_rels/$1.rels")));
    const rows = new Map<number, Record<string, DesignCell>>();
    let cols = 0;
    const cellAt = (r: number, c: number) => {
      if (r > MAX_ROWS || c > MAX_COLS) throw new WorkbookError(`The “${name}” sheet has data beyond row ${MAX_ROWS} or column ${columnLetter(MAX_COLS)}.`);
      let row = rows.get(r);
      if (!row) rows.set(r, (row = {}));
      if (!row[c] && ++total > MAX_CELLS) throw new WorkbookError("The workbook has too many filled cells.");
      cols = Math.max(cols, c);
      return (row[c] ??= { v: "" });
    };

    let ref = "";
    let type = "";
    let style = 0;
    let value = "";
    let inline = "";
    let formula = "";
    let where = "";
    const links: { ref: string; url: string }[] = [];
    walk(xml, {
      open: (n, a) => {
        if (n === "c") {
          const x = a();
          [ref, type, style, value, inline, formula, where] = [x.r ?? "", x.t ?? "n", Number(x.s ?? 0), "", "", "", ""];
        } else if (n === "v" || n === "t" || n === "f") where = n;
        else if (n === "hyperlink") {
          const x = a();
          const target = x.id ? linkTargets.get(x.id) : undefined;
          const url = webLink(target && x.location ? `${target}#${x.location}` : target);
          if (x.ref && url) links.push({ ref: x.ref, url });
        }
      },
      close: (n) => {
        if (n === "v" || n === "t" || n === "f") where = "";
        if (n !== "c") return;
        const at = ref.match(/^([A-Z]{1,3})(\d{1,7})$/);
        if (!at) return;
        let text = type === "s" ? (strings[Number(value)] ?? "") : type === "inlineStr" ? inline : type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value;
        let date: string | null = null;
        if ((type === "n" || type === "") && value !== "") {
          const format = styleFormat[style] ?? "";
          if (format && isDateFormat(format)) date = serialToIso(Number(value), date1904);
          if (date) text = showDate(date, format);
        } else if (type === "d") date = /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
        const linkFormula = webLink(formula.match(/^\s*HYPERLINK\(\s*"([^"]+)"/i)?.[1]);
        text = text.replace(/\r\n?/g, "\n").slice(0, MAX_CELL);
        if (!text.trim() && !linkFormula) return;
        const cell = cellAt(Number(at[2]), columnNumber(at[1]!));
        cell.v = text;
        if (date) cell.d = date;
        if (linkFormula) cell.l = linkFormula;
      },
      text: (t) => {
        if (where === "v") value += t;
        else if (where === "t") inline += t;
        else if (where === "f") formula += t;
      },
    });
    for (const { ref: range, url } of links) {
      const m = range.match(/^([A-Z]{1,3})(\d{1,7})(?::([A-Z]{1,3})(\d{1,7}))?$/);
      if (!m) continue;
      const [c1, r1] = [columnNumber(m[1]!), Number(m[2])];
      const [c2, r2] = m[3] ? [columnNumber(m[3]), Number(m[4])] : [c1, r1];
      // A link spread over a range belongs to its filled cells (or its first cell if all are blank).
      if (r2 > MAX_ROWS || c2 > MAX_COLS) continue;
      let used = false;
      for (let r = r1; r <= r2; r++)
        for (let c = c1; c <= c2; c++) {
          const cell = rows.get(r)?.[c];
          if (cell) [cell.l, used] = [url, true];
        }
      if (!used) cellAt(r1, c1).l = url;
    }
    return { name: name.trim(), cols, rows: [...rows].sort((a, b) => a[0] - b[0]).map(([n, c]) => ({ n, c })) };
  });
}
