# MIDIS CRM load testing (free resources only)

This folder and `scripts/loadtest/` prepare performance tests for the employee portal using only free resources: Vercel Hobby, Neon Free (`midis-crm-test`), a local computer and open-source k6.

**Nothing here has been run against any database or deployment yet.** These scripts are not yet approved as safe; they need a separate read-only review first. After that, every step that writes data, changes a setting or sends traffic still needs its own explicit approval. That includes the one-time sentinel setup below.

## Contents

| File | Purpose |
|---|---|
| `scripts/loadtest/guard.ts` | Safety checks shared by every database script. See "Safeguards". |
| `scripts/loadtest/fingerprint.ts` | Prints a host's SHA-256 fingerprint. Never connects. |
| `scripts/loadtest/generate.ts` | Synthetic data generator, one run ID per run. Dry run by default. |
| `scripts/loadtest/sessions.ts` | Test sign-in sessions for one run's synthetic accounts, written to a private file. Dry run by default. |
| `scripts/loadtest/cleanup.ts` | Removes exactly one run. Dry run by default. |
| `scripts/loadtest/server-env.ts` | The allow-listed environment for the local CRM server, plus its checks. |
| `scripts/loadtest/build.ts` | The guarded build. Runs the same checks as `serve`, then `next build` with the allow-listed environment, and writes a build marker that `serve` requires. |
| `scripts/loadtest/serve.ts` | Starts the CRM locally, only after every check, a sentinel check and a matching build marker. Email, Blob and cron are disabled. |
| `scripts/loadtest/local-preflight.ts` | Check-only version of `serve` (no connection, starts nothing). |
| `loadtest/k6/lib/config.js` | k6 target guard, hard remote limits, stage profiles, safety thresholds. |
| `loadtest/k6/lib/session.js` | Loads the sessions file; `safeSetup()` (limits, then identity check). |
| `loadtest/k6/crm.js` | Role-based browsing load test (page loads only). |
| `loadtest/k6/auth.js` | Authentication and role-permission checks (1 VU, functional). |

npm scripts: `loadtest:fingerprint`, `loadtest:preflight`, `loadtest:build`, `loadtest:serve`, `loadtest:generate`, `loadtest:sessions`, `loadtest:cleanup`.

## Safeguards

### Which database: four layers

The data scripts (generate, sessions, cleanup) and `serve` go through four layers, in order. Each must pass before the next one runs.

**A. Environment** (no connection yet)
- Not on Vercel.
- `RESEND_API_KEY` and `BLOB_READ_WRITE_TOKEN` are unset. If either is present the script stops (fail closed).
- No libpq `PG*` variables, because they can change where a connection goes.
- `LOADTEST_DATABASE_URL` is **refused**. The connection string is read only from the file named by `LOADTEST_DATABASE_URL_FILE`. That file must be in the private folder (see "Private files"), must not be a symbolic link, and must contain exactly one line.

**B. Connection string** (no connection yet)
- Exactly one Neon host (`ep-….neon.tech`), port 5432 or none, one database, and a user and password.
- `sslmode` is **required** and must be `require` or `verify-full`. A string without it is refused.
- The only other parameter allowed is `channel_binding=require`. Anything else is refused (`host=`, `hostaddr=`, `options=`, `dbname=`, `service=`…), and so is any repeated parameter. Multiple hosts, IP addresses, sockets and `#` are refused.
- **Scripts:** `pg` is given explicit host, port, database, user and password fields, never the raw string, so nothing in it can be reinterpreted. TLS is always on, with certificate and host-name verification. That is the enforced protection.
- **Channel binding is only preferred, not enforced.** With `channel_binding=require`, the scripts set `enableChannelBinding`, but `pg` 8.23 silently falls back to plain SCRAM-SHA-256 if the server doesn't offer SCRAM-SHA-256-PLUS (`node_modules/pg/lib/crypto/sasl.js`). It also discards that state after sign-in, so a script can't confirm which was used.
- **CRM server (`serve`):** the app receives a connection string rebuilt from the validated parts, `postgresql://…@<host>:5432/<db>?sslmode=verify-full`. Its `pg` client therefore always uses verified TLS. The app's own pool doesn't enable channel binding.

**C. Host filter** (no connection yet). This is a filter, not proof of identity. It stops a script before it sends credentials to an unexpected host.
- **Pooled and direct hosts:** the host is reduced to its canonical form, with Neon's `-pooler` suffix removed. The pooled and direct hosts of one endpoint therefore share one fingerprint, for both the allow-list and the deny list.
- **Allow and deny lists:**
  - the canonical fingerprint must equal `LOADTEST_DB_HOST_SHA256`;
  - it must not be in `LOADTEST_DENY_HOST_SHA256`, which is required and must contain the production host's fingerprint;
  - the allowed fingerprint itself must not be on the deny list.
- **Database name:** `--confirm-db=<database name>` must match the URL. This isn't identity either, because both Neon databases may be called `neondb`.

**D. Sentinel** (after connecting). This is the identity proof.
- **What it checks:** `loadtest.sentinel` must hold exactly one row where:
  - `instance_id` = `LOADTEST_SENTINEL_ID`;
  - `label` = `midis-crm-test`;
  - `database_name` = `current_database()`;
  - `host_sha256` = the canonical host fingerprint.
- **Why it works:** Production has no such table, and copying or mistyping a connection string can't create one. A Production URL fails here even if both fingerprints were set wrongly.
- **Where it's checked:** before any read in every data script and in `serve`. The writing scripts check it again inside every write transaction.

**Hidden database behaviour.** Before writing, inside every write transaction, and again just before each COMMIT on a separate connection, `generate` and `sessions` refuse if any table they write to (or `loadtest.*`) has any of:
- a trigger, a rewrite rule, or row-level security / policies;
- inheritance or partition children, **or being itself a partition or inheritance child**. A child inherits its parent's triggers and publications, which the per-table checks wouldn't attribute to it, so both directions are refused;
- membership of a logical-replication publication (per table, `FOR ALL TABLES`, or per schema on PostgreSQL 15+);
- **any logical replication slot on the database**, with or without a publication. Logical decoding through a slot (`pgoutput`, `wal2json`, `test_decoding`…) receives every committed change. If `pg_replication_slots` can't be read, the query fails and the script refuses;
- a type other than a plain table.

None is reviewed, so any one means refusal. Cleanup applies the same check to every table it can touch (see "Run IDs and cleanup"). `loadtest:serve` applies it, read-only, to **every** relation in the `public` schema before starting the CRM, because the server may write to any of them.

**Publications or slots created while a `generate` step or `sessions` transaction runs.** Their ROW EXCLUSIVE table locks don't block `CREATE PUBLICATION … FOR ALL TABLES / IN SCHEMA`, `ALTER PUBLICATION … ADD TABLE` or creating a logical slot. So each of those transactions re-checks as its **last step before COMMIT** (for `sessions`, after the tokens file and its access-rule checks), on a **separate READ COMMITTED connection** that sees other sessions' commits (`recheckOnFreshConnection`).
- **If anything appeared:** it refuses and rolls back. For `sessions`, the tokens file is removed too.

**What PostgreSQL's logical decoding does, and what that means here.**

Sources:
- `src/backend/replication/logical/snapbuild.c`;
- the PostgreSQL docs on logical decoding, streaming (`logicaldecoding-streaming`), `CREATE_REPLICATION_SLOT`, `CREATE SUBSCRIPTION` (versions 15 to 18), `logical_decoding_work_mem` and the pgoutput options;
- the PostgreSQL 14 release notes.

