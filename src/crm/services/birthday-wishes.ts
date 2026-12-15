import "server-only";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { emailMessages, employeeBirthdayGreetings, employees } from "@/crm/db/schema";
import { birthdayEmail, sendEmail } from "@/crm/lib/email";
import { nextAnniversary, zonedDate } from "@/crm/lib/time";
import { getCompany } from "./company";
import { CURRENT_STATUSES } from "./birthdays";

/**
 * The automated birthday email, run by Vercel Cron (/api/cron/birthday-wishes).
 * It does not depend on anyone opening the portal.
 *
 * At most one birthday email per employee per year:
 * 1. employee_birthday_greetings has a unique (employee, year) row.
 * 2. A run must CLAIM the row (pending/failed → sending) in one UPDATE before
 *    calling Resend. Concurrent or overlapping runs can't both win the claim.
 * 3. The Resend Idempotency-Key is birthday-wish:<employee id>:<year>. If an
 *    earlier attempt reached Resend but the reply was lost (timeout, crash),
 *    a retry with the same key gets the original email back instead of a
 *    second one, and sendEmail() also answers repeats from the activity log
 *    once Resend's id is recorded.
 * 4. The row is marked sent only after Resend has accepted the message. A
 *    rejection or outage leaves it "failed" for the next run to retry.
 *
 * The email goes only to the employee's own official address (outside
 * Production, sendEmail() redirects it to the test mailbox). It is recorded in
 * the email activity log (category "birthday") like every other CRM email, and
 * Resend's webhook events update that record.
 *
 * Only on the birthday itself (company timezone); a run on a later day never
 * sends a late wish. Only current staff (probation/active/notice); exited
 * employees are never emailed.
 */

/** A claim older than this is treated as abandoned (the run died) and may be taken over. */
const STALE_CLAIM_MINUTES = 10;
/** After this many failed attempts the row is left alone (visible in the activity log). */
export const MAX_ATTEMPTS = 5;
/** sendEmail() outcomes that will not get better by retrying. */
const PERMANENT = new Set(["invalid_recipient", "suppressed"]);

export const birthdayIdempotencyKey = (employeeId: string, year: number) => `birthday-wish:${employeeId}:${year}`;

export type BirthdayRunResult = {
  date: string;
  timeZone: string;
  birthdays: number;
  sent: number;
  alreadySent: number;
  inProgress: number;
  skipped: { employeeId: string; reason: string }[];
  failed: { employeeId: string; reason: string }[];
};

export async function runBirthdayWishes(now = new Date()): Promise<BirthdayRunResult> {
  const company = await getCompany();
  const timeZone = company.timezone;
  const today = zonedDate(now, timeZone);
  const year = Number(today.slice(0, 4));
  const result: BirthdayRunResult = { date: today, timeZone, birthdays: 0, sent: 0, alreadySent: 0, inProgress: 0, skipped: [], failed: [] };

  const people = await db
    .select({ id: employees.id, firstName: employees.firstName, officialEmail: employees.officialEmail, dateOfBirth: employees.dateOfBirth })
    .from(employees)
    .where(and(isNotNull(employees.dateOfBirth), inArray(employees.employmentStatus, [...CURRENT_STATUSES])));
  const due = people.filter((p) => nextAnniversary(p.dateOfBirth!, today).date === today);
  result.birthdays = due.length;

  for (const p of due) {
    try {
      const outcome = await wishOne(p, year, today, now);
      if (outcome.kind === "sent") result.sent++;
      else if (outcome.kind === "already") result.alreadySent++;
      else if (outcome.kind === "in_progress") result.inProgress++;
      else if (outcome.kind === "skipped") result.skipped.push({ employeeId: p.id, reason: outcome.reason });
      else result.failed.push({ employeeId: p.id, reason: outcome.reason });
    } catch (e) {
      // Error type only: database errors can carry addresses in their parameters.
      console.error(`[birthday wishes] employee ${p.id} failed: ${e instanceof Error ? e.name : "error"}`);
      result.failed.push({ employeeId: p.id, reason: "unexpected_error" });
    }
  }
  return result;
}

type Outcome = { kind: "sent" } | { kind: "already" } | { kind: "in_progress" } | { kind: "skipped"; reason: string } | { kind: "failed"; reason: string };

async function wishOne(p: { id: string; firstName: string; officialEmail: string }, year: number, today: string, now: Date): Promise<Outcome> {
  const g = employeeBirthdayGreetings;
  await db.insert(g).values({ employeeId: p.id, birthdayYear: year, celebratedOn: today }).onConflictDoNothing({ target: [g.employeeId, g.birthdayYear] });

  const staleBefore = new Date(now.getTime() - STALE_CLAIM_MINUTES * 60_000);
  const [claimed] = await db
    .update(g)
    .set({ emailStatus: "sending", emailClaimedAt: now, emailAttempts: sql`${g.emailAttempts} + 1` })
    .where(
      and(
        eq(g.employeeId, p.id),
        eq(g.birthdayYear, year),
        sql`${g.emailAttempts} < ${MAX_ATTEMPTS}`,
        or(inArray(g.emailStatus, ["pending", "failed"]), and(eq(g.emailStatus, "sending"), sql`${g.emailClaimedAt} < ${staleBefore.toISOString()}::timestamptz`)),
      ),
    )
    .returning({ id: g.id });
  if (!claimed) {
    const row = await db.query.employeeBirthdayGreetings.findFirst({ where: and(eq(g.employeeId, p.id), eq(g.birthdayYear, year)), columns: { emailStatus: true, emailLastError: true, emailAttempts: true } });
    if (row?.emailStatus === "sent") return { kind: "already" };
    if (row?.emailStatus === "sending") return { kind: "in_progress" };
    if (row?.emailStatus === "skipped") return { kind: "skipped", reason: row.emailLastError ?? "skipped" };
    return { kind: "failed", reason: `gave up after ${row?.emailAttempts ?? MAX_ATTEMPTS} attempts` };
  }

  const key = birthdayIdempotencyKey(p.id, year);
  const email = (p.officialEmail ?? "").trim();
  const message = birthdayEmail({ firstName: p.firstName });
  const sent = await sendEmail({
    to: email,
    ...message,
    idempotencyKey: key,
    log: { category: "birthday", audience: "workflow", module: "Birthdays", action: "birthday.wish", entityType: "employee", entityId: p.id, actorUserId: null },
  });
  const logged = await db.query.emailMessages.findFirst({ where: eq(emailMessages.idempotencyKey, key), columns: { id: true } });

  if (sent.ok) {
    await db.update(g).set({ emailStatus: "sent", emailSentAt: now, emailLastError: null, emailMessageId: logged?.id ?? null }).where(eq(g.id, claimed.id));
    return sent.deduplicated ? { kind: "already" } : { kind: "sent" };
  }
  const permanent = PERMANENT.has(sent.reason);
  await db
    .update(g)
    .set({ emailStatus: permanent ? "skipped" : "failed", emailLastError: `${sent.reason}: ${sent.message}`.slice(0, 300), emailMessageId: logged?.id ?? null })
    .where(eq(g.id, claimed.id));
  return permanent ? { kind: "skipped", reason: sent.reason } : { kind: "failed", reason: sent.reason };
}
