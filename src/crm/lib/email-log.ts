import "server-only";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { emailEvents, emailMessages } from "@/crm/db/schema";
import { isEmailStatus, statusAdvances, type EmailCategoryKey } from "./email-categories";

/**
 * The email activity log behind Settings → Email management.
 *
 * sendEmail() (crm/lib/email.ts) is the only caller: it opens a row before it
 * talks to Resend and closes it with the outcome, so every CRM email is
 * recorded exactly once however it ends.
 *
 * Rules
 * - Logging can never change what is sent. Every function here catches its own
 *   errors and reports them on the server console; a log failure never throws
 *   into sendEmail(), never triggers a retry and never causes a second send.
 * - One row per Idempotency-Key. A repeat of an event whose email Resend
 *   already accepted is answered from the log (no second API call, no second
 *   row). A repeat after a failure reuses the row and counts the attempt.
 * - Only metadata is stored: who, what, why, outcome. Never the body, links,
 *   tokens, headers or the API key.
 */

export type EmailLogMeta = {
  category: EmailCategoryKey;
  audience: "workflow" | "admin" | "test";
  /** The CRM module and action that triggered the email. */
  module: string;
  action: string;
  /** The originating CRM record. */
  entityType?: string | null;
  entityId?: string | null;
  actorUserId?: string | null;
};

export type EmailLogEntry = {
  meta: EmailLogMeta;
  recipient: string;
  intendedRecipient: string | null;
  subject: string;
  idempotencyKey: string | null;
  environment: string;
};

export type EmailOutcome =
  | { ok: true; providerMessageId: string; httpStatus: number }
  | { ok: false; status: "failed" | "suppressed"; reason: string; message: string; httpStatus?: number | null; providerError?: string | null };

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

function logProblem(step: string, e: unknown) {
  // Type and message only: Drizzle errors can carry query parameters (addresses, subjects).
  const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
  console.error(`[crm email log] ${step} failed; the email itself is unaffected: ${cause instanceof Error ? clip(`${cause.name}: ${cause.message}`, 200) : "error"}`);
}

async function addEvent(emailId: string, type: string, detail?: Record<string, unknown>) {
  await db.insert(emailEvents).values({ emailId, type, source: "crm", detail: detail ?? null });
}

function rowValues(e: EmailLogEntry) {
  return {
    category: e.meta.category,
    audience: e.meta.audience,
    module: clip(e.meta.module, 60),
    action: clip(e.meta.action, 80),
    entityType: e.meta.entityType ?? null,
    entityId: e.meta.entityId ?? null,
    actorUserId: e.meta.actorUserId ?? null,
    recipient: clip(e.recipient, 320),
    intendedRecipient: e.intendedRecipient ? clip(e.intendedRecipient, 320) : null,
    subject: clip(e.subject, 300),
    idempotencyKey: e.idempotencyKey,
    environment: e.environment,
  };
}

function outcomeValues(o: EmailOutcome, now: Date) {
  return o.ok
    ? { status: "accepted" as const, providerMessageId: o.providerMessageId, httpStatus: o.httpStatus, acceptedAt: now, errorReason: null, errorMessage: null, lastEventAt: now }
    : { status: o.status, httpStatus: o.httpStatus ?? null, errorReason: clip(o.reason, 60), errorMessage: clip(o.message, 300), lastEventAt: now };
}

const outcomeEvent = (o: EmailOutcome) =>
  o.ok
    ? { type: "crm.accepted", detail: { httpStatus: o.httpStatus } }
    : { type: o.status === "suppressed" ? "crm.suppressed" : "crm.failed", detail: { reason: o.reason, ...(o.httpStatus ? { httpStatus: o.httpStatus } : {}), ...(o.providerError ? { providerError: clip(o.providerError, 60) } : {}) } };

/**
 * Records that an email is about to be sent. Returns the row id (null if the
 * log is unavailable) and, when this exact message was already accepted by
 * Resend, that message's id so the caller can skip the duplicate send.
 */
