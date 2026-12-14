import "server-only";
import { and, asc, desc, eq, gte, ilike, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/crm/db";
import { adminNotificationCategories, adminNotificationRecipients, adminNotificationSubscriptions, emailEvents, emailMessages, emailSyncState, users } from "@/crm/db/schema";
import { ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { AppError, ValidationError } from "@/crm/lib/actions";
import { audit } from "@/crm/lib/audit";
import { EMAIL_RE, RESERVED_RE } from "@/crm/lib/email";
import { ADMIN_CATEGORIES, isAdminCategory, isEmailCategory, isEmailStatus, type AdminCategoryKey } from "@/crm/lib/email-categories";
import { isIsoDate, isUuid } from "@/crm/lib/params";

/**
 * Settings → Email management: the email activity log and the admin
 * notification settings. SUPER ADMIN ONLY. Every function takes the viewer and
 * checks the role itself, so the pages, Server Actions and anything added
 * later are all protected at the data, whatever the navigation shows.
 */

export function isSuperAdmin(viewer: Viewer) {
  return viewer.role.key === "super_admin";
}

/**
 * True when a query failed because this database hasn't had the email
 * migrations applied: PostgreSQL "undefined table / column / object".
 * Anything else is a real error and must not be hidden.
 */
export function isEmailSchemaMissing(e: unknown): boolean {
  for (let c: unknown = e, i = 0; c && i < 5; c = (c as { cause?: unknown }).cause, i++) {
    const code = (c as { code?: unknown }).code;
    if (code === "42P01" || code === "42703" || code === "42704") return true;
  }
  return false;
}

function requireSuperAdmin(viewer: Viewer) {
  if (!isSuperAdmin(viewer)) throw new ForbiddenError();
}

/* ------------------------------------------------------------- activity */

export type EmailFilters = { q?: string; category?: string; status?: string; from?: string; to?: string };
export const EMAIL_PAGE_SIZE = 25;
const MAX_PAGE = 2000;

/** Only well-formed filter values reach the query; anything else is ignored. */
function dateConds(f: EmailFilters): SQL[] {
  const conds: SQL[] = [];
  if (isIsoDate(f.from)) conds.push(gte(emailMessages.createdAt, new Date(`${f.from}T00:00:00Z`)));
  if (isIsoDate(f.to)) conds.push(lte(emailMessages.createdAt, new Date(`${f.to}T23:59:59.999Z`)));
  return conds;
}

// Open and click evidence: a verified webhook event, or Resend's own latest event for the email.
const OPENED = sql`(${emailMessages.firstOpenedAt} is not null or ${emailMessages.lastEvent} in ('opened', 'clicked'))`;
const CLICKED = sql`(${emailMessages.firstClickedAt} is not null or ${emailMessages.lastEvent} = 'clicked')`;

export async function listEmails(viewer: Viewer, f: EmailFilters & { page: number }) {
  requireSuperAdmin(viewer);
  const conds = dateConds(f);
  if (f.q) {
    const like = `%${f.q.slice(0, 100).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    conds.push(or(ilike(emailMessages.recipient, like), ilike(emailMessages.intendedRecipient, like), ilike(emailMessages.subject, like), ilike(emailMessages.sender, like), eq(emailMessages.providerMessageId, f.q.slice(0, 100).trim()))!);
  }
  if (isEmailCategory(f.category)) conds.push(eq(emailMessages.category, f.category));
  if (isEmailStatus(f.status)) conds.push(eq(emailMessages.status, f.status));
  const where = conds.length ? and(...conds) : undefined;
  const page = Math.min(MAX_PAGE, Math.max(1, Math.floor(f.page) || 1));
  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: emailMessages.id,
        providerMessageId: emailMessages.providerMessageId,
        category: emailMessages.category,
        audience: emailMessages.audience,
        module: emailMessages.module,
        action: emailMessages.action,
        recipient: emailMessages.recipient,
        intendedRecipient: emailMessages.intendedRecipient,
        subject: emailMessages.subject,
        status: emailMessages.status,
        errorMessage: emailMessages.errorMessage,
        sender: emailMessages.sender,
        lastEvent: emailMessages.lastEvent,
        lastEventAt: emailMessages.lastEventAt,
        opened: sql<boolean>`${OPENED}`,
        clicked: sql<boolean>`${CLICKED}`,
        openCount: emailMessages.openCount,
        clickCount: emailMessages.clickCount,
        createdAt: emailMessages.createdAt,
        updatedAt: emailMessages.updatedAt,
      })
      .from(emailMessages)
      .where(where)
      .orderBy(desc(emailMessages.createdAt), desc(emailMessages.id))
      .limit(EMAIL_PAGE_SIZE)
      .offset((page - 1) * EMAIL_PAGE_SIZE),
    db.select({ n: sql<number>`count(*)::int` }).from(emailMessages).where(where),
  ]);
  return { rows, total: total?.n ?? 0, page, pageSize: EMAIL_PAGE_SIZE };
}

/**
 * Counts for the dashboard, over the chosen date range (all time if none).
 * Everything is counted from the recorded rows on each request; there are no
 * cached totals, and each email is counted once under its current status.
 *
 * - accepted: Resend took the message (API acceptance, not delivery).
 * - delivered / delayed / bounced / complained: the email's CURRENT status,
 *   so a bounced or complained email is never also counted as delivered.
 * - opened / clicked: emails with at least one open / click.
 * - deliveryRate = delivered ÷ accepted; failureRate = (failed + suppressed +
 *   bounced) ÷ all emails.
 *
 * Delivery facts only exist once Resend has reported them: a verified webhook
 * event or a successful synchronisation. Until then `tracking` is false and
 * the page shows "Not tracked" rather than zero. Opens and clicks need
 * tracking switched on in Resend, so they have their own flags.
 */
export async function emailStats(viewer: Viewer, f: EmailFilters) {
  requireSuperAdmin(viewer);
  const conds = dateConds(f);
  const st = (...keys: string[]) =>
    sql<number>`count(*) filter (where ${emailMessages.status}::text in (${sql.join(
      keys.map((k) => sql`${k}`),
      sql`, `,
    )}))::int`;
  const [[c], [hook], [evidence], [sync]] = await Promise.all([
    db
      .select({
        total: sql<number>`count(*)::int`,
        accepted: sql<number>`count(${emailMessages.acceptedAt})::int`,
        delivered: st("delivered"),
        pending: st("pending", "scheduled", "accepted"),
        delayed: st("delivery_delayed"),
        failed: st("failed", "suppressed", "canceled"),
        sendFailed: st("failed", "suppressed"),
        bounced: st("bounced"),
        complained: st("complained"),
        opened: sql<number>`count(*) filter (where ${OPENED})::int`,
        clicked: sql<number>`count(*) filter (where ${CLICKED})::int`,
        external: sql<number>`count(*) filter (where ${emailMessages.audience} = 'external')::int`,
      })
      .from(emailMessages)
      .where(conds.length ? and(...conds) : undefined),
    db.select({ n: sql<number>`count(*)::int` }).from(emailEvents).where(eq(emailEvents.source, "resend_webhook")),
    // Over the whole log, not the date range: "has Resend ever reported an open / a click?"
    db.select({ opens: sql<number>`count(*) filter (where ${OPENED})::int`, clicks: sql<number>`count(*) filter (where ${CLICKED})::int` }).from(emailMessages),
    db.select({ at: emailSyncState.lastSuccessAt }).from(emailSyncState).where(eq(emailSyncState.id, "resend")),
  ]);
  const s = c!;
  const webhookActive = (hook?.n ?? 0) > 0;
  const tracking = webhookActive || !!sync?.at;
  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);
  return {
    ...s,
    webhookActive,
    tracking,
    opensTracked: (evidence?.opens ?? 0) > 0,
    clicksTracked: (evidence?.clicks ?? 0) > 0,
    /** Null (shown as "Not tracked"), never zero, when Resend hasn't reported delivery yet or nothing was accepted. */
    deliveryRate: tracking ? pct(s.delivered, s.accepted) : null,
    /** Without delivery reports it can only count sends that failed at the API. */
    failureRate: pct(s.sendFailed + (tracking ? s.bounced : 0), s.total),
  };
}

export async function getEmail(viewer: Viewer, id: string) {
  requireSuperAdmin(viewer);
  if (!isUuid(id)) return null;
  const [row] = await db
    .select({ email: emailMessages, actorEmail: users.email })
    .from(emailMessages)
    .leftJoin(users, eq(users.id, emailMessages.actorUserId))
    .where(eq(emailMessages.id, id));
  if (!row) return null;
  const events = await db
    .select({ id: emailEvents.id, type: emailEvents.type, source: emailEvents.source, occurredAt: emailEvents.occurredAt, detail: emailEvents.detail })
    .from(emailEvents)
    .where(eq(emailEvents.emailId, id))
    .orderBy(asc(emailEvents.occurredAt), asc(emailEvents.id))
    .limit(200);
  return { ...row.email, actorEmail: row.actorEmail, events };
}

/* ------------------------------------------------- admin notification settings */

export const MAX_ADMIN_RECIPIENTS = 50;

/** Trimmed, lower-cased and validated; reserved/test domains are refused because they are never mailed. */
export function normaliseRecipientEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw new ValidationError({ email: ["Enter a valid email address."] });
  if (RESERVED_RE.test(email)) throw new ValidationError({ email: ["That's a reserved test address; the CRM never sends email to it."] });
  return email;
}

function cleanCategories(input: string[]): AdminCategoryKey[] {
  const keys = [...new Set(input)];
  if (!keys.every(isAdminCategory)) throw new ValidationError({ categories: ["Unknown notification category."] });
  return keys as AdminCategoryKey[];
}

/** For the audit log, which other roles can be allowed to read: enough to recognise the address, not the address. */
const mask = (email: string) => {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}•••@${domain}`;
};

export async function getNotificationSettings(viewer: Viewer) {
  requireSuperAdmin(viewer);
  const [settings, recipients, subs] = await Promise.all([
    db.select().from(adminNotificationCategories),
    db.select().from(adminNotificationRecipients).orderBy(asc(adminNotificationRecipients.email)),
    db.select().from(adminNotificationSubscriptions),
  ]);
  const people = recipients.map((r) => ({ id: r.id, email: r.email, name: r.name, isActive: r.isActive, categories: subs.filter((s) => s.recipientId === r.id && isAdminCategory(s.category)).map((s) => s.category as AdminCategoryKey) }));
  const categories = ADMIN_CATEGORIES.map((c) => {
    const enabled = settings.find((s) => s.key === c.key)?.enabled ?? true;
    const subscribed = people.filter((p) => p.categories.includes(c.key));
    const active = subscribed.filter((p) => p.isActive);
    return { ...c, enabled, recipients: subscribed.map((p) => ({ id: p.id, email: p.email, isActive: p.isActive })), sending: enabled && active.length > 0 };
  });
  return { categories, recipients: people };
}

/** What the audit log keeps of a recipient: a masked address, never the address itself. */
const recipientState = (email: string, name: string | null, isActive: boolean, categories: string[]) => ({ address: mask(email), label: name, active: isActive, categories: [...categories].sort() });

export async function addRecipient(viewer: Viewer, input: { email: string; name: string | null; categories: string[] }) {
  requireSuperAdmin(viewer);
  const email = normaliseRecipientEmail(input.email);
  const categories = cleanCategories(input.categories);
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(adminNotificationRecipients);
  if (n >= MAX_ADMIN_RECIPIENTS) throw new AppError(`You can have at most ${MAX_ADMIN_RECIPIENTS} notification addresses. Remove one first.`);
  await db.transaction(async (tx) => {
    const [row] = await tx.insert(adminNotificationRecipients).values({ email, name: input.name, createdById: viewer.userId }).onConflictDoNothing().returning({ id: adminNotificationRecipients.id });
    if (!row) throw new ValidationError({ email: ["That address is already in the list. Edit it instead."] });
    if (categories.length) await tx.insert(adminNotificationSubscriptions).values(categories.map((category) => ({ recipientId: row.id, category })));
    await audit({ actorUserId: viewer.userId, action: "email.recipient_add", entityType: "email_settings", entityId: row.id, summary: `Added admin notification address ${mask(email)}`, metadata: { before: null, after: recipientState(email, input.name, true, categories) } }, tx);
  });
}

/** Changes an address's label, active state, categories and, when `email` is given, the address itself. */
export async function updateRecipient(viewer: Viewer, id: string, input: { email?: string | null; name: string | null; isActive: boolean; categories: string[] }) {
  requireSuperAdmin(viewer);
  const categories = cleanCategories(input.categories);
  const email = input.email ? normaliseRecipientEmail(input.email) : null;
  await db.transaction(async (tx) => {
    const [old] = await tx.select().from(adminNotificationRecipients).where(eq(adminNotificationRecipients.id, id));
    if (!old) throw new AppError("That address is no longer in the list.");
    const oldCategories = (await tx.select({ category: adminNotificationSubscriptions.category }).from(adminNotificationSubscriptions).where(eq(adminNotificationSubscriptions.recipientId, id))).map((r) => r.category);
    const next = email ?? old.email;
    if (next !== old.email) {
      // Addresses are stored lower-cased, so this is a case-insensitive check.
      const [taken] = await tx.select({ id: adminNotificationRecipients.id }).from(adminNotificationRecipients).where(eq(adminNotificationRecipients.email, next));
      if (taken) throw new ValidationError({ email: ["That address is already in the list."] });
    }
    await tx.update(adminNotificationRecipients).set({ email: next, name: input.name, isActive: input.isActive }).where(eq(adminNotificationRecipients.id, id));
    await tx.delete(adminNotificationSubscriptions).where(eq(adminNotificationSubscriptions.recipientId, id));
    if (categories.length) await tx.insert(adminNotificationSubscriptions).values(categories.map((category) => ({ recipientId: id, category })));
    const changedAddress = next !== old.email;
    await audit(
      {
        actorUserId: viewer.userId,
        action: "email.recipient_update",
        entityType: "email_settings",
        entityId: id,
        summary: `Updated admin notification address ${mask(next)}${changedAddress ? ` (was ${mask(old.email)})` : ""} (${input.isActive ? "active" : "paused"}, ${categories.length} categor${categories.length === 1 ? "y" : "ies"})`,
        metadata: { before: recipientState(old.email, old.name, old.isActive, oldCategories), after: recipientState(next, input.name, input.isActive, categories), addressChanged: changedAddress },
      },
      tx,
    );
  });
}

export async function removeRecipient(viewer: Viewer, id: string) {
  requireSuperAdmin(viewer);
  await db.transaction(async (tx) => {
    const oldCategories = (await tx.select({ category: adminNotificationSubscriptions.category }).from(adminNotificationSubscriptions).where(eq(adminNotificationSubscriptions.recipientId, id))).map((r) => r.category);
    const [row] = await tx.delete(adminNotificationRecipients).where(eq(adminNotificationRecipients.id, id)).returning();
    if (!row) throw new AppError("That address is no longer in the list.");
    await audit({ actorUserId: viewer.userId, action: "email.recipient_remove", entityType: "email_settings", entityId: id, summary: `Removed admin notification address ${mask(row.email)}`, metadata: { before: recipientState(row.email, row.name, row.isActive, oldCategories), after: null } }, tx);
  });
}

export async function setCategoryEnabled(viewer: Viewer, key: string, enabled: boolean) {
  requireSuperAdmin(viewer);
  if (!isAdminCategory(key)) throw new AppError("Unknown notification category.");
  await db.transaction(async (tx) => {
    const [old] = await tx.select({ enabled: adminNotificationCategories.enabled }).from(adminNotificationCategories).where(eq(adminNotificationCategories.key, key));
    await tx
      .insert(adminNotificationCategories)
      .values({ key, enabled, updatedById: viewer.userId })
      .onConflictDoUpdate({ target: adminNotificationCategories.key, set: { enabled, updatedById: viewer.userId, updatedAt: new Date() } });
    await audit({ actorUserId: viewer.userId, action: enabled ? "email.category_enable" : "email.category_disable", entityType: "email_settings", entityId: key, summary: `${enabled ? "Enabled" : "Disabled"} admin notifications for “${ADMIN_CATEGORIES.find((c) => c.key === key)!.label}”`, metadata: { before: { enabled: old?.enabled ?? true }, after: { enabled } } }, tx);
  });
}
