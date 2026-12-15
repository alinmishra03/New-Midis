import { createHash, timingSafeEqual } from "node:crypto";
import { runBirthdayWishes } from "@/crm/services/birthday-wishes";

/**
 * Daily birthday emails (see services/birthday-wishes.ts), called by Vercel
 * Cron (vercel.json) in the morning, Asia/Kolkata, with a later second run
 * that retries anything that failed. Same protection as the auto-checkout
 * cron: Vercel sends `Authorization: Bearer <CRON_SECRET>`; anything else is
 * refused, and so is every call while CRON_SECRET isn't configured.
 *
 * Safe to call any number of times: each employee gets at most one birthday
 * email a year. Responds 200 when nothing failed; 500 if any send failed (it
 * will be retried by the next run), so the failure shows in Vercel's logs.
 */
export const maxDuration = 60;

const digest = (s: string) => createHash("sha256").update(s).digest();

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 16) return false;
  const given = request.headers.get("authorization") ?? "";
  return timingSafeEqual(digest(given), digest(`Bearer ${secret}`));
}

/**
 * Preview deployments only (test database, mail redirected to the test
 * mailbox): `?at=<ISO instant>` runs the job as if it were that time.
 * Ignored everywhere else — Production always uses the real clock.
 */
function testClock(request: Request): Date | undefined {
  if (process.env.VERCEL_ENV !== "preview") return undefined;
  const at = new URL(request.url).searchParams.get("at");
  const d = at ? new Date(at) : null;
  return d && !Number.isNaN(d.getTime()) ? d : undefined;
}

export async function GET(request: Request) {
  if (!authorized(request)) return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  try {
    const r = await runBirthdayWishes(testClock(request));
    const ok = r.failed.length === 0;
    // Counts only: no names or addresses in the response or the logs.
    return Response.json(
      { ok, date: r.date, timeZone: r.timeZone, birthdays: r.birthdays, sent: r.sent, alreadySent: r.alreadySent, inProgress: r.inProgress, skipped: r.skipped.length, failed: r.failed.length },
      { status: ok ? 200 : 500, headers: { "Cache-Control": "no-store" } },
    );
  } catch (e) {
    console.error("[birthday wishes] run FAILED:", e instanceof Error ? e.name : "error");
    return Response.json({ ok: false, error: "Birthday wishes failed; nothing was reported as sent." }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