**The transaction-ID boundary.**
- **When a transaction gets its ID:** when it first writes to the database, not at `BEGIN`. The PostgreSQL docs say "This assignment happens when a transaction first writes to the database" (`transaction-id.html`). A row lock such as `SELECT … FOR UPDATE` counts, because it marks the row on disk (`explicit-locking.html`); that this assigns the ID is inference from those two statements.
- **Lock modes used here:** `LOCK TABLE … IN ROW EXCLUSIVE MODE` and `IN SHARE ROW EXCLUSIVE MODE`, `pg_advisory_xact_lock`, `SET LOCAL`, and the read-only catalog queries don't assign one. That is from PostgreSQL's source behaviour; the docs don't state it. This is **not** claimed for every lock mode; ACCESS EXCLUSIVE, for example, isn't used here.
- **In these scripts** (statement order checked in the source):
  - each `generate` step (except registration) and `sessions` get it at the run row's `SELECT … FOR UPDATE`, right after their opening checks;
  - the registration step gets it at its insert into `loadtest.runs`, which is metadata, not a synthetic CRM row;
  - cleanup gets it at its run-row `FOR UPDATE`, before any delete.
- **Checks after the ID exists:** in **all three**, the full hidden-behaviour check (including logical slots) runs **again right after** that point and **before** any synthetic row is written or deleted. A slot is refused if it could decode the transaction, which it can only do if it reached FULL_SNAPSHOT before the ID existed (see below), provided it's visible by then.
  - `pg_replication_slots` reads live state, not the transaction's snapshot;
  - `generate` and `sessions` run at READ COMMITTED, so they also see newly committed publications;
  - cleanup's SERIALIZABLE snapshot doesn't see new publications, so its separate READ COMMITTED re-check before COMMIT covers those.

