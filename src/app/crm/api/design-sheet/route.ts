import { NextResponse } from "next/server";
import { getViewer } from "@/crm/auth/dal";
import { uploadWorkbook } from "@/crm/integrations/design-sheet/service";
import { XLSX_MAX_BYTES } from "@/crm/integrations/design-sheet/xlsx";
import { AppError } from "@/crm/lib/actions";

/**
 * Super Admin only: uploads (or replaces) the designer workbook. A route
 * rather than a Server Action because workbooks can exceed the 1 MB Server
 * Action body limit. Nothing is imported here.
 */
const reply = (ok: boolean, message: string, status = 200) => NextResponse.json({ ok, message }, { status, headers: { "Cache-Control": "private, no-store" } });

export async function POST(request: Request) {
  // Same-origin only (defence in depth on top of the SameSite session cookie).
  const origin = request.headers.get("origin");
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!origin || !host || !URL.canParse(origin) || new URL(origin).host !== host) return reply(false, "Forbidden.", 403);

  const viewer = await getViewer();
  if (!viewer) return reply(false, "Your session has expired. Please sign in again.", 401);
  if (viewer.role.key !== "super_admin") return reply(false, "Not found.", 404);
  if (Number(request.headers.get("content-length") ?? 0) > XLSX_MAX_BYTES + 64 * 1024) return reply(false, `Workbooks can be at most ${XLSX_MAX_BYTES / 1024 / 1024} MB.`, 413);

  try {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File) || !file.name) return reply(false, "Choose the designer workbook (.xlsx).", 400);
    const r = await uploadWorkbook(viewer, { name: file.name, size: file.size, bytes: () => file.arrayBuffer() });
    return reply(true, `“${r.fileName}” ${r.replaced ? "replaced the earlier workbook" : "uploaded"}: ${r.sheets.length} sheets${r.absent.length ? ` (not found: ${r.absent.join(", ")})` : ""}. Nothing is imported until you preview and confirm.`);
  } catch (e) {
    if (e instanceof AppError) return reply(false, e.message, 400);
    console.error(`[design-import] upload failed: ${e instanceof Error ? e.name : "error"}`);
    return reply(false, "The workbook couldn't be uploaded. Nothing changed. Try again.", 500);
  }
}