export async function openEmailLog(entry: EmailLogEntry): Promise<{ id: string | null; alreadyAccepted: string | null }> {
  try {
    const [created] = await db
      .insert(emailMessages)
      .values({ ...rowValues(entry), status: "pending" })
      .onConflictDoNothing({ target: emailMessages.idempotencyKey })
      .returning({ id: emailMessages.id });
    if (created) {
      await addEvent(created.id, "crm.queued");
      return { id: created.id, alreadyAccepted: null };
    }
    if (!entry.idempotencyKey) return { id: null, alreadyAccepted: null };
    const existing = await db.query.emailMessages.findFirst({ where: eq(emailMessages.idempotencyKey, entry.idempotencyKey), columns: { id: true, providerMessageId: true } });
    if (!existing) return { id: null, alreadyAccepted: null };
    if (existing.providerMessageId) {
      await addEvent(existing.id, "crm.duplicate_suppressed").catch((e) => logProblem("recording a suppressed duplicate", e));
      return { id: existing.id, alreadyAccepted: existing.providerMessageId };
    }
    // An earlier attempt failed or never finished: same row, next attempt.
    await db
      .update(emailMessages)
      .set({ status: "pending", attempts: sql`${emailMessages.attempts} + 1`, recipient: clip(entry.recipient, 320), subject: clip(entry.subject, 300) })
      .where(eq(emailMessages.id, existing.id));
    await addEvent(existing.id, "crm.retry");
    return { id: existing.id, alreadyAccepted: null };
  } catch (e) {
    logProblem("opening the activity record", e);
    return { id: null, alreadyAccepted: null };
  }
}

/**
 * Resend can report an email (webhook or sync) a moment before the CRM has
 * recorded the id it was given, which leaves an "External / Resend" record
 * holding that id. It is the same email: its history and delivery facts move
 * to the CRM's record and the placeholder goes, so the email is listed once.
 */
async function adoptExternal(rowId: string | null, providerMessageId: string) {
  const m = emailMessages;
  const [ext] = await db
    .select()
    .from(m)
    .where(and(eq(m.providerMessageId, providerMessageId), eq(m.audience, "external"), ...(rowId ? [ne(m.id, rowId)] : [])));
  if (!ext) return null;
  const carried = { deliveredAt: ext.deliveredAt, bouncedAt: ext.bouncedAt, complainedAt: ext.complainedAt, firstOpenedAt: ext.firstOpenedAt, firstClickedAt: ext.firstClickedAt, openCount: ext.openCount, clickCount: ext.clickCount, sender: ext.sender, lastEvent: ext.lastEvent, syncedAt: ext.syncedAt, status: ext.status };
  await db.transaction(async (tx) => {
    if (rowId) await tx.update(emailEvents).set({ emailId: rowId }).where(eq(emailEvents.emailId, ext.id));
    await tx.delete(m).where(eq(m.id, ext.id));
  });
  return carried;
}

/** Records how the send ended. `id` is what openEmailLog() returned; without one the whole row is written now. */
export async function closeEmailLog(id: string | null, entry: EmailLogEntry, outcome: EmailOutcome): Promise<string | null> {
  try {
    const now = new Date();
    const values = outcomeValues(outcome, now);
    let rowId = id;
    const carried = outcome.ok ? await adoptExternal(id, outcome.providerMessageId) : null;
    if (rowId) {
      await db.update(emailMessages).set(values).where(eq(emailMessages.id, rowId));
    } else {
      const [row] = await db
        .insert(emailMessages)
        .values({ ...rowValues(entry), ...values })
        .onConflictDoUpdate({ target: emailMessages.idempotencyKey, set: { ...values, attempts: sql`${emailMessages.attempts} + 1` } })
        .returning({ id: emailMessages.id });
      rowId = row?.id ?? null;
    }
    if (rowId && carried) {
      const { status, ...facts } = carried;
      await db
        .update(emailMessages)
        .set({ ...facts, ...(isEmailStatus(status) && statusAdvances("accepted", status) ? { status } : {}) })
        .where(eq(emailMessages.id, rowId));
    }
    if (rowId) {
      const ev = outcomeEvent(outcome);
      await addEvent(rowId, ev.type, ev.detail);
    }
    return rowId;
  } catch (e) {
    logProblem(`recording the ${outcome.ok ? "accepted" : "failed"} send`, e);
    return id;
  }
}
