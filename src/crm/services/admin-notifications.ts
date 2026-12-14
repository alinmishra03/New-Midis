import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/crm/db";
import { adminNotificationCategories, adminNotificationRecipients, adminNotificationSubscriptions, employees } from "@/crm/db/schema";
import { sendAfterResponse } from "@/crm/lib/after-response";
import { adminNotificationEmail, emailLinkBase, sendEmail, type Detail } from "@/crm/lib/email";
import { ADMIN_CATEGORIES, ADMIN_EVENTS, type AdminCategoryKey, type AdminEventKey } from "@/crm/lib/email-categories";
import { getCompany } from "./company";

/**
 * Admin notifications: an email to the addresses a Super Admin has configured
 * (Settings → Email management → Admin notifications) when one of the CRM
 * events in ADMIN_EVENTS happens.
 *
 * Separate from employee notifications
 * - The in-app notifications (services/notifications.ts) and the emails to the
 *   employee or approver concerned (services/workflow-emails.ts) are untouched:
 *   same triggers, same recipients, same templates.
 * - These are ADDITIONAL, go only to configured addresses, and send nothing
 *   until a Super Admin adds a recipient to a category.
 *
 * Duplicates and loops
 * - One email per (event, record, recipient): a stable Idempotency-Key, which
 *   the activity log also enforces (crm/lib/email.ts).
 * - A recipient subscribed to two categories of one event gets one email.
 * - `excludeEmails` drops anyone the CRM has already emailed about the same
 *   event (e.g. an approver who is also an admin recipient).
 * - Sending never raises another admin event: a failed admin notification is
 *   only logged, so there is no path from an email back to an email.
 */

export type AdminEventPayload = {
  /** The CRM record the event is about. */
  entityType: string;
  entityId: string;
  actorUserId: string | null;
  /** One line, e.g. "Asha Rao requested Casual Leave". */
  headline: string;
  details?: Detail[];
  /** CRM path for the button, e.g. /crm/leave?tab=approvals. The page requires sign-in. */
  path?: string | null;
  /** Distinguishes repeats of an event on the same record (e.g. a second edit). Omit for once-only events. */
  occurrence?: string | null;
  /** Addresses already emailed about this event; they are not emailed again. */
  excludeEmails?: (string | null | undefined)[];
};

/** Enabled categories of an event → the active recipients subscribed to them (first matching category wins). */
async function resolveRecipients(event: AdminEventKey): Promise<{ id: string; email: string; category: AdminCategoryKey }[]> {
  const categories = ADMIN_EVENTS[event].categories as readonly AdminCategoryKey[];
  const disabled = new Set(
    (await db.select({ key: adminNotificationCategories.key }).from(adminNotificationCategories).where(and(inArray(adminNotificationCategories.key, [...categories]), eq(adminNotificationCategories.enabled, false)))).map((r) => r.key),
  );
  const enabled = categories.filter((c) => !disabled.has(c));
  if (!enabled.length) return [];
  const rows = await db
    .select({ id: adminNotificationRecipients.id, email: adminNotificationRecipients.email, category: adminNotificationSubscriptions.category })
    .from(adminNotificationSubscriptions)
    .innerJoin(adminNotificationRecipients, eq(adminNotificationRecipients.id, adminNotificationSubscriptions.recipientId))
    .where(and(inArray(adminNotificationSubscriptions.category, [...enabled]), eq(adminNotificationRecipients.isActive, true)));
  const byRecipient = new Map<string, { id: string; email: string; category: AdminCategoryKey }>();
  for (const category of enabled) {
    for (const r of rows) if (r.category === category && !byRecipient.has(r.id)) byRecipient.set(r.id, { id: r.id, email: r.email, category });
  }
  return [...byRecipient.values()];
}

/** Sends the admin notification for an event now. Prefer notifyAdmins() from request code. */
export async function deliverAdminNotification(event: AdminEventKey, p: AdminEventPayload): Promise<{ sent: number; total: number }> {
  const excluded = new Set((p.excludeEmails ?? []).filter((e): e is string => !!e).map((e) => e.trim().toLowerCase()));
  const recipients = (await resolveRecipients(event)).filter((r) => !excluded.has(r.email));
  if (!recipients.length) return { sent: 0, total: 0 };
  const company = await getCompany();
  const base = emailLinkBase();
  const def = ADMIN_EVENTS[event];
  let sent = 0;
  for (const r of recipients) {
    const content = adminNotificationEmail({
      categoryLabel: ADMIN_CATEGORIES.find((c) => c.key === r.category)!.label,
      headline: p.headline,
      details: p.details ?? [],
      link: base && p.path ? `${base}${p.path}` : null,
      companyName: company.name,
    });
    const result = await sendEmail({
      to: r.email,
      ...content,
      idempotencyKey: `crm-admin-${event}-${p.entityId}${p.occurrence ? `-${p.occurrence}` : ""}-${r.id}`,
      log: { category: r.category, audience: "admin", module: def.module, action: event, entityType: p.entityType, entityId: p.entityId, actorUserId: p.actorUserId },
    });
    if (result.ok) sent++;
  }
  return { sent, total: recipients.length };
}

/**
 * Queues the admin notification for an event to go out after the response.
 * Call it only AFTER the CRM change has committed. Never throws.
 */
export function notifyAdmins(event: AdminEventKey, p: AdminEventPayload) {
  sendAfterResponse(`admin notification ${event}`, () => deliverAdminNotification(event, p));
}

/** "First Last" for a headline, or a neutral fallback. */
export async function employeeDisplayName(employeeId: string | null | undefined): Promise<string> {
  if (!employeeId) return "An employee";
  const e = await db.query.employees.findFirst({ where: eq(employees.id, employeeId), columns: { firstName: true, lastName: true } });
  return e ? `${e.firstName} ${e.lastName}`.trim() : "An employee";
}
