import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { emailEvents, emailMessages } from "@/crm/db/schema";
import { EXTERNAL_SOURCE, statusesBelow } from "./email-categories";

/**
 * Resend webhook events → delivery status in the email activity log.
 *
 * Resend signs webhooks with Svix: an HMAC-SHA256 over
 * `${svix-id}.${svix-timestamp}.${raw body}` keyed with the base64 part of the
 * signing secret (`whsec_…`). The secret lives ONLY in the server-side
 * environment variable RESEND_WEBHOOK_SECRET; it is never logged, stored or
 * sent to the browser.
 *
 * - Nothing is processed unless the signature verifies and the timestamp is
 *   within five minutes (replay protection).
 * - Each event is stored once: `svix-id` is unique in email_events, and the
 *   event row and the status change commit together, so a redelivered event
 *   changes nothing and a failed one can be retried by Resend.
 * - A status never moves backwards (a late "delayed" can't undo "delivered"),
 *   and events keep their own timestamps, so arrival order doesn't matter.
 * - An event for an email this log has no record of creates an
 *   "External / Resend" record rather than being dropped.
 * - Only the event type and a few non-sensitive facts are kept; never the
 *   clicked link, IP address, user agent or message content.
 */

const TOLERANCE_SECONDS = 5 * 60;

function signingKey(): Buffer | null {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!secret || !secret.startsWith("whsec_")) return null;
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  return key.length >= 16 ? key : null;
}

/** Whether this environment can verify webhooks. Never reveals the secret. */
export function webhookConfigured(): boolean {
  return signingKey() !== null;
}

export function verifyWebhook(rawBody: string, headers: { id: string | null; timestamp: string | null; signature: string | null }, now = Date.now()): "ok" | "not_configured" | "invalid" {
  const key = signingKey();
  if (!key) return "not_configured";
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || id.length > 200 || !/^\d{1,12}$/.test(timestamp)) return "invalid";
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > TOLERANCE_SECONDS) return "invalid";
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  // The header can carry several space-separated "v1,<base64>" signatures (secret rotation).
  for (const part of signature.split(" ").slice(0, 10)) {
    const [version, value] = part.split(",");
    if (version !== "v1" || !value) continue;
    const given = Buffer.from(value, "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return "ok";
  }
  return "invalid";
}

const HANDLED = ["email.sent", "email.scheduled", "email.delivered", "email.delivery_delayed", "email.bounced", "email.complained", "email.failed", "email.suppressed", "email.opened", "email.clicked"] as const;
type Handled = (typeof HANDLED)[number];

const clip = (v: unknown, n: number) => (typeof v === "string" && v ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, n) : null);

export type WebhookOutcome = "processed" | "duplicate" | "ignored";

