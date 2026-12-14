import "server-only";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@/crm/db";
import { emailEvents, emailMessages, emailSyncState } from "@/crm/db/schema";
import { ForbiddenError, type Viewer } from "@/crm/auth/dal";
import { EXTERNAL_SOURCE, statusAdvances, statusFromLastEvent } from "@/crm/lib/email-categories";

/**
 * Synchronises the activity log with the emails Resend itself lists for the
 * account (GET /emails): history from before this log existed, mail sent
 * straight through Resend, and the latest status of the CRM's own emails.
 *
 * - SUPER ADMIN ONLY, server-side only. The API key is read from
 *   RESEND_API_KEY and never returned, logged or stored.
 * - Read-only at Resend: it lists emails, it never sends or changes one.
 * - Records are matched on Resend's email id, so running it again creates
 *   nothing new. A CRM email keeps its category, module and trigger; an email
 *   the CRM has no record of is stored as "External / Resend".
 * - It works a page (100 emails) at a time and never holds the account's
 *   history in memory. One run is bounded; where it stopped is saved so the
 *   next Refresh carries on.
 * - Only metadata is kept (addresses, subject, status). Never bodies.
 */

const LIST_ENDPOINT = "https://api.resend.com/emails";
const STATE_ID = "resend";
const clip = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, n) : "");

type ListItem = { id?: unknown; to?: unknown; from?: unknown; subject?: unknown; created_at?: unknown; last_event?: unknown; scheduled_at?: unknown };
type PageResult = { ok: true; items: ListItem[]; hasMore: boolean } | { ok: false; message: string };

