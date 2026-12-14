# Email management and admin notifications

Super Admin only. **Settings → Email management** in the employee portal.

| Page | Route |
| --- | --- |
| Email activity (statistics, searchable log) | `/crm/settings/email-management` |
| One email's detail and history | `/crm/settings/email-management/[id]` |
| Admin notification addresses and categories | `/crm/settings/email-management/notifications` |
| Sender status and test email (unchanged) | `/crm/settings/email` |

## How email is sent and recorded

`sendEmail()` in `src/crm/lib/email.ts` is the only function that calls Resend
(`POST https://api.resend.com/emails`). Every caller must pass a `log` object
saying which module and action triggered the email, and `sendEmail()` records
the message in `email_messages` / `email_events` through
`src/crm/lib/email-log.ts`:

1. a row is written with status `pending` before Resend is called;
2. the outcome updates the same row: `accepted` with Resend's email id, or
   `failed` / `suppressed` with the reason and HTTP status.

Rules that hold whatever happens:

- **Accepted is not delivered.** `accepted` means Resend's API took the
  message. `delivered`, `bounced`, `complained`, opens and clicks are written
  only from verified webhook events (see below). Until one has been stored the
  dashboard shows those figures as "—", not as zero.
- **The log never changes what is sent.** A logging failure is reported on the
  server console and the email goes out as before; it never causes a retry.
- **One row per event and recipient.** The Resend `Idempotency-Key` is unique
  in `email_messages`. A repeat of an email Resend already accepted is answered
  from the log without calling Resend again; a repeat after a failure reuses
  the row and increments `attempts`.
- **Metadata only.** Recipient, subject, category, trigger, outcome. No body,
  attachment, link, token, header or API key is stored or shown.
- Outside production every email is still redirected to the test mailbox
  (`EMAIL_REPLY_TO`); the log keeps both the actual and the intended address.

## Emails the portal sends

Employee and approver emails (unchanged recipients and templates):

| Action key | Category | To |
| --- | --- | --- |
| `account.invite` | Employee onboarding and account creation | the new employee |
| `account.password_reset`, `account.password_changed` | Password resets and security notices | the account's own address |
| `leave.submitted` | Leave requests | the manager and HR who can approve |
| `leave.approved`, `leave.rejected` | Leave approvals and rejections | the employee |
| `wfh.submitted`, `wfh.approved`, `wfh.rejected` | Work from home requests | approvers / the employee |
| `email.test` | Test emails | the test mailbox only |

Admin notifications are **additional** emails to addresses a Super Admin adds.
They are sent only for the CRM actions listed in `ADMIN_EVENTS`
(`src/crm/lib/email-categories.ts`), only when the category is enabled and has
an active address. With no address configured — the state after the migration —
nothing new is sent.

- A recipient subscribed to two categories of one event gets one email.
- Anyone the CRM already emailed about the event (an approver who is also an
  admin recipient) is not emailed again.
- Admin emails carry names, dates and a link to the signed-in page. They never
  carry leave reasons, decision comments, pay amounts or HR-only document titles.
- A failed admin notification is logged and raises nothing further, so there is
  no loop. A rejected employee email raises at most one "System" alert an hour.

## Database

Migration `drizzle/0005_email_management.sql` (additive only: three enums, five
new tables, no change to existing tables):

- `email_messages` — one row per email handed to Resend.
- `email_events` — append-only history; `source` is `crm` or `resend_webhook`,
  and `provider_event_id` is unique for idempotent webhook processing.
- `admin_notification_categories` — per-category on/off (no row = enabled).
- `admin_notification_recipients`, `admin_notification_subscriptions`.

Apply it the usual way, after review: `DATABASE_URL=… npm run db:migrate`.

## Testing

`npm run crm:test-email` — run it in a throwaway copy of the project (it needs a
real copy of `node_modules`, not a link) after `npm run db:migrate && npm run
db:seed`. It refuses to start when `DATABASE_URL` is set, replaces `fetch` with
a fake Resend, and uses addresses on a domain that does not exist.

## Resend webhook (delivery, bounce, open and click tracking)

Endpoint: `POST /api/webhooks/resend` (`src/app/api/webhooks/resend/route.ts`,
logic in `src/crm/lib/resend-webhook.ts`). It sits outside `/crm`, like the
cron route, because Resend calls it without a session.

Setup, once the code is deployed and migration 0005 is applied:

1. In Vercel, add the server-side environment variable `RESEND_WEBHOOK_SECRET`
   with the webhook's signing secret (`whsec_…`) for Production, then redeploy.
   It must never be committed, logged or exposed to the browser.
2. In Resend → Webhooks, the endpoint URL must be
   `https://new-midis-ten.vercel.app/api/webhooks/resend` with these events:
   `email.sent`, `email.delivered`, `email.delivery_delayed`,
   `email.bounced`, `email.complained`, `email.failed`, `email.opened`,
   `email.clicked` (and `email.suppressed` if offered).
3. Opens and clicks are only reported if open/click tracking is switched on for
   the `midis.in` domain in Resend.

Behaviour:

- No secret configured → 503 and nothing is read. Missing, wrong or stale
  (older than five minutes) Svix signature → 401 and nothing is stored.
- A verified event is stored once (`svix-id` is unique in `email_events`) and
  matched to `email_messages.provider_message_id`.
- An event for an email this log has no record of is **not dropped**: it
  creates a record labelled **External / Resend** (category `external`). That
  covers emails sent directly through the Resend account (the Resend
  dashboard, the API, or any other system using the same account or domain)
  and CRM emails sent before this log existed, which can't be told apart
  afterwards. Super Admins therefore see the recipient, sender and subject of
  every email in the Resend account that raises a webhook event, not only the
  CRM's own. Only that metadata is kept, never the body.
- If Resend reports a CRM email a moment before the CRM has recorded its id,
  the temporary External / Resend record is merged into the CRM's record, so
  the email is listed once.
- A status never moves backwards; a spam complaint is never overwritten.
- The clicked link, IP address and user agent are not stored.
- The dashboard shows delivered/bounced/opened/clicked as "—" until the first
  verified event is stored, then as real counts.

## Synchronising with Resend (historical and external emails)

`src/crm/services/email-sync.ts`, started by **Refresh from Resend** on
Settings → Email Management → Resend Activity (Super Admin only).

- Reads `GET https://api.resend.com/emails` (100 per page, cursor `after`),
  newest first. Read-only: it never sends or changes an email. It needs a
  full-access `RESEND_API_KEY`; a sending-only key is reported as such.
- Records are matched on the Resend email id, so repeating it creates no
  duplicates. A CRM email keeps its category, module and trigger; an email with
  no CRM record is stored as **External / Resend** (this includes CRM emails
  sent before this log existed, which can't be told apart afterwards).
- One run is bounded (15 pages / 20 seconds). Progress is kept in
  `email_sync_state`; the next Refresh continues until the history is complete,
  after which a Refresh only reads new emails and status changes.
- Resend's `last_event` maps to the status: sent/queued → accepted, delivered/
  opened/clicked → delivered, plus delivery_delayed, bounced, complained,
  failed, scheduled, suppressed, canceled. A status never moves backwards.
- The list gives the latest status, not when it happened: event times come
  only from the webhook.
- Requires migration `0006_email_resend_sync.sql` (after 0005). Additive only.

Statistics: each email is counted once under its current status. Delivery
rate = delivered ÷ accepted; failure rate = (failed + suppressed + bounced) ÷
all emails. Figures Resend hasn't reported are shown as "Not tracked".
