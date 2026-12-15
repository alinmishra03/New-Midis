# Birthdays (Break Timings removed)

## What it adds

| Feature | Who | Where |
| --- | --- | --- |
| Birthdays: today / next 30 days / all / missing; add or correct a date of birth | Super Admin and HR | `/crm/birthdays` |
| Birthday greeting popup | Only the employee whose birthday it is | Every portal page, after load |
| Automated birthday email | Only the employee whose birthday it is, at their official address | Vercel Cron `/api/cron/birthday-wishes` |

Birthday management is tied to the system role keys (`src/crm/auth/feature-roles.ts`), not to an editable permission, so it can't be granted to another role from Settings → Roles. Every page, Server Action and service function checks it on the server. Unauthorised users get the CRM's 404.

**Break Timings was removed.** The feature (planned break periods per employee) was taken out of the application entirely: no page, sidebar item, Attendance column, form or Server Action remains, and Attendance is back to its behaviour before the feature. Breaks that employees record during the day (Start break / End break, table `attendance_breaks`) were never part of it and are unchanged. The `employee_break_schedules` table and `break_type` enum that migration 0007 created are dropped by migration 0008 (below), so a database that has both has only the Birthday schema.

The official date of birth (existing column `employees.date_of_birth`) can now be changed only by HR or a Super Admin. An employee's own profile shows it read-only, and the server ignores it if submitted.

## Birthday email: at most one per employee per year

- `employee_birthday_greetings` has a unique key on (employee, year). Before calling Resend, a run must claim the row with a single `UPDATE` that moves it from pending or failed to sending. A claim older than 10 minutes counts as abandoned and can be taken over.
- The Resend `Idempotency-Key` is `birthday-wish:<employee id>:<year>`. A retry after a lost reply gets back the original email rather than sending a second one.
- A row is marked sent only after Resend has accepted the email. Failures are retried by the next run, up to 5 attempts. An invalid address is skipped.
- Emails go out only on the birthday itself, in the company timezone (Asia/Kolkata). A 29 February birthday is celebrated on 28 February in non-leap years.
- Only current staff (probation, active or notice) are emailed.
- Each email is recorded in Email Management under the category **Birthday wishes**. Resend webhook events update that record.
- Outside Production, `sendEmail()` redirects every email to the test mailbox.

Cron schedule (`vercel.json`): 03:30 UTC (09:00 IST), with a retry run at 06:30 UTC (12:00 IST). Protected by the existing `CRON_SECRET`.

## Migrations `0007_break_timings_birthdays` and `0008_remove_break_timings`

**0007** (unchanged; already applied to Preview) is additive. It creates the Birthday schema (enum `birthday_email_status`, table `employee_birthday_greetings`) and the Break Timings schema (enum `break_type`, table `employee_break_schedules`). No existing table, column or row is changed.

**0008** removes only the Break Timings objects from 0007: the table `employee_break_schedules` (with its four checks, three foreign keys and index) and the enum `break_type`. The Birthday schema and all other data are not touched. Safeguards:

- It locks the table and **refuses to run if it holds any rows**. The migration run is one transaction, so nothing is changed and 0008 stays pending. Removing such rows is a separate decision that needs explicit approval.
- No `CASCADE`: if anything else depends on the table or the enum, the drop fails instead of removing it.
- `IF EXISTS`, so it also works if the objects were already removed by hand.

Expected sequence:

| Database | State | `npm run db:migrate` does |
| --- | --- | --- |
| New database | nothing applied | 0000–0008: ends with the Birthday schema and no Break Timings schema |
| Production `midis-crm-production` | 0000–0006 applied | 0007 then 0008 in one run (the break table is new and empty): ends with only the Birthday schema |
| Preview `midis-crm-test` | 0007 applied, 3 test break rows | 0008 **refuses**; Preview keeps its table and rows. Don't run it there unless removing those rows is approved first. |

Apply it before deploying the code: the Birthdays page and the birthday email need `employee_birthday_greetings`; the popup fails closed (no greeting) without it. The application never uses `employee_break_schedules`. Run these in your own PowerShell window from the repository root, using the **direct** (not pooled) connection string from the Neon console. Never paste it into chat:

```powershell
npm run crm:migration-status   # read-only: Neon endpoint ID, applied/pending migrations, Birthday and Break Timings objects (with break row count)
$env:DATABASE_URL = Read-Host -MaskInput "Direct connection string"
npm run db:migrate             # applies only pending migrations; earlier ones are skipped
Remove-Item Env:DATABASE_URL
npm run crm:migration-status   # expect all 9 applied, Birthday objects present, Break Timings objects missing
```

Rollback of the Birthday feature, only if it is withdrawn and only with explicit approval. **This deletes all greeting and email-tracking rows:**

```sql
DROP TABLE IF EXISTS "employee_birthday_greetings";
DROP TYPE IF EXISTS "birthday_email_status";
-- then remove the 0007 and 0008 rows from drizzle.__drizzle_migrations
```

## Tests

`npm run crm:test-birthdays` runs against the local embedded database only (it refuses to run if `DATABASE_URL` or `VERCEL` is set), with Resend faked. Run it in a throwaway copy after `npm run db:migrate && npm run db:seed`.