/** Applies one VERIFIED event. `eventId` is the svix-id header. */
export async function applyWebhookEvent(eventId: string, payload: unknown): Promise<WebhookOutcome> {
  const p = (payload ?? {}) as { type?: unknown; created_at?: unknown; data?: Record<string, unknown> };
  const type = typeof p.type === "string" ? p.type : "";
  if (!(HANDLED as readonly string[]).includes(type)) return "ignored";
  const providerMessageId = typeof p.data?.email_id === "string" ? p.data.email_id.slice(0, 200) : null;
  if (!providerMessageId) return "ignored";
  const parsed = typeof p.created_at === "string" ? new Date(p.created_at) : null;
  const at = parsed && !Number.isNaN(parsed.getTime()) ? parsed : new Date();

  // Small, non-sensitive facts for the history only.
  const bounce = p.data?.bounce as Record<string, unknown> | undefined;
  const failed = p.data?.failed as Record<string, unknown> | undefined;
  const suppressed = p.data?.suppressed as Record<string, unknown> | undefined;
  const detail: Record<string, string> = {};
  const add = (k: string, v: unknown, n = 120) => {
    const c = clip(v, n);
    if (c) detail[k] = c;
  };
  if (type === "email.bounced") {
    add("bounceType", bounce?.type, 40);
    add("bounceSubType", bounce?.subType, 40);
    add("message", bounce?.message, 200);
  }
  if (type === "email.failed") add("reason", failed?.reason, 200);
  if (type === "email.suppressed") {
    add("suppressionType", suppressed?.type, 60);
    add("message", suppressed?.message, 200);
  }
  const to = Array.isArray(p.data?.to) ? p.data.to.filter((t): t is string => typeof t === "string") : [];
  // One email id covers every recipient of that email; the history shows who an event was about.
  if (to.length > 1) add("recipients", to.join(", "), 300);
  const sentParsed = typeof p.data?.created_at === "string" ? new Date(p.data.created_at) : null;
  const sentAt = sentParsed && !Number.isNaN(sentParsed.getTime()) ? sentParsed : null;
  const name = type.slice("email.".length);

  return db.transaction(async (tx): Promise<WebhookOutcome> => {
    let [msg] = await tx.select({ id: emailMessages.id }).from(emailMessages).where(eq(emailMessages.providerMessageId, providerMessageId));
    if (!msg) {
      // Sent through the Resend account but not by a CRM event in this log: kept, and labelled as external.
      const scheduled = type === "email.scheduled";
      [msg] = await tx
        .insert(emailMessages)
        .values({ provider: "resend", providerMessageId, category: "external", audience: "external", module: EXTERNAL_SOURCE, action: "external", recipient: clip(to.join(", "), 320) ?? "(no recipient)", sender: clip(p.data?.from, 320), subject: clip(p.data?.subject, 300) ?? "(no subject)", status: scheduled ? "scheduled" : "accepted", acceptedAt: scheduled ? null : (sentAt ?? at), environment: "resend", ...(sentAt ? { createdAt: sentAt } : {}) })
        .onConflictDoNothing({ target: emailMessages.providerMessageId })
        .returning({ id: emailMessages.id });
      if (!msg) [msg] = await tx.select({ id: emailMessages.id }).from(emailMessages).where(eq(emailMessages.providerMessageId, providerMessageId));
      if (!msg) throw new Error("email row unavailable");
    }
    const [stored] = await tx
      .insert(emailEvents)
      .values({ emailId: msg.id, type, source: "resend_webhook", providerEventId: eventId, occurredAt: at, detail: Object.keys(detail).length ? detail : null })
      .onConflictDoNothing({ target: emailEvents.providerEventId })
      .returning({ id: emailEvents.id });
    if (!stored) return "duplicate";

    const here = eq(emailMessages.id, msg.id);
    const m = emailMessages;
    // The newest event by its own timestamp names the email's latest event; an older one arriving late doesn't.
    await tx.update(m).set({ lastEvent: name }).where(and(here, sql`(${m.lastEventAt} is null or ${m.lastEventAt} <= ${at} or ${m.lastEvent} is null)`));
    await tx.update(m).set({ lastEventAt: sql`greatest(coalesce(${m.lastEventAt}, ${at}), ${at})`, sender: sql`coalesce(${m.sender}, ${clip(p.data?.from, 320)})` }).where(here);
    switch (type as Handled) {
      case "email.delivered":
        await tx.update(m).set({ deliveredAt: sql`coalesce(${m.deliveredAt}, ${at})` }).where(here);
        await tx.update(m).set({ status: "delivered" }).where(and(here, inArray(m.status, statusesBelow("delivered"))));
        break;
      case "email.delivery_delayed":
        await tx.update(m).set({ status: "delivery_delayed" }).where(and(here, inArray(m.status, statusesBelow("delivery_delayed"))));
        break;
      case "email.bounced":
        await tx.update(m).set({ bouncedAt: sql`coalesce(${m.bouncedAt}, ${at})` }).where(here);
        await tx.update(m).set({ status: "bounced", errorReason: "bounced", errorMessage: clip(bounce?.message, 300) ?? "The recipient's mail server rejected the message." }).where(and(here, inArray(m.status, [...statusesBelow("bounced"), "bounced"])));
        break;
      case "email.complained":
        await tx.update(m).set({ complainedAt: sql`coalesce(${m.complainedAt}, ${at})`, status: "complained" }).where(here);
        break;
      case "email.failed":
        await tx
          .update(m)
          .set({ status: "failed", errorReason: "failed_at_resend", errorMessage: clip(failed?.reason, 300) ?? "Resend could not send the message." })
          .where(and(here, inArray(m.status, statusesBelow("failed"))));
        break;
      case "email.suppressed":
        await tx
          .update(m)
          .set({ status: "suppressed", errorReason: "suppressed_by_resend", errorMessage: clip(suppressed?.message, 300) ?? "Resend suppressed this address (earlier bounce or complaint)." })
          .where(and(here, inArray(m.status, statusesBelow("suppressed"))));
        break;
      case "email.scheduled":
        await tx.update(m).set({ status: "scheduled" }).where(and(here, eq(m.status, "pending")));
        break;
      case "email.opened":
        await tx.update(m).set({ firstOpenedAt: sql`coalesce(${m.firstOpenedAt}, ${at})`, openCount: sql`${m.openCount} + 1` }).where(here);
        break;
      case "email.clicked":
        await tx.update(m).set({ firstClickedAt: sql`coalesce(${m.firstClickedAt}, ${at})`, clickCount: sql`${m.clickCount} + 1` }).where(here);
        break;
      case "email.sent":
        await tx.update(m).set({ status: "accepted", acceptedAt: sql`coalesce(${m.acceptedAt}, ${at})` }).where(and(here, inArray(m.status, statusesBelow("accepted"))));
        break;
    }
    return "processed";
  });
}
