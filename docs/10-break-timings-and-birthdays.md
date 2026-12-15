# Break Timings and Birthdays

## What it adds

| Feature | Who | Where |
| --- | --- | --- |
| Break schedules: planned break periods per employee (type, name, start/end, computed duration, optional effective date, active/inactive) | Changed by Super Admin only. Viewed under the Attendance rules: anyone who sees everyone's attendance (Super Admin, HR) sees all, a manager their team, an employee their own | Attendance → Everyone / My team ("Break schedule" column, add and edit for Super Admin), and Attendance → My attendance (own schedule). There is no separate page or sidebar item. |
| Birthdays: today / next 30 days / all / missing; add or correct a date of birth | Super Admin and HR | `/crm/birthdays` |
| Birthday greeting popup | Only the employee whose birthday it is | Every portal page, after load |
| Automated birthday email | Only the employee whose birthday it is, at their official address | Vercel Cron `/api/cron/birthday-wishes` |

Changing break schedules and managing birthdays are tied to the system role keys (`src/crm/auth/feature-roles.ts`), not to an editable permission, so they can't be granted to another role from Settings → Roles. Every page, Server Action (`saveBreakAction` in `src/app/crm/(app)/attendance/actions.ts`) and service function checks on the server, so a direct request from another role is refused even without the buttons. Unauthorised users get the CRM's 404 for Birthdays.

Break schedules are configuration only and are separate from the breaks employees record during the day (Start break / End break, table `attendance_breaks`). Nothing in the attendance calculations reads them, so check-in and check-out, recorded breaks, late marks, working hours, the shift's break allowance and the shift schedules are unchanged.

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

## Migration `0007_break_timings_birthdays`

Additive only: two enums (`break_type`, `birthday_email_status`) and two tables (`employee_break_schedules`, `employee_birthday_greetings`). No existing table, column or row is changed. **Apply it before deploying the code:** Attendance reads its table to show break schedules, so without it the Attendance page itself errors (this is what caused the "Break Timings" error on Preview before 0007 was applied there); the popup fails closed (no greeting) without it.

Applying it (Preview database `midis-crm-test` first, then Production `midis-crm-production`). Run these in your own PowerShell window from the repository root, using the **direct** (not pooled) connection string from the Neon console. Never paste it into chat:

```powershell
npm run crm:migration-status   # read-only: shows the Neon endpoint ID, applied/pending migrations, 0007 objects
$env:DATABASE_URL = Read-Host -MaskInput "Direct connection string"
npm run db:migrate             # applies only pending migrations (0007); 0000–0006 are skipped
Remove-Item Env:DATABASE_URL
npm run crm:migration-status   # expect all 8 applied and the four 0007 objects present
```

Rollback, only if the feature is withdrawn. **This deletes all break timings and greeting/email-tracking rows:**

```sql
DROP TABLE IF EXISTS "employee_birthday_greetings";
DROP TABLE IF EXISTS "employee_break_schedules";
DROP TYPE IF EXISTS "birthday_email_status";
DROP TYPE IF EXISTS "break_type";
-- then remove the 0007 row from drizzle.__drizzle_migrations
```

## Tests

`npm run crm:test-birthdays` runs against the local embedded database only (it refuses to run if `DATABASE_URL` or `VERCEL` is set), with Resend faked. Run it in a throwaway copy after `npm run db:migrate && npm run db:seed`.
