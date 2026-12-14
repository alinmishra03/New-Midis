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

export type CsvCell = string | number | null | undefined;

/**
 * Formats one CSV cell. Cells that a spreadsheet would treat as a formula
 * (=, +, -, @) are prefixed with an apostrophe to prevent CSV injection.
 */
function formatCsvCell(v: CsvCell): string {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatCsvRow(row: CsvCell[]): string {
  return row.map(formatCsvCell).join(",");
}

/**
 * Serialises rows to CSV. Cells that a spreadsheet would treat as a formula
 * (=, +, -, @) are prefixed with an apostrophe to prevent CSV injection.
 */
export function toCsv(rows: CsvCell[][]): string {
  return "\uFEFF" + rows.map(formatCsvRow).join("\r\n") + "\r\n";
}

function csvHeaders(filename: string) {
  return {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`,
    "Cache-Control": "private, no-store",
  };
}

export function csvResponse(filename: string, rows: CsvCell[][]) {
  return new Response(toCsv(rows), { headers: csvHeaders(filename) });
}

/**
 * Streams a large CSV response one batch at a time without buffering the
 * complete dataset in memory. Preserves BOM, CRLF line endings and cell escaping.
 */
export function csvStreamResponse(
  filename: string,
  header: CsvCell[],
  batches: () => AsyncIterable<CsvCell[][]>,
  onComplete?: (rowCount: number) => Promise<void> | void,
) {
  const encoder = new TextEncoder();
  let iter: AsyncIterator<CsvCell[][]> | null = null;
  let headerSent = false;
  let rowCount = 0;

  const headerChunk = "\uFEFF" + formatCsvRow(header) + "\r\n";

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!iter && !headerSent) iter = batches()[Symbol.asyncIterator]();
        while (iter) {
          const next = await iter.next();
          if (next.done) {
            iter = null;
            if (!headerSent) {
              headerSent = true;
              controller.enqueue(encoder.encode(headerChunk));
            }
            if (onComplete) await onComplete(rowCount);
            controller.close();
            return;
          }
          if (!next.value.length) continue;
          rowCount += next.value.length;
          const rowsChunk = next.value.map(formatCsvRow).join("\r\n") + "\r\n";
          if (!headerSent) {
            headerSent = true;
            controller.enqueue(encoder.encode(headerChunk + rowsChunk));
          } else {
            controller.enqueue(encoder.encode(rowsChunk));
          }
          return;
        }
        controller.close();
      } catch (err) {
        const failed = iter;
        iter = null;
        await failed?.return?.().catch(() => {});
        throw err;
      }
    },
    async cancel() {
      const cancelled = iter;
      iter = null;
      await cancelled?.return?.();
    },
  });

  return new Response(stream, { headers: csvHeaders(filename) });
}