/** Resend writes "2026-04-03 22:13:42.674981+00"; also accepts ISO 8601. */
export function parseResendTime(v: unknown): Date | null {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v.trim().replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00"));
  return Number.isNaN(d.getTime()) ? null : d;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(apiKey: string, limit: number, after: string | null): Promise<PageResult> {
  const url = `${LIST_ENDPOINT}?limit=${limit}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, cache: "no-store", signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      return { ok: false, message: e instanceof Error && e.name === "TimeoutError" ? "Resend took too long to answer. Try again in a moment." : "Couldn't reach Resend. Try again in a moment." };
    }
    if (res.status === 429 && attempt < 2) {
      const wait = Math.min(5, Math.max(1, Number(res.headers.get("retry-after")) || 1));
      await sleep(wait * 1000);
      continue;
    }
    const body = (await res.json().catch(() => null)) as { name?: unknown; data?: unknown; has_more?: unknown } | null;
    if (res.ok && body && Array.isArray(body.data)) return { ok: true, items: body.data as ListItem[], hasMore: body.has_more === true };
    const name = typeof body?.name === "string" ? body.name : "";
    if (res.status === 429) return { ok: false, message: "Resend's rate limit was reached. Wait a minute and press Refresh again." };
    if (name === "restricted_api_key") return { ok: false, message: "The configured Resend API key can only send email. Reading the account's email history needs a full-access key in RESEND_API_KEY." };
    if (res.status === 401 || res.status === 403) return { ok: false, message: "Resend refused the API key (RESEND_API_KEY). Check that it is current." };
    if (res.status >= 500) return { ok: false, message: "Resend is temporarily unavailable. Try again in a moment." };
    return { ok: false, message: `Resend answered unexpectedly (HTTP ${res.status}${name ? `, ${clip(name, 40)}` : ""}).` };
  }
}

/** Upserts one page. Returns how many emails were new and how many existing ones changed. */
async function applyPage(items: ListItem[], now: Date) {
  const clean = items
    .map((i) => {
      const id = clip(i.id, 200);
      const to = Array.isArray(i.to) ? i.to.filter((t): t is string => typeof t === "string") : typeof i.to === "string" ? [i.to] : [];
      const lastEvent = clip(i.last_event, 40) || null;
      return { id, recipient: clip(to.join(", "), 320) || "(no recipient)", sender: clip(i.from, 320) || null, subject: clip(i.subject, 300) || "(no subject)", createdAt: parseResendTime(i.created_at) ?? now, scheduledAt: parseResendTime(i.scheduled_at), lastEvent, status: statusFromLastEvent(lastEvent) };
    })
    .filter((i) => i.id);
  if (!clean.length) return { inserted: 0, changed: 0 };
  const m = emailMessages;
  const known = await db
    .select({ id: m.id, pid: m.providerMessageId, status: m.status, lastEvent: m.lastEvent, sender: m.sender })
    .from(m)
    .where(
      inArray(
        m.providerMessageId,
        clean.map((c) => c.id),
      ),
    );
  const byPid = new Map(known.map((k) => [k.pid!, k]));
  const event = (emailId: string, c: (typeof clean)[number]) => ({ emailId, type: "resend.status", source: "resend_api" as const, providerEventId: `sync:${c.id}:${c.lastEvent ?? "none"}`, occurredAt: now, detail: { lastEvent: c.lastEvent ?? "unknown" } });

  const fresh = clean.filter((c) => !byPid.has(c.id));
  let inserted = 0;
  if (fresh.length) {
    const rows = await db
      .insert(m)
      .values(
        fresh.map((c) => {
          const status = c.status ?? "accepted";
          const handedOver = status !== "scheduled" && status !== "canceled";
          return { provider: "resend", providerMessageId: c.id, category: "external", audience: "external" as const, module: EXTERNAL_SOURCE, action: "external", recipient: c.recipient, sender: c.sender, subject: c.subject, status, lastEvent: c.lastEvent, scheduledAt: c.scheduledAt, acceptedAt: handedOver ? c.createdAt : null, environment: "resend", syncedAt: now, createdAt: c.createdAt };
        }),
      )
      .onConflictDoNothing({ target: m.providerMessageId })
      .returning({ id: m.id, pid: m.providerMessageId });
    inserted = rows.length;
    const freshByPid = new Map(fresh.map((c) => [c.id, c]));
    if (rows.length)
      await db
        .insert(emailEvents)
        .values(rows.map((r) => event(r.id, freshByPid.get(r.pid!)!)))
        .onConflictDoNothing({ target: emailEvents.providerEventId });
  }

  let changed = 0;
  for (const c of clean) {
    const k = byPid.get(c.id);
    if (!k) continue;
    const moved = c.lastEvent !== k.lastEvent;
    if (!moved && k.sender) continue;
    // Existing rows keep their category, module and trigger; only what Resend knows better is updated.
    await db
      .update(m)
      .set({ sender: k.sender ?? c.sender, lastEvent: c.lastEvent ?? k.lastEvent, syncedAt: now, ...(c.scheduledAt ? { scheduledAt: c.scheduledAt } : {}), ...(c.status && statusAdvances(k.status, c.status) ? { status: c.status } : {}) })
      .where(eq(m.id, k.id));
    if (moved) {
      changed++;
      await db.insert(emailEvents).values(event(k.id, c)).onConflictDoNothing({ target: emailEvents.providerEventId });
    }
  }
  return { inserted, changed };
}

export type SyncState = { lastAttemptAt: Date | null; lastSuccessAt: Date | null; lastError: string | null; historyComplete: boolean; importedTotal: number };

export async function getSyncState(viewer: Viewer): Promise<SyncState> {
  if (viewer.role.key !== "super_admin") throw new ForbiddenError();
  const [s] = await db.select().from(emailSyncState).where(eq(emailSyncState.id, STATE_ID));
  return { lastAttemptAt: s?.lastAttemptAt ?? null, lastSuccessAt: s?.lastSuccessAt ?? null, lastError: s?.lastError ?? null, historyComplete: !!s?.backfillComplete && !s?.headResumeCursor, importedTotal: s?.importedTotal ?? 0 };
}

export type SyncResult = { ok: boolean; pages: number; fetched: number; imported: number; updated: number; historyComplete: boolean; message: string };

export async function syncResendEmails(viewer: Viewer, opts: { maxPages?: number; budgetMs?: number; pageSize?: number } = {}): Promise<SyncResult> {
  if (viewer.role.key !== "super_admin") throw new ForbiddenError();
  const apiKey = process.env.RESEND_API_KEY?.trim() ?? "";
  if (!/^re_[A-Za-z0-9_-]{16,}$/.test(apiKey)) return { ok: false, pages: 0, fetched: 0, imported: 0, updated: 0, historyComplete: false, message: "RESEND_API_KEY is not set in this environment, so Resend can't be read." };
  const limit = Math.min(100, Math.max(1, opts.pageSize ?? 100));
  const deadline = Date.now() + (opts.budgetMs ?? 20_000);
  let pagesLeft = opts.maxPages ?? 15;
  const now = new Date();
  const [state] = await db.select().from(emailSyncState).where(eq(emailSyncState.id, STATE_ID));
  let backfillCursor = state?.backfillCursor ?? null;
  let backfillComplete = state?.backfillComplete ?? false;
  let headResume = state?.headResumeCursor ?? null;
  const tally = { pages: 0, fetched: 0, imported: 0, updated: 0 };
  let error: string | null = null;

  /** Walks from `start` towards older emails. Ends at already-synchronised emails, the end of the history, the run's limits, or an error. */
  const walk = async (start: string | null, stopAtKnown: boolean, minPages: number): Promise<{ end: "known" | "exhausted" | "budget" | "error"; cursor: string | null }> => {
    let cursor = start;
    for (let n = 0; ; ) {
      if (pagesLeft <= 0 || Date.now() > deadline) return { end: "budget", cursor };
      const page = await fetchPage(apiKey, limit, cursor);
      pagesLeft--;
      if (!page.ok) {
        error = page.message;
        return { end: "error", cursor };
      }
      const r = await applyPage(page.items, now);
      n++;
      tally.pages++;
      tally.fetched += page.items.length;
      tally.imported += r.inserted;
      tally.updated += r.changed;
      const last = clip(page.items.at(-1)?.id, 200);
      if (last) cursor = last;
      if (!page.hasMore || !last) return { end: "exhausted", cursor };
      if (stopAtKnown && n >= minPages && r.inserted === 0 && r.changed === 0) return { end: "known", cursor };
      await sleep(120); // well inside Resend's rate limit
    }
  };

  try {
    // 1. A pass over the newest emails that ran out of time earlier: close that gap first.
    if (headResume) {
      const a = await walk(headResume, true, 0);
      if (a.end === "exhausted") backfillComplete = true;
      headResume = a.end === "known" || a.end === "exhausted" ? null : a.cursor;
    }
    // 2. Newest emails, until they meet what is already synchronised. Always re-reads the latest two pages for status changes.
    if (!error && !headResume) {
      const b = await walk(null, true, 2);
      if (b.end === "exhausted") backfillComplete = true;
      else if (b.end === "known") backfillCursor ??= b.cursor;
      else if (!backfillCursor && !backfillComplete) backfillCursor = b.cursor; // first runs: one unbroken walk from the top
      else headResume = b.cursor;
    }
    // 3. Older history, from where the last run stopped.
    if (!error && !headResume && !backfillComplete && backfillCursor) {
      const c = await walk(backfillCursor, false, 0);
      if (c.end === "exhausted") backfillComplete = true;
      else backfillCursor = c.cursor;
    }
  } catch (e) {
    // Type only: a database error can carry addresses and subjects.
    console.error(`[crm email sync] failed: ${e instanceof Error ? e.name : "error"}`);
    error = "The synchronisation stopped because of an internal error. Nothing already saved was lost; try again.";
  }

  const values = { lastAttemptAt: now, lastError: error, backfillCursor, backfillComplete, headResumeCursor: headResume, ...(error ? {} : { lastSuccessAt: now }) };
  await db
    .insert(emailSyncState)
    .values({ id: STATE_ID, ...values, importedTotal: tally.imported })
    .onConflictDoUpdate({ target: emailSyncState.id, set: { ...values, importedTotal: sql`${emailSyncState.importedTotal} + ${tally.imported}`, updatedAt: now } });

  const historyComplete = backfillComplete && !headResume;
  const counts = `${tally.fetched} email${tally.fetched === 1 ? "" : "s"} read from Resend: ${tally.imported} new, ${tally.updated} updated.`;
  return { ok: !error, ...tally, historyComplete, message: error ? `${error}${tally.fetched ? ` Before that, ${counts}` : ""}` : `${counts} ${historyComplete ? "The whole account history is synchronised." : "Older emails remain; press Refresh again to continue."}` };
}
