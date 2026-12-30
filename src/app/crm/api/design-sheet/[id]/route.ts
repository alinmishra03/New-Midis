import { eq } from "drizzle-orm";
import { getViewer } from "@/crm/auth/dal";
import { db } from "@/crm/db";
import { designSheetUploads } from "@/crm/db/schema";
import { readStored } from "@/crm/lib/storage";

/** Super Admin only: an uploaded designer workbook, byte for byte as uploaded. */
export async function GET(_request: Request, ctx: RouteContext<"/crm/api/design-sheet/[id]">) {
  const viewer = await getViewer();
  if (!viewer) return new Response("Sign in required.", { status: 401 });
  // 404 rather than 403: don't confirm to anyone else that a workbook exists.
  const { id } = await ctx.params;
  if (viewer.role.key !== "super_admin" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return new Response("Not found.", { status: 404 });
  const upload = await db.query.designSheetUploads.findFirst({ where: eq(designSheetUploads.id, id), columns: { fileName: true, sizeBytes: true, blobKey: true } });
  const stream = upload && (await readStored(upload.blobKey));
  if (!stream) return new Response("Not found.", { status: 404 });
  const ascii = upload.fileName.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\]/g, "_");
  return new Response(stream, {
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Length": String(upload.sizeBytes),
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(upload.fileName)}`,
    },
  });
}
