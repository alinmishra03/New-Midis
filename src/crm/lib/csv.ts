/** Minimal RFC 4180 CSV parse/serialise (quoted fields, embedded commas, quotes and newlines). */

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => v.trim() !== ""));
}

type Cell = string | number | null | undefined;

function csvCell(v: Cell) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** UTF-8 byte order mark, so Excel opens the file as UTF-8. */
const BOM = "﻿";

/**
 * Serialises rows to CSV. Cells that a spreadsheet would treat as a formula
 * (=, +, -, @) are prefixed with an apostrophe to prevent CSV injection.
 */
export function toCsv(rows: Cell[][]): string {
  return BOM + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function csvHeaders(filename: string) {
  return {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`,
    "Cache-Control": "private, no-store",
  };
}

export function csvResponse(filename: string, rows: Cell[][]) {
  return new Response(toCsv(rows), { headers: csvHeaders(filename) });
}

/**
 * Streams a CSV: the same bytes and headers as `csvResponse` for the same
 * rows, but encoded batch by batch as the client reads, so only one batch is
 * held in memory. The next batch is fetched only when the previous one has
 * been consumed, and the source is closed if the download is cancelled.
 *
 * The first batch is read before the response exists, so a failure there
 * rejects and the caller answers with an ordinary error. Once the download has
 * started the status can't change: a later failure aborts the connection, and
 * the browser reports a failed download rather than saving a short file.
 */
export async function csvStreamResponse(filename: string, header: Cell[], batches: AsyncIterable<Cell[][]>) {
  const encoder = new TextEncoder();
  const source = batches[Symbol.asyncIterator]();
  const line = (r: Cell[]) => r.map(csvCell).join(",") + "\r\n";
  const first = await source.next();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(BOM + line(header) + (first.done ? "" : first.value.map(line).join(""))));
      if (first.done) controller.close();
    },
    async pull(controller) {
      try {
        const next = await source.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value.map(line).join("")));
      } catch (e) {
        controller.error(e);
      }
    },
    async cancel() {
      await source.return?.(undefined);
    },
  });
  return new Response(stream, { headers: csvHeaders(filename) });
}