**How a new slot treats transactions** (`snapbuild.c` states START → BUILDING_SNAPSHOT → FULL_SNAPSHOT → CONSISTENT):
- **Already running:** a transaction whose ID existed before the slot reached **FULL_SNAPSHOT** is **never decoded** by that slot. "Transactions that start henceforth can be decoded in their entirety, but transactions that started previously can't."
- **Waiting:** the slot becomes **CONSISTENT** only after those earlier transactions have finished. (That creation therefore waits for them is inferred from this state machine; the sources don't say it in those words.)
- **Decodable:** transactions whose ID was assigned after FULL_SNAPSHOT and that commit after CONSISTENT are decoded.
- **What this covers:** a slot created after a transaction has its ID, which includes the whole window between the re-check and COMMIT, can't decode that transaction.

**Normally changes are sent only at commit.** A transaction that rolls back is never sent.

**Exception: streaming of in-progress transactions** (PostgreSQL 14+).
- **Requirements:** the output plugin must implement the stream callbacks, and the client must ask for streaming. For `pgoutput` that is the `streaming` option, `off` by default at the protocol level.
- **Trigger:** streaming starts when the total of all in-progress decoded changes exceeds `logical_decoding_work_mem`. The largest transaction is then sent **before it commits**. If it later rolls back, the consumer receives a stream-abort message.
- **64 MB is only the default, not an enforced minimum.** Whoever runs the consumer can configure it, for example by setting a much smaller `logical_decoding_work_mem` for the decoding session. On PostgreSQL 16+ there is also a developer setting (`debug_logical_replication_streaming = immediate`) that streams every change at once. Both points are from PostgreSQL knowledge, not the pages quoted above. So streaming can begin after **any** amount of changes, not only after a large step.
- **What the consumer does with streamed changes:**
  - **`streaming = on` (a subscription):** the subscriber writes them to temporary files and applies them only after commit, so an abort discards them.
  - **`streaming = parallel` (a subscription, PostgreSQL 16+):** a parallel apply worker applies them directly inside an open subscriber transaction, which is rolled back on abort.
  - **A custom consumer** (e.g. `pg_recvlogical`, or a program reading the slot) can **keep** streamed changes permanently, whatever the later abort.
- **Defaults by version:** for `CREATE SUBSCRIPTION`, `streaming` defaults to **`parallel` since PostgreSQL 18**. It was `off` in PostgreSQL 16 and 17 (a boolean in 15, not streaming by default). So on PostgreSQL 18+, a newly created subscription streams large in-progress transactions unless told not to.

**What remains possible.** For a slot to decode one of these transactions at all, it must have reached FULL_SNAPSHOT **before** the transaction got its ID. Every script then checks for slots **after** the ID exists and **before** writing or deleting any synthetic row (above). So the remaining case needs all of the following:
- a slot whose creation began before that point, **but which wasn't yet visible** in `pg_replication_slots` when the check ran. Whether a slot can be invisible during creation is **not verified**. From PostgreSQL's source behaviour a slot appears as soon as its creation starts, so this case may not exist at all;
- a consumer that streams in-progress transactions (or a configuration that makes it stream early; see the threshold above).

Then some of the transaction's changes could reach the consumer before the final re-check rolls it back. What happens to them depends on the consumer (see above). A custom consumer could retain them. The protection therefore **reduces, but doesn't guarantee against,** capture by a replication object created during a run.

**Other points:**
- **Publications:** a publication alone, without a slot, captures nothing. Changes only leave the server through a slot's decoding; this is inference, as the docs don't state it.
- **Timing:** anything created in the moment between the final re-check and COMMIT isn't detected. A slot created then can't decode the transaction anyway, because the transaction already has its ID.
- **Not verified at runtime:** that a slot is visible in `pg_replication_slots` while it is still being created.

**What could be exposed, if that remaining case ever occurred.** All of this requires someone to create a replication slot on the test database during a run. Even then, it is limited to that transaction's changes, and what a decoded change contains depends on the operation and the table's *replica identity*:
- **`generate` and `sessions`:** they write synthetic rows only. A decoded INSERT contains the full new row, so synthetic test data. Session rows carry only a hash of the token, so they can't be used to sign in.
- **`cleanup`:**
  - **Delete order:** checked in the source, it is run-row lock, then slot check, then deletes of the run's rows. The cascades include the synthetic people's **notifications**, and those can mention real colleagues' names (e.g. birthday reminders).
  - **Deletes:** a decoded DELETE contains only the old row's **replica identity**. With the default (the primary key), that is just the IDs. A notification's text would appear **only if** that table had `REPLICA IDENTITY FULL`. The migrations don't set it, but **the scripts don't check it** (unverified at runtime).
  - **Audit entries:** with `--accept-audit-actor-null`, cleanup also **updates** `audit_logs` entries written by synthetic accounts (actor set to NULL). A decoded UPDATE contains the full new row, whatever the replica identity. Those entries can describe real records, for example what an export contained or which record was viewed.
  - **So real-record content could be exposed only in one of two combinations:**
    - the remaining case above, plus `--accept-audit-actor-null`, for audit content;
    - the remaining case above, plus `REPLICA IDENTITY FULL` on `notifications`, for notification text.
  - **Without `--accept-audit-actor-null`:** cleanup refuses if any such audit entry exists, and real audit logs aren't touched at all.

**Columns used with `NOT IN` or `NOT LIKE` must be NOT NULL.** A `NOT IN` or `NOT LIKE` comparison with a NULL is NULL, which would silently skip a refusal or an integrity finding. So these columns are checked against the live schema (`pg_attribute.attnotnull`), and any missing or nullable one refuses:
- **The sentinel check** (every script, before anything else): `loadtest.owned_rows.run_id`, `table_name` and `row_id`, and `loadtest.runs.run_id` and `status`. These are the right side of every `NOT IN (select row_id …)`.
- **Cleanup, before any of its integrity or policy queries** (dry run and execute):
  - **`NOT IN` left-side columns with no explicit `is null` test:** `project_members.project_id` and `employee_id`, `tasks.id`, `attendance_records.employee_id`, `leave_requests.employee_id`, `wfh_requests.employee_id`, `sessions.user_id`;
  - **the six columns its `NOT LIKE` integrity checks compare with the run's markers:** `employees.official_email`, `employees.employee_code`, `users.email`, `departments.code`, `projects.code`, `tasks.title`.

  All of these are NOT NULL in `drizzle/0000_init.sql`; no later migration alters them.
- **The preflight, before its real-employee count:** `employees.official_email`. That count (`official_email NOT LIKE '%@example.test'`) is the "more than 50 real employees" safety heuristic, and a NULL email would make it undercount.
- **Nullable left-side columns** (approver, reviewer, author, creator…) are tested explicitly (`is null or …` / `is not null and …`).

**Not checked (accepted):**
- **Column DEFAULT and CHECK expressions.** A DELETE evaluates neither. But the INSERTs of `generate` and `sessions` evaluate both, and cleanup's opt-in audit-actor SET NULL evaluates the CHECKs on `audit_logs`. In `drizzle/*.sql` the only function defaults are `gen_random_uuid()` and `now()`, the CHECKs are simple comparisons (plus `lower()`), and no user functions are defined. A side-effecting function added later would be a schema change these checks don't look for.
- **Event triggers.** They fire only on schema changes.

`generate`, `sessions` and the preflight use schema-qualified `public.` table names, like cleanup, so a role's `search_path` can't redirect their writes. Registering a run is serialised with an advisory lock (transaction-scoped), so two generates can't both start.

**Generate, sessions and cleanup can't overlap (table locks, not advisory locks).**
- **Writers:** each `generate` step and the `sessions` transaction first lock every table they write, plus `loadtest.owned_rows` and `loadtest.runs`, IN ROW EXCLUSIVE MODE. That is one `LOCK TABLE` statement, tables sorted by name, `lock_timeout` 30 s.
- **Cleanup:** `cleanup --execute` first locks every table it can touch IN SHARE ROW EXCLUSIVE MODE, in the same sorted order, `lock_timeout` 15 s.
- **Why they can't overlap:** these two modes conflict, and the shared order means they can't deadlock each other.
  - If a cleanup runs between two `generate` steps, it sees every step already committed and deletes those rows.
  - The next step then waits for the cleanup, finds the run `cleaned` (each step locks the run row and requires `generating`), and stops.
  - If a step is running, cleanup waits for it to commit (or times out and changes nothing).
- **Release:** all these locks are transaction-scoped and released at COMMIT or ROLLBACK. They can't leak, including through Neon's transaction-mode connection pooler.
- **Why not session advisory locks:** they're deliberately not used, because through a transaction-mode pooler they can stay held on a shared server connection.
- **Timeouts:** PostgreSQL's `lock_timeout` applies to **each lock wait**, not to the whole `LOCK TABLE` statement.
  - **What this means:** with many tables (cleanup locks 43), the statement can wait up to the timeout once per table. So the total is bounded, never indefinite, but can be several minutes in the worst case.
  - **While waiting:** it holds the locks it has already been granted, so it can stall other writers on those tables.
  - **On timeout:** if any single wait exceeds the timeout, the statement fails and the transaction rolls back, so nothing is written or deleted.

The writing scripts also run a read-only preflight. It refuses if:
- the database lacks the CRM schema;
- it holds more than 50 non-synthetic employees (`--max-real-employees`);
- or, for `generate`, an earlier run hasn't been cleaned up or `@example.test` employees already exist.

### Run IDs and cleanup

- **Run ID:** each `generate --execute` draws a new run ID (10 hex characters) and registers it in `loadtest.runs`.
- **Ownership records:** every inserted row is recorded in `loadtest.owned_rows (run_id, table_name, row_id)` **in the same transaction** as the insert. Sessions are recorded the same way.
- **Markers:** every row also carries the run ID:
  - emails `lt.<run>.NNNNN@example.test`;
  - codes `LT-<run>-…`;
  - names, titles and texts `[LT <run>] …`.
- **What cleanup deletes:** `loadtest:cleanup --run-id=<id>` explicitly deletes **only the rows recorded for that run** (tasks, projects, employees, users, departments). It allows the database to cascade **only** into rows that can be shown to belong to the run's synthetic data. If any other row would be deleted or modified, it refuses and deletes nothing.
- **Checks before deleting.** Cleanup is a dry run by default and refuses if any check fails. All checks run inside one serializable transaction.

**With `--execute`, the very first statements lock every table cleanup can touch,** before the transaction's snapshot exists. That set is computed from the reviewed lists: the 28-table closure, every referencing table, and `loadtest.*`. The lock is SHARE ROW EXCLUSIVE, in sorted order, `lock_timeout` 15 s. While held:
- **Blocked DDL on those tables:** `CREATE TRIGGER`, any new, changed or dropped constraint (including a new foreign key into or out of them), `CREATE RULE`, row-level security and policies, `ATTACH PARTITION`, `ALTER PUBLICATION … ADD TABLE`, and every other `ALTER TABLE`.
- **Blocked writes:** other sessions' writes (`generate`, `sessions`, the CRM server).
- **The snapshot:** it is taken after the locks are granted, so it includes everything committed before them.
- **Run row:** the run's row is also locked (`FOR UPDATE`).
- **Live-catalog check:** cleanup refuses if the live catalog shows a table it can touch that wasn't locked.

**Dry runs take no locks;** their result reflects their snapshot only.

The checks:
  1. every guard layer, the sentinel and the preflight;
  2. every owned row still carries the run's marker;
  3. **schema drift, per constraint, followed transitively.** Cleanup reads the live catalog for every foreign-key **constraint** that points at an owned table. For each `ON DELETE CASCADE` constraint, it adds the referencing table and repeats until nothing new appears.
     - Each constraint is identified by its **OID**, so two constraints on the same column are two findings.
     - Each is compared with the reviewed list in `cleanup.ts` on:
       - constraint name (`<table>_<column>_<parent>_id_fk`, drizzle's convention);
       - source schema, table and column;
       - referenced table and column (`id`);
       - `ON DELETE` action;
       - single-column;
       - simple match type;
       - not deferrable.
     - It refuses if a constraint is new or different, if two constraints match one reviewed entry, or if a reviewed constraint is missing.

     With the current migrations this reaches **28 tables** (10 owned plus 18 reached by cascade) and **65 constraints**, including the second-level `sheet_sync_records.comment_id → task_comments`;
  4. **outbound constraints.** The 13 constraints *from* closure tables to tables outside it (files, roles, leave types, designations, work schedules, review cycles, meetings, payroll runs) are compared the same way, per OID. A new one refuses. For the four that point at **files** (`documents.file_id`, `task_attachments.file_id`, `leave_requests.document_file_id`, `employees.photo_file_id`), cleanup refuses if any row it would delete has the column set, so no `files` row or stored object is left unreferenced;
  5. **no hidden behaviour on any table cleanup can touch:** the cascade closure, **every referencing table of a reviewed constraint**, and `loadtest.*`. The referencing tables include the SET NULL ones outside the closure: `audit_logs`, `files`, `meetings`, `payroll_runs`, `designations`, `job_openings`, `candidates`, `interviews`, `sheet_sync_records/runs/settings/uploads`. (`announcements` is **inside** the closure, via a CASCADE from departments; its `author_id` reference to users is SET NULL.) PostgreSQL runs each referential action as an UPDATE or DELETE statement on that table for every deleted parent row, so statement-level triggers and rules there fire even when no row matches. Refused: triggers, rewrite rules, row-level security or policies, inheritance children, publications, logical replication slots, non-plain tables;
  6. **no cascade or `SET NULL` may reach a row outside the run.** For each table in the closure, cleanup works out the *doomed* rows. These are the owned rows plus every row a cascade would delete, **at any depth**. For example, the doomed tasks are the owned tasks plus any task in a doomed project; the doomed comments are those on doomed tasks. Each reviewed constraint then has one policy:
     - **`child` (5 constraints).** Allowed only where the referencing table has no other reference to any person, file or shared record, so a row describes nothing but its synthetic parent:
       - `notifications.user_id`;
       - `sessions.user_id`;
       - `attendance_records.employee_id`;
       - `leave_balances.employee_id`;
       - `attendance_breaks.attendance_id`.

       This rule is checked in code: a `child` table may have no other reviewed reference.
     - **Conditional cascade (9 constraints).** Refused for any row that can't be attributed to the run:
       - a task in a synthetic project that wasn't generated, or was created by or assigned to anyone but this run's synthetic employees;
       - a comment on a doomed task whose author isn't one of this run's synthetic employees (or is unknown);
       - a real employee's membership of a synthetic project, or a synthetic employee's membership of another project;
       - leave or WFH decided by a real approver, or leave with an attached file;
       - attendance corrections reviewed by a real reviewer;
       - auth tokens or password-reset requests created or handled by a real account.
     - **`never` (30 constraints).** Refused if any row references a doomed row. This covers:
       - documents, task attachments (their files and stored objects would be orphaned);
       - meeting participation, performance reviews and goals (shared meetings and review cycles);
       - payslips, payroll adjustments, salary structures, onboarding tasks;
       - announcements, payroll runs, files, candidates, interviews, job openings, designations, meetings;
       - sheet-sync data, including sheet-sync records linked to a doomed task or comment.
     - **`SET NULL` (20 constraints).** Refused if the referencing row would **survive** and so be modified. Examples: a real employee managed by a synthetic one, or a real task assigned to a synthetic employee. NULL owner columns are handled explicitly. For instance, a company-wide document (`documents.employee_id` is NULL) uploaded by a synthetic account is never doomed, so it always counts as surviving, and cleanup refuses.
- **Audit log entries** written by synthetic accounts, such as CSV exports, would have their actor set to NULL. That is refused unless `--accept-audit-actor-null` is given. The entries themselves are kept.
- **Executing:** `--execute` also needs `--confirm-run=<id>`, typed again. After deleting, cleanup checks:
  - each delete count matches the number of the run's rows **still present** at the start of cleanup (rows already removed by hand or by the app aren't counted);
  - none of the run's rows remain;
  - **the schema checks are repeated on a separate connection at READ COMMITTED** (all constraints, inbound and outbound, plus hidden behaviour) after the deletes and before COMMIT. Cleanup's own transaction can't do this: its catalog reads use its SERIALIZABLE snapshot and never see other sessions' commits.
    - **What this catches:** schema changes the table locks don't block, which are `CREATE PUBLICATION … FOR ALL TABLES / FOR TABLES IN SCHEMA` and new logical replication slots. Refusing at this point rolls the cleanup back. That usually keeps its deletes out of any decoding, but isn't a guarantee: see "What PostgreSQL's logical decoding does, and what that means here", including the streaming exception.
    - **What the locks already cover:** DDL on the locked tables can't commit while cleanup holds them.
    - **Remaining gap:** a change committed in the instant between this re-check and COMMIT isn't detected.

  Any mismatch rolls everything back. It never deletes by pattern alone and never touches another run.
- **Don't run cleanup while `loadtest:serve`, `generate` or `sessions` is running.** The locks make the outcome safe: cleanup either waits for them, or a lock wait times out and it changes nothing. But a running server or generate will usually make it time out.

### The local CRM server

Build it **only** with `npm run loadtest:build`, and start it **only** with `npm run loadtest:serve`. Never use plain `npm run build` or `npm start` for load testing.

**The guarded build (`loadtest:build`):**
1. Runs the same checks as `serve` (items 1–2 below): shell variables, no `.env*` files, every guard layer, and the sentinel over a read-only connection.
2. Deletes **only** the previous load-test build marker (`.next/loadtest-build.json`). Nothing else is deleted by the script. `next build` replaces the build output in `.next` as it always does.
3. Runs `next build` with the same **allow-listed** environment as the server (item 4 below), and with **stdin detached** (not a terminal).
   - **Why stdin is detached:** `next.config.ts` sets `experimental.agentUpgrade: "security"`. Next.js 16.4.6 then runs an upgrade check during every build. It shows an interactive upgrade menu, whose "update" option runs `next upgrade` and changes dependencies, **only when stdin and stdout are both terminals** (`node_modules/next/dist/lib/upgrade/nudge.js`, `canPromptForUpgrade`). With stdin detached, no menu can appear. `loadtest:serve` detaches stdin from `next start` for the same reason.
   - **Network access during the build: normally none from the upgrade check.** `next build` starts the check with no abort signal (`next/dist/build/index.js:557`). When no AI coding agent is detected, it returns **before any network request** (`nudge.js`, the `if (!agent) { if (!signal …) return; }` branch).
     - **How Next.js detects an agent:** only from environment variables such as `AI_AGENT`, `CLAUDECODE`/`CLAUDE_CODE`, `CURSOR_TRACE_ID`/`CURSOR_AGENT`, `CODEX_*`, `GEMINI_CLI`, `COPILOT_*`, `REPL_ID`, `OPENCODE_CLIENT`, `AUGMENT_AGENT` or `ANTIGRAVITY_AGENT`, or from a file at `/opt/.devin` (`next/dist/compiled/@vercel/detect-agent`). `loadtest:build`'s allow-listed environment passes **none** of those variables, so normally no agent is detected.
     - **If an agent *were* detected** (only via `/opt/.devin`, e.g. on a machine where that file exists): the check queries npm (`registry.npmjs.org`) and the advisory data. It may then make the build fail with an instruction to upgrade. `loadtest:build` then writes no marker, so `serve` refuses.
     - **Secrets:** none are sent in either case.
     - **Version changes:** if a build ever ran with a different Next.js version, the marker records that version, and `serve` refuses when it doesn't match.
4. **Only if the build exits successfully**, and the `.env*` check still passes, writes the marker. The marker records:
   - **the build:** the `BUILD_ID`, that file's modification time, and SHA-256 hashes of `.next/BUILD_ID`, `required-server-files.json`, `routes-manifest.json`, `prerender-manifest.json` and `build-manifest.json` (the latter four only if present);
   - **the test database:** host fingerprint, database name, sentinel ID;
   - **the Next.js version.**

**The build currently in `.next` is untrusted.** It was made by `npm run build` while `.env.local` was in the repository. It has no marker, so `serve` refuses it. A `BUILD_ID` alone never authorises start-up. Any later rebuild (including a plain `npm run build`) changes the `BUILD_ID` and its hashes, so the marker no longer matches and `serve` refuses again.

**`loadtest:serve`:**
1. **Fails closed** if the shell has `RESEND_API_KEY`, `BLOB_READ_WRITE_TOKEN`, `CRON_SECRET` or Vercel variables. It also fails while **any `.env*` file exists in the repository root.** Next.js loads `.env` files on `next build` and `next start`, and its parser accepts more syntax than a simple scan (e.g. `NAME: value`). So no file is parsed; only file names are reported. **Move them out of the repository** (not just rename them) for the test, and move them back afterwards. Today that means `.env.local`. Templates ending in `.example` (e.g. `.env.example`) are exempt, because Next.js never loads them.
2. Runs every guard layer, then in one **read-only** transaction verifies the sentinel and runs the hidden-behaviour check on **every relation in the `public` schema**. That covers triggers, rules, RLS/policies, partitions and inheritance (both directions), non-plain tables, publications and logical replication slots. Any finding or error refuses start-up. The connection is closed before the server starts. Nothing is written, and the CRM's behaviour isn't changed.
   - **Views refuse start-up.** Any **view, materialized view**, foreign table or partitioned table in `public` counts as "not a plain table", so `serve` refuses to start. The migrations define none. But an extension or manual change that adds a view to `public` (for example `pg_stat_statements`, if installed into `public` to inspect slow queries) will block `serve` until it is removed or moved to another schema. This is deliberate (fail closed): the check can't tell whether such an object writes anywhere.
3. **Requires a matching build marker.** The marker must exist, and its `BUILD_ID`, modification time, hashes, test database, sentinel and Next.js version must all match the current `.next` and the current target. Otherwise it refuses.
4. Starts `next start` bound to `127.0.0.1:3000` with an **allow-listed** environment:
   - OS basics;
   - `DATABASE_URL` = the rebuilt `sslmode=verify-full` string (see layer B);
   - `MIDIS_LOADTEST=1`;
   - `CRM_BASE_URL=http://127.0.0.1:3000`;
   - telemetry off.

   No email key, Blob token or cron secret can reach it.

### Email

**Correction to the earlier README:** it said the app suppresses `@example.test` addresses. That is true **only in Production**. Outside Production (local and Preview), `src/crm/lib/email.ts` **redirects** every message, including those for `@example.test`, to the test mailbox `connect@midis.in` before the reserved-domain rule is checked. With a Resend key present, synthetic workflows would therefore email a real mailbox and use up the Resend quota.

What now prevents email:
- **App:** `sendEmail()` returns "suppressed" before reading any key when `MIDIS_LOADTEST=1`. `loadtest:serve` always sets it.
- **Server:** `loadtest:serve` never passes `RESEND_API_KEY`. It refuses to start if one is present in the shell, or while any `.env*` file exists in the repository root.
- **Scripts:** every script path that connects to a database refuses to run while `RESEND_API_KEY` is set. The dry runs of `generate` and `sessions` don't connect and don't check.
- **Addresses:** all synthetic addresses are `@example.test`, a reserved domain that can't receive mail.
- **Remote targets:** the k6 scripts only load pages. Page loads create in-app reminders, not emails. Even so, never point k6 at a deployment that has a Resend key. Code here can't see a remote server's environment.

### k6

**Target:**
- The default is `http://127.0.0.1:3000`.
- Always refused:
  - `new-midis-ten.vercel.app`;
  - `new-midis-alins-projects-358542a0.vercel.app`;
  - `new-midis-git-main-…`;
  - `midis.in` and any `*.midis.in` host;
  - **per-deployment URLs** (`new-midis-<hash>-alins-projects-358542a0.vercel.app`). A Production deployment's URL looks exactly like a Preview one, so it can't be told apart before a request is sent;
  - any branch alias starting `new-midis-git-main-`;
  - anything that isn't localhost or a new-midis Preview **branch alias**.
- These checks run in k6's init stage, **before any request is sent**.
- `BASE_URL` may not contain user info, a path or a query.
- **Assumption:** Production deploys only from `main` (a Vercel project setting this code can't check). If that ever changes, a branch alias could serve Production.

**Preview targets:**
- Only branch aliases: `new-midis-git-<branch>-alins-projects-358542a0.vercel.app`.
- Need `ALLOW_REMOTE_HOST=<exact host>` and https.
- Smoke stage only.
- CSV exports are off, and think time is held between 3 and 10 s whatever `THINK_MIN`/`THINK_MAX` say.

**Hard remote limits, per k6 process.** Within one k6 process, these can't be raised by script options, k6 CLI flags (`-u`, `-d`, `-i`, `--stages`, `--no-setup`) or `K6_*` variables. They **can't** limit several k6 processes or machines together: each would get its own 5 VUs. Run only one k6 process at a time against a remote target.
- `setup()` reads k6's **consolidated** options (`exec.test.options`, which already include every override) and the initialised VUs. It refuses the run (before any request) if they allow:
  - more than **5 VUs**;
  - more than 180 s of scheduled time;
  - more than 5 iterations for iteration-based executors;
  - an externally-controlled executor.

  If the options can't be read, the run is refused.
- Every iteration starts with a check that aborts the whole test on a VU number above 5 or more than 5 active VUs.
- **Hard time limit:** before **every** request (`guardRequest`), the whole test is aborted once 240 s have passed since setup. Each remote request times out after 20 s. So no new request starts after the limit. Requests already in flight can still finish: **one per VU**, so up to 5, each at most 20 s past the limit. The limit counts from the end of `setup()`, whose identity check sends up to 5 requests first.
- **Redirects against a remote target are not followed, provided the installed k6 honours the per-request option (unverified here; k6 isn't installed).** Every remote request sets `redirects: 0` per request. k6 documents that a per-request value overrides `--max-redirects`/`K6_MAX_REDIRECTS`. The scripts also set `maxRedirects: 0`. If k6 behaves as documented, no request is ever sent to a redirect destination, so redirects can't bypass the host allow-list, the timeout or the time limit. Independently of that, every remote response is checked in script code (`checkResponse`):
  - a response from any host but the target aborts the test;
  - a redirect to another host, or one without a `Location`, aborts the test. For example, Vercel's protection redirect to `vercel.com` stops it, so the bypass header never travels on;
  - a same-host redirect (e.g. to `/crm/login`) is not followed. It simply fails the page checks.
- Every iteration requires `setup()`'s result, so `--no-setup` aborts.
- **Best effort only:** `--insecure-skip-tls-verify` and `--no-thresholds`. The scripts check `exec.test.options.insecureSkipTLSVerify`/`noThresholds` and the `K6_INSECURE_SKIP_TLS_VERIFY`/`K6_NO_THRESHOLDS` variables, but k6 may not expose those option names to scripts (`--no-thresholds` probably isn't). The variables are invisible under `--include-system-env-vars=false`. **Nothing relies on these checks.** Losing thresholds only removes the 5%-failure auto-abort; the hard limits above still apply.
- **Not verified:** these checks rely on `exec.test.options` carrying the consolidated scenarios, and on `exec.instance`. k6 isn't installed here, and no k6 documentation or type definitions were available, so this hasn't been confirmed. If the scenarios can't be read, remote runs are refused.

**Everywhere:**
- **Stages:** stages above smoke need `CONFIRM_STAGE=<stage>`.
- **`--http-debug`: never use it.** It prints request headers, including session cookies. The scripts try to refuse it, but only on a **best-effort** basis: they check `exec.test.options.httpDebug` and `K6_HTTP_DEBUG`. If k6 doesn't report the flag there, it isn't detected.
- **Host remapping and proxies:** a k6 `hosts` option is refused for every target, because it could send "localhost" traffic elsewhere. `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` are refused, but only on a **best-effort** basis: they are visible only while system variables reach `__ENV`, which `--include-system-env-vars=false` prevents. Unset them yourself.
- **`setup()` identity check:** each role's session must open the dashboard showing that exact synthetic account. The sessions exist only in the test database, so a mistaken *local* target (a server using another database) stops here. Remote Production URLs are already refused before any request.
- **Automatic abort:** if more than 5% of requests fail.
- **Multiple processes:** all limits are per k6 process. Never run two k6 processes, or k6 on two machines, against the same remote target.
- **Local targets have no VU or time limits**, by design: they use no Vercel allowance. A local tunnel or reverse proxy on 127.0.0.1 forwarding to a Preview would therefore get unlimited load. Don't set one up. The identity check would pass if that Preview used the test database.

**Enforced vs best effort, in short:**
- **Enforced by script code:**
  - the host allow-list before any request;
  - https and `ALLOW_REMOTE_HOST`;
  - smoke only, exports off and the think-time cap for remote targets;
  - `--no-setup` aborting;
  - `checkResponse` on every remote response (the abort itself relies on `exec.test.abort`; see below).
- **Enforced only if k6's APIs behave as assumed (unverified):**
  - not following redirects (per-request `redirects: 0`);
  - the VU, duration and iteration checks;
  - the per-request 240 s check, the 20 s timeout, and `exec.test.abort`.
- **Best effort:** `hosts`, `--insecure-skip-tls-verify`, `--no-thresholds`, `--http-debug`, proxy variables.
- **Documentation only:** one process at a time; no `k6 cloud`/archive; no local tunnels.

### Credentials and tokens

- **The connection string:**
  - It lives in a file, never in a command line, so it never reaches PowerShell history (`ConsoleHost_history.txt`). Create the file with Notepad, not `echo` or `Set-Content`.
  - The scripts refuse `LOADTEST_DATABASE_URL` entirely.
  - Nothing prints the string, its host or its password. Error messages are redacted.
- **The sessions file:**
  - It must be in the private folder (see below).
  - It is created new and never overwritten. On Windows it is created empty, its own access rules are checked, and only then are the tokens written.
  - It is written **before** the sessions are committed. On any failure, the script **tries** to remove it.
    - **If writing or closing it fails,** the script attempts removal and reports the path if that fails too.
    - **If the transaction fails or the commit fails,** the script also attempts removal.
  - **The file is not always removed.** Removal can itself fail (e.g. antivirus or a search indexer holding it), and an interrupted script removes nothing. In every case where the script is still running, it **doesn't hide** a failed removal: it reports the original error **and** a warning naming the file, which you must then **delete by hand**. Whether the tokens in a leftover file are valid depends on what happened to the transaction:
    - **Rolled back (confirmed):** the script reports an error before COMMIT, for example a refusal or a failed check. The sessions don't exist and the tokens are **not valid**. Delete the file anyway.
    - **Uncertain COMMIT:** the connection failed *while* COMMIT was in flight, and the script says the outcome is UNKNOWN. The database may have committed, so the tokens **may be valid**.
      1. Delete the file (or confirm the script removed it).
      2. Run `loadtest:cleanup` for the run: a dry run first, `--execute` only with approval. The sessions are recorded as the run's rows, so cleanup removes them.
      3. Create new sessions with a new file.
  - **Interrupted runs** (Ctrl+C, a crash, a closed window, a lost connection). The script gets no chance to remove the file, which stays in the private folder (`%LOCALAPPDATA%\midis-loadtest`, or the folder you used on Linux/macOS). **Delete it by hand.**
    - **Interrupted before COMMIT was sent:** the transaction was never committed. In PostgreSQL an open transaction is rolled back when its session ends.
      - **Validity:** the sessions the transaction inserted are **uncommitted**, and uncommitted rows are never visible to other sessions such as the CRM server. So the tokens **can't be used**, and they can't become valid without a COMMIT, which the script never sends after an interruption.
      - **Not verified:** through Neon's connection pooler (PgBouncer, transaction mode), whether a client disconnect mid-transaction ends the server-side transaction promptly. Until it does, that transaction may keep holding its table locks, so a cleanup or generate could wait and time out.
    - **Interrupted while COMMIT was in flight:** the outcome is unknown. Treat it like an uncertain COMMIT above: the tokens may be valid, so delete the file and run cleanup for the run.
    - **If you can't tell which happened:** assume the second, and run cleanup for the run (dry run first).
    - A later run refuses to overwrite a leftover file.
  - Tokens are never printed.
- **`.gitignore`:** it ignores `*sessions*.json`, `*db-url*`, and JSON/TXT files under `loadtest/`, as a second line of defence.
- **Never use `k6 cloud`, `-o cloud` or `k6 archive`:** they bundle the opened sessions file, with its tokens, and upload or package it.
- **What isn't secret:** `LOADTEST_SENTINEL_ID`, the fingerprints and the run ID aren't secrets. `LOADTEST_PASSWORD`, if used, is typed into the shell and so ends up in history. Prefer test sessions and leave it unset.

### Private files

The connection-string file and the sessions file hold secrets.

**Windows.** File modes such as `0o600` **don't restrict access on Windows**; only access rules (ACLs) do. A path isn't treated as private just because of where it is: **the scripts read and enforce the ACL.**

**Enforced by code, on every use:**
- **Location:** secret files must sit **directly** in `<LocalApplicationData>\midis-loadtest`. `<LocalApplicationData>` is the current user's known folder as reported by Windows itself (`[Environment]::GetFolderPath('LocalApplicationData')`), and it must also equal `LOCALAPPDATA`. Subfolders and look-alike paths are refused.
- **The folder:** it must be a real folder, not a link or junction, and must resolve to exactly that path.
- **Folder ACL:** read with PowerShell `Get-Acl`, using language-neutral SIDs.
  - It must be **owned** by you, SYSTEM or Administrators.
  - Every **allow** rule, inherited or explicit, must be for **your account, SYSTEM (`S-1-5-18`) or Administrators (`S-1-5-32-544`)**.
  - Any other account with any access is refused: Users, Authenticated Users, Everyone, another user, CREATOR OWNER…
- **File ACL:** the same rule is applied to the connection-string file, and to each new sessions file before the tokens are written into it.
- **Hard links:** the connection-string file is refused if it is hard-linked elsewhere.
- **Fail closed:** if the access rules can't be read (no PowerShell, an error, unparseable output), the scripts refuse.
- **Repo and OneDrive:** the files must also be outside the repository and OneDrive (case-insensitive, links resolved).

**Manual, recommended:** restrict the folder to your account alone. Run once, after creating the folder:

```powershell
$LT = "$env:LOCALAPPDATA\midis-loadtest"
New-Item -ItemType Directory -Force $LT | Out-Null
icacls $LT /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F"   # remove inherited entries; only you, full control
icacls $LT                                                        # check: only your account should be listed
```

A default profile folder normally passes the enforced check without this step: it is usually accessible only to you, SYSTEM and Administrators. If it doesn't pass, this step fixes it. An administrator can still take ownership of any file, so this protects against other ordinary accounts, not against an administrator.

**Linux and macOS:** the files are created with mode `0o600`, and the folder rule above doesn't apply.

## Prerequisite: the sentinel (manual, separately approved, NOT done)

The scripts refuse to run until this exists. **No script creates or changes it, and nothing in this branch has created it.** It is a one-time schema change to the `midis-crm-test` database. It needs its own approval and must be done by a person, in the Neon console's SQL editor for the **midis-crm-test** project. **Never run it on Production.**

1. In the Neon console, open the **midis-crm-test** project and confirm the project name and endpoint.
2. Compute the canonical host fingerprint locally with `npm run loadtest:fingerprint` (step 1 below). Generate an instance ID in PowerShell with `[guid]::NewGuid().ToString()`. Neither value is a secret.
3. Run in the SQL editor of **midis-crm-test** only:

```sql
-- midis-crm-test ONLY. Never run on Production.
create schema loadtest;

create table loadtest.sentinel (
  singleton     boolean primary key default true check (singleton),
  instance_id   uuid not null,
  label         text not null check (label = 'midis-crm-test'),
  database_name text not null,
  host_sha256   text not null check (host_sha256 ~ '^[0-9a-f]{64}$'),
  created_at    timestamptz not null default now()
);
insert into loadtest.sentinel (instance_id, label, database_name, host_sha256)
values ('<instance id from step 2>', 'midis-crm-test', current_database(), '<canonical host fingerprint from step 2>');

create table loadtest.runs (
  run_id     text primary key check (run_id ~ '^[0-9a-f]{10}$'),
  status     text not null check (status in ('generating', 'ready', 'cleaned')),
  employees  integer not null,
  created_at timestamptz not null default now(),
  cleaned_at timestamptz
);
create table loadtest.owned_rows (
  run_id     text not null references loadtest.runs (run_id),
  table_name text not null,
  row_id     text not null,
  primary key (run_id, table_name, row_id)
);
```

4. Keep the instance ID for `LOADTEST_SENTINEL_ID`.

The app's migrations (`drizzle/`) never create the `loadtest` schema, so Production can't gain a sentinel by deploying this branch.

## Free-tier limits (verified 27 Nov 2026)

| Resource | Limit | Source / evidence |
|---|---|---|
| Vercel plan | **Hobby** (`vercel billing overview`) | CLI |
| Vercel included usage | 4 h Active CPU, 1 M function invocations, 360 GB-hrs memory per month | [Fluid compute pricing](https://vercel.com/docs/functions/usage-and-pricing), [Pricing](https://vercel.com/pricing) |
| Vercel overage on Hobby | **The whole Hobby team is paused, Production included (503)**, for up to 30 days, and doesn't resume on its own | [Hobby plan](https://vercel.com/docs/plans/hobby), [Limits](https://vercel.com/docs/limits) |
| Current Vercel usage this month | **Unknown**: the CLI returns no billing data on Hobby. Check Dashboard → Usage. | `vercel billing usage` |
| Vercel function | Region `iad1` (US East), no failover; up to 2 GB / 1 vCPU, 300 s max | `vercel project inspect`; [Functions limits](https://vercel.com/docs/functions/limitations) |
| Preview protection | Vercel Authentication on (302 to vercel.com/sso-api) | One request to a Preview URL |
| Neon plan | `midis-crm-test` and `midis-crm-production` are **separate** resources, both on **Free** | `vercel integration list`, `vercel integration resource inspect` |
| Neon compute | 100 CU-hours per project per month; autoscaling up to **2 CU** (~8 GB RAM); suspends after 5 min idle (can't be disabled on Free); when CU-hours run out the compute is suspended until next month | [Neon plans](https://neon.com/docs/introduction/plans), [Free plan FAQ](https://neon.com/faqs/free-plan-limits-and-quotas) |
| Neon connections | 104–112 direct `max_connections` at 0.25 CU (more at larger sizes); **up to 10,000 through the pooled (PgBouncer) endpoint** | [Manage computes](https://neon.com/docs/manage/computes) |
| Neon storage | About 0.5–1 GB per project (Neon's own pages differ) | Neon FAQs above |
| Neon region and current usage | **Not verified**: no Neon CLI or console access from here. Check in the Neon console. | — |
| App connection pool | `pg.Pool` with `max = DATABASE_POOL_MAX` (default 5) per server process | `src/crm/db/index.ts` |

### What this means

- **Never load-test on Vercel beyond a smoke test.**
  - Preview shares the Hobby allowance with Production, and going over pauses Production for up to 30 days. The k6 scripts enforce at most 5 VUs and 3 minutes against a remote target.
  - Estimate: one SSR page costs roughly 50–150 ms of active CPU (not measured). 100 VUs for 20 minutes is about 20,000 page views, roughly 0.3–0.8 h of CPU. That is 8–20% of the month's 4 h, before counting Production's own use.
- **Run the CRM locally** (`npm run loadtest:serve`) against `midis-crm-test`, and point k6 at `127.0.0.1`. That uses no Vercel allowance, needs no protection bypass, and sends no email.
- **Neon Free is affordable for short tests.** A full staged run (25 → 100, about 40 minutes at up to 2 CU) uses roughly 1–2 CU-hours of the test project's 100.
- **The local computer becomes the limit.** One `next start` process is one Node.js thread. Estimated (not measured) at about 10–30 SSR pages per second. With 3–8 s think time, that is roughly 60–150 concurrent VUs. k6 on the same machine competes for CPU.
- **Latency.** If `midis-crm-test` is in a US region and the laptop is in India, every query adds a long round trip. Compare stages against each other rather than reading absolute numbers.
- **Data size skews one query.** The app layout's reminder job (`src/crm/services/reminders.ts`) loads every active employee on each page view to check birthdays. At 5,000–10,000 synthetic employees, expect that to dominate database time.

## Recommended safe stages

| Stage | Where | VUs | Duration | Purpose | Status |
|---|---|---|---|---|---|
| 0. Smoke | Local | 1–5 | ~2 min | Scripts, sessions and pages work; warm the database | **Start here** |
| 0b. Permissions | Local | 1 | < 1 min | `auth.js`: access rules intact | Before every stage |
| 1 | Local | 25 | ~13 min | Baseline at 1,000 employees | Safe |
| 2 | Local | 100 | ~22 min | Main free-tier test; repeat with 5,000 employees | **Recommended maximum** on one computer |
| 3 | Local, k6 on a second computer | 250 | ~22 min | Only if stage 2 leaves CPU headroom. Raise `DATABASE_POOL_MAX` to 10, using the pooled URL. (The server binds to 127.0.0.1, so a second computer needs a deliberate, separately approved change.) | Conditional |
| 4–5 | — | 500 / 1,000 | — | **Not meaningful on ₹0 resources.** | Not recommended |
| Preview smoke (optional) | Vercel Preview | ≤ 5 (enforced) | ≤ 3 min (enforced) | Confirms behaviour on real hosting. **Needs approval** for a protection bypass (a security setting) and a deployment without a Resend key. | Needs approval |

**Recommended maximum safe level at ₹0: 100 concurrent virtual users, against a local server.** A 1,000-user result can't be produced safely or meaningfully with free resources.

## Running it (after the review, the sentinel, and approval of each step)

Install k6 from https://k6.io (open source). Run all commands from the repository root, in PowerShell. In **every** PowerShell window you use, first set `$LT = "$env:LOCALAPPDATA\midis-loadtest"`.

**0. Private folder and connection string file.** The connection string is never typed into a command.
```powershell
$LT = "$env:LOCALAPPDATA\midis-loadtest"
New-Item -ItemType Directory -Force $LT | Out-Null
icacls $LT /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F"   # recommended: only your account (see "Private files")
notepad "$LT\test-db-url.txt"                                     # paste the midis-crm-test POOLED string from the Neon console, save, close
$env:LOADTEST_DATABASE_URL_FILE = "$LT\test-db-url.txt"
```

**1. Fingerprints.** Never connects.
```powershell
npm run loadtest:fingerprint                                              # the test host (from the file)
npm run loadtest:fingerprint -- --host=<production host from the Neon console>
$env:LOADTEST_DB_HOST_SHA256 = "<test fingerprint>"
$env:LOADTEST_DENY_HOST_SHA256 = "<production fingerprint>"
$env:LOADTEST_SENTINEL_ID = "<instance id from the sentinel setup>"
```

**2. Generate data.** Dry run first. The `--execute` line writes to the test database and needs approval. Note the run ID it prints.
```powershell
npm run loadtest:generate -- --employees=1000 --attendance-days=22
npm run loadtest:generate -- --employees=1000 --attendance-days=22 --execute --confirm-db=<database name>
```

**3. Sessions.** The file goes into the private folder.
```powershell
npm run loadtest:sessions -- --run-id=<run id> --out="$LT\sessions.json" --execute --confirm-db=<database name>
```

**4. Build and start the CRM locally.** Use a second PowerShell window. Set `$LT` and the four `LOADTEST_*` variables from steps 0–1 there too.
- **Move every `.env*` file except `*.example` out of the repository**, for example `.env.local` into `$LT`. The guarded build and `serve` both refuse while one is present.
- **Never use `npm run build` here.** The build already in `.next` is untrusted, and only `loadtest:build` writes the marker `serve` requires.
```powershell
Remove-Item Env:RESEND_API_KEY, Env:BLOB_READ_WRITE_TOKEN, Env:CRON_SECRET -ErrorAction SilentlyContinue
Move-Item .env.local "$LT\env.local.moved"                    # move it back after the test
npm run loadtest:preflight                                     # optional: same checks without connecting
npm run loadtest:build -- --confirm-db=<database name>         # guarded build; writes the marker only on success
npm run loadtest:serve -- --confirm-db=<database name>         # refuses without a matching marker; http://127.0.0.1:3000
```
After the test, a normal `npm run build` for development is fine. It just invalidates the marker, so `serve` will refuse until `loadtest:build` runs again.

**5. k6, in order.** Read the results after each stage before going on. Run one k6 process at a time, and never add `--http-debug`.
```powershell
k6 run -e "SESSIONS_FILE=$LT\sessions.json" loadtest/k6/auth.js
k6 run -e "SESSIONS_FILE=$LT\sessions.json" loadtest/k6/crm.js                                  # smoke
k6 run -e "SESSIONS_FILE=$LT\sessions.json" -e STAGE=25 -e CONFIRM_STAGE=25 loadtest/k6/crm.js
k6 run -e "SESSIONS_FILE=$LT\sessions.json" -e STAGE=100 -e CONFIRM_STAGE=100 loadtest/k6/crm.js
```

**6. Clean up** (approval needed), then delete the private files:
```powershell
npm run loadtest:cleanup -- --run-id=<run id> --confirm-db=<database name>                                    # dry run: all checks, counts
npm run loadtest:cleanup -- --run-id=<run id> --confirm-db=<database name> --execute --confirm-run=<run id>
Remove-Item "$LT\sessions.json", "$LT\test-db-url.txt"
Move-Item "$LT\env.local.moved" .env.local                  # restore your local settings
```
Stop `loadtest:serve` (Ctrl+C) before cleaning up.

**What to record per stage:**
- k6's p50, p95 and p99 per page (`crm_page_duration` by `name`), error rate and checks;
- the server machine's CPU and memory;
- Neon's CPU and connections, and its slowest queries (Monitoring tab).

## Limits of these scripts

- **Page loads and report reads only.** No check-in, leave or WFH applications, approvals or task updates. See the next section.
- **Every database write in the documented workflow:**
  - **`generate --execute`:** inserts the run's rows and their ownership records, and registers and updates the run in `loadtest.runs`.
  - **`sessions --execute`:** inserts sessions and their ownership records.
  - **The CRM server, while k6 browses:**
    - session "last seen" updates;
    - deletion of expired sessions when one is presented;
    - in-app reminder notifications;
    - **`leave_balances` rows created on page loads**: `getBalances` → `ensureLeaveBalances` creates them for a synthetic employee the first time their balances are shown;
    - audit entries for CSV exports (local only, with `INCLUDE_EXPORTS=1`).
  - **`cleanup --execute`:** deletes the run's rows and their ownership records, and marks the run cleaned.

  All of this goes to the test database only. Notifications, sessions and leave balances belong only to synthetic people and are removed with them (`child` policy). Audit entries are kept with a NULL actor, and only with `--accept-audit-actor-null`.
- **Password sign-in isn't load-tested.** Sessions are pre-created. Sign-in is deliberately slow (scrypt) and would need its own small, separate test.

## Before write journeys can be load-tested (not implemented)

Attendance check-in/out, leave and WFH applications, approvals and task updates are **Next.js Server Actions**. Testing them under load needs all of the following, planned and approved as a separate phase:

1. **Calling Server Actions from k6.**
   - Option one: per-build action IDs (the `Next-Action` header), extracted from the build, plus the `Origin` and router-state headers that Next.js checks. This is brittle and must be re-extracted on every build.
   - Option two: k6's browser module, which is far heavier per VU and caps the VU count much lower.
2. **Data the generator doesn't create yet:**
   - **Leave balances:** the generator creates no `leave_balances` rows. The app creates them on first view, but the approved leave the generator inserts doesn't deduct a balance and has no `approver_id`, so balances may look inconsistent.
   - **Check-out:** no open check-ins exist (today is deliberately empty), so check-out and the 19:00 auto check-out can't be exercised without a check-in phase first.
   - **Breaks and corrections:** there are no `attendance_breaks` or `attendance_corrections` rows, so the correction review queue is empty.
   - **Other settings:** the generator doesn't add work schedules, designations, holidays or company settings. It assumes the seed did.
3. **Ownership for rows the app creates.** Cleanup allows a cascade only into rows it can attribute to the run (see "Run IDs and cleanup"). So write tests will make it refuse, by design, whenever they create:
   - documents, attachments or files;
   - meeting, review or goal records;
   - rows decided by real people;
   - tasks or comments by non-synthetic authors.

   Each such row type needs a decision, ownership recording, and a reviewed entry in `cleanup.ts`.
4. **Concurrency rules.** Several manager VUs could act on the same pending request. Journeys must partition requests by manager, or treat conflicts as expected results.
5. **Email and Blob.** Write flows send leave and WFH emails and may upload files. They must run only against `loadtest:serve`, where `MIDIS_LOADTEST=1` disables email and no Blob token exists. Uploads then fall back to local storage, which needs checking for `next start` with `NODE_ENV=production`.
6. **Cron.** The auto check-out route needs `CRON_SECRET`, which `serve` never passes. Testing it would need a separate, approved design.

## What code alone can't guarantee

- **That the sentinel was created on the right database.** If someone creates `loadtest.sentinel` on Production, every database check would pass there. Only the manual, approved setup procedure prevents that. The preflight's limit of 50 real employees is a heuristic backstop, not a guarantee.
- **That the fingerprints were computed from the right hosts.** They are a filter, not proof.
- **That k6's consolidated options behave as documented.** The remote limits depend on `exec.test.options` and `exec.instance` reporting the real configuration. That hasn't been checked against k6's documentation or types, and it hasn't been exercised. If the options can't be read, remote runs are refused. If in doubt, don't run remote tests at all.
- **A global VU limit.** The remote limits apply per k6 process. Several processes or machines against the same Preview add up.
- **That `--http-debug`, proxies, `--insecure-skip-tls-verify` or `--no-thresholds` are caught.** Detection is best effort only.
- **That only `main` deploys to Production.** Remote targets are limited to non-`main` branch aliases on that assumption.
- **A forged build marker.** `serve` trusts `.next/loadtest-build.json` when it matches the current build. Someone who deliberately writes a matching marker by hand could get an unguarded build served. Only `loadtest:build` should ever write it.
- **What `next build` itself does.** `loadtest:build` controls its environment, refuses `.env*` files and detaches stdin, but not what the build code does. The `experimental.agentUpgrade` check makes no network request unless Next.js detects an AI agent, which the allow-listed environment normally prevents (see "The guarded build"). Other build-time fetches by app code aren't controlled.
- **Concurrent schema changes the locks can't block.** Cleanup's table locks block DDL on every table it can touch. `CREATE PUBLICATION … FOR ALL TABLES / IN SCHEMA` or a new logical slot is caught by the separate READ COMMITTED re-check before COMMIT, except in the instant between that re-check and COMMIT.
- **Dry-run accuracy.** Dry runs take no locks, so a concurrent change can make a dry-run result outdated. The executing run re-checks everything under its locks.
- **Windows ACL reading.** It runs `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` by absolute path, with a minimal environment and only the system module folder, and calls `Get-Acl` module-qualified. It depends on PowerShell and .NET reporting correctly. If they fail, or the executable isn't there, the scripts refuse. `SystemRoot` itself comes from the environment.
- **Channel binding.** It's preferred, not enforced (see layer B). The enforced protection is verified TLS.
- **Linux/macOS private folders.** There, the connection-string file must be owned by you and not group- or world-accessible (checked), and the sessions file is created with mode `0o600`. The containing folder isn't checked.
- **Files pointed at by rows cleanup keeps.** Cleanup never deletes `files` rows or stored objects. It refuses to delete any row that points at a file, so files are never left unreferenced by cleanup. Files uploaded during a test remain until removed separately.
- **Which server k6 is talking to.** k6 can't tell whether the server on 127.0.0.1 was started by `loadtest:serve` or by plain `npm start`, possibly with a Resend key. The setup identity check still stops a server that uses Production, because the sessions exist only in the test database. The server's own writes (session "last seen", notifications, leave balances, expired-session deletes) aren't re-checked per transaction. `serve` checks the sentinel and hidden behaviour (including slots and publications) once, read-only, at start. Something created while the server runs isn't detected.
- **An uncertain COMMIT.** If the connection drops *during* COMMIT, the database may or may not have committed. The scripts say so, and don't claim "nothing was deleted" or "rolled back":
  - **cleanup:** run a dry run; it reports "already been cleaned up" if the commit succeeded;
  - **generate:** the dry-run cleanup lists what the run owns;
  - **sessions:**
    - **The file:** the script tries to remove the tokens file. If removal fails, it says so and names the file, which you must delete by hand (see "The sessions file").
    - **The sessions:** any that exist are the run's rows, removed by cleanup (dry run first, `--execute` only with approval).
- **A remote server's environment** (for example a Preview with a Resend key). k6 can't see it.
- **Windows file access by administrators.** Even after `icacls`, an administrator can take ownership of the private files.
- **Copies of private files.** Nothing can stop someone copying the sessions file or the connection-string file somewhere unsafe, or using `k6 cloud`.
- **Commands outside these scripts.** Plain `npm start`, hand-written SQL, or the Neon console are outside these guards.
