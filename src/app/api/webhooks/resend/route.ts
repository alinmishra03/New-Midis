import { applyWebhookEvent, verifyWebhook } from "@/crm/lib/resend-webhook";

/**
 * Resend webhook receiver (delivery, bounce, open and click events).
 *
 * Public by necessity — Resend calls it without a session — so it trusts
 * nothing but the Svix signature made with RESEND_WEBHOOK_SECRET:
 * - no secret configured → 503, nothing is read or stored;
 * - missing, wrong or stale signature → 401, nothing is stored;
 * - a verified event is applied once (see crm/lib/resend-webhook.ts).
 * Responses never describe the email or say whether it exists.
 */
export const maxDuration = 15;
const MAX_BYTES = 256 * 1024;
const reply = (status: number, body: Record<string, unknown>) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return reply(413, { ok: false });
  const raw = await request.text();
  if (raw.length > MAX_BYTES) return reply(413, { ok: false });
  const verdict = verifyWebhook(raw, { id: request.headers.get("svix-id"), timestamp: request.headers.get("svix-timestamp"), signature: request.headers.get("svix-signature") });
  if (verdict === "not_configured") return reply(503, { ok: false, error: "Webhook not configured." });
  if (verdict !== "ok") return reply(401, { ok: false, error: "Invalid signature." });
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return reply(400, { ok: false });
  }
  try {
    await applyWebhookEvent(request.headers.get("svix-id")!, payload);
    // Same answer whatever happened to a verified event, so Resend stops retrying.
    return reply(200, { ok: true });
  } catch (e) {
    // 500 makes Resend retry; nothing was stored (the event and its update commit together).
    console.error(`[resend webhook] processing failed: ${e instanceof Error ? e.name : "error"}`);
    return reply(500, { ok: false });
  }
}
