/**
 * Test sessions for one run's synthetic accounts, so k6 doesn't have to sign in
 * through the password form (slow on purpose: scrypt) on every virtual user.
 *
 *   npm run loadtest:sessions -- --run-id=<id> --out="$LT\sessions.json"                                  # dry run: no connection
 *   npm run loadtest:sessions -- --run-id=<id> --out="$LT\sessions.json" --execute --confirm-db=<name>     # writes sessions
 *   ($LT = "$env:LOCALAPPDATA\midis-loadtest", the private folder; see loadtest/README.md)
 *
 * Options:
 *   --per-role=employee:200,manager:40,hr:5,finance:2,super_admin:1   accounts per role (default shown)
 *   --hours=12                                                        how long the sessions stay valid (max 24)
 *
 * Sessions are created the way the app creates them: a random 256-bit token
 * whose SHA-256 is the session id. They are "remember me" sessions with a
 * fixed expiry, so the 24-hour absolute limit for normal sessions doesn't
 * end them mid-test.
 *
 * Only accounts OWNED by the run (loadtest.owned_rows) whose email carries the
 * run's marker are used, so a real account can never get a session. Each
 * session is recorded as owned by the run, in the same transaction.
 *
 * The output file holds the raw tokens. It must be outside the repository and
 * OneDrive, and on Windows inside %LOCALAPPDATA%\midis-loadtest (enforced,
 * case-insensitively, links resolved). It is created new (never overwritten)
 * before the sessions are committed, and removed again if the commit fails.
 * Delete it after testing. Tokens are never printed. `loadtest:cleanup`
 * removes the sessions themselves.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import {
  GuardError,
  LOADTEST_TABLES,
  OWNED,
  RUN_ID_RE,
  WRITTEN_TABLES,
  arg,
  assertNoHiddenBehaviour,
  assertPrivateLocation,
  assertSentinel,
  checkTarget,
  flag,
  lockTables,
  main,
  markers,
  openPool,
  preflightReadOnly,
  recheckOnFreshConnection,
  writePrivateFile,
} from "./guard";

const ROLES = ["employee", "manager", "hr", "finance", "super_admin"] as const;

function parsePerRole(raw: string | undefined) {
  const out: Record<string, number> = { employee: 200, manager: 40, hr: 5, finance: 2, super_admin: 1 };
  if (raw) {
    for (const part of raw.split(",")) {
      const [k, v] = part.split(":");
      if (!k || !ROLES.includes(k as (typeof ROLES)[number])) throw new GuardError(`--per-role: unknown role "${k}". Use ${ROLES.join(", ")}.`);
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 2000) throw new GuardError(`--per-role: ${k} must be 0–2000.`);
      out[k] = n;
    }
  }
  return out;
}

main(async () => {
  const runId = arg("run-id") ?? "";
  if (!RUN_ID_RE.test(runId)) throw new GuardError("--run-id=<10 hex characters> is required (printed by loadtest:generate).");
  const m = markers(runId);
  const outArg = arg("out");
  if (!outArg) throw new GuardError("--out=<file> is required (in the private folder; see loadtest/README.md).");
  const out = assertPrivateLocation(outArg, "--out");
  if (existsSync(out)) throw new GuardError(`--out already exists (${out}). Delete the old sessions file first; it is never overwritten.`);
  const perRole = parsePerRole(arg("per-role"));
  const hours = Number(arg("hours") ?? 12);
  if (!(hours > 0 && hours <= 24)) throw new GuardError("--hours must be more than 0 and at most 24.");

  console.log(`\nTest sessions for run ${runId} (${flag("execute") ? "EXECUTE" : "dry run — nothing is written, no connection is made"})`);
  console.log(`  per role : ${JSON.stringify(perRole)}`);
  console.log(`  valid for: ${hours} h`);
  console.log(`  output   : ${out}`);
  if (!flag("execute")) {
    console.log("\nDry run complete. To create sessions, add: --execute --confirm-db=<database name>\n");
    return;
  }

  const target = checkTarget();
  const pool = openPool(target);
  try {
    const pre = await preflightReadOnly(pool, target, { maxRealEmployees: Number(arg("max-real-employees") ?? 50) });
    console.log(`Sentinel verified. Preflight (read-only): ${pre.realEmployees} non-synthetic employees, ${pre.syntheticEmployees} synthetic.`);

    const expiresAt = new Date(Date.now() + hours * 3_600_000);
    const result: Record<string, { token: string; employeeId: string; email: string }[]> = {};
    let samples: { employeeIds: string[]; taskIds: string[]; projectIds: string[] };
    let file: string | undefined;
    let committing = false;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Same lock rule as generate (see generate.ts step): excludes a concurrent cleanup, fixed order, lock_timeout 30 s per lock wait.
      await lockTables(client, [...WRITTEN_TABLES, "loadtest.owned_rows", "loadtest.runs"], "ROW EXCLUSIVE", 30_000);
      await assertSentinel(client, target);
      await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
      const run = await client.query<{ status: string }>(`select status from loadtest.runs where run_id = $1 for update`, [runId]);
      if (run.rows[0]?.status !== "ready") throw new GuardError(`Run ${runId} ${run.rows.length ? `is "${run.rows[0]!.status}", not "ready"` : "doesn't exist"}.`);
      // The FOR UPDATE above is this transaction's first row lock, so it now has its transaction ID. Check again
      // NOW, before any session row is written: a logical slot that could decode this transaction is visible from
      // here on (pg_replication_slots reads live state; READ COMMITTED sees committed publications) and is refused.
      await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);

      for (const role of ROLES) {
        const want = perRole[role] ?? 0;
        if (!want) continue;
        const { rows } = await client.query<{ user_id: string; employee_id: string; email: string }>(
          `select u.id as user_id, e.id as employee_id, u.email
             from public.users u join public.employees e on e.user_id = u.id join public.roles r on r.id = u.role_id
            where u.id in ${OWNED("users")} and e.id in ${OWNED("employees")}
              and r.key = $2 and u.email like $3 and e.official_email = u.email and u.status = 'active'
            order by e.employee_code limit $4`,
          [runId, role, m.emailLike, want],
        );
        if (rows.length < want) console.warn(`  ! only ${rows.length} synthetic ${role} accounts exist in run ${runId} (asked for ${want})`);
        const list = rows.map((r) => {
          const token = randomBytes(32).toString("base64url");
          return { ...r, token, id: createHash("sha256").update(token).digest("hex") };
        });
        if (list.length) {
          // One statement per role; 5 parameters per row stays far below Postgres's limit at ≤ 2,000 rows.
          const values = list.map((_, i) => `($${i * 5 + 1}, $${i * 5 + 2}, $${i * 5 + 3}, true, $${i * 5 + 4}, $${i * 5 + 5})`).join(", ");
          await client.query(
            `insert into public.sessions (id, user_id, expires_at, remember, user_agent, ip_address) values ${values}`,
            list.flatMap((s) => [s.id, s.user_id, expiresAt, `k6-loadtest run ${runId} (synthetic session)`, "127.0.0.1"]),
          );
          const own = list.map((_, i) => `($1, 'sessions', $${i + 2})`).join(", ");
          await client.query(`insert into loadtest.owned_rows (run_id, table_name, row_id) values ${own}`, [runId, ...list.map((s) => s.id)]);
        }
        result[role] = list.map((s) => ({ token: s.token, employeeId: s.employee_id, email: s.email }));
        console.log(`  ✓ ${role}: ${list.length}`);
      }

      // Sample ids for detail pages, from this run's rows only.
      const sample = async (sql: string) => (await client.query<{ id: string }>(sql, [runId])).rows.map((r) => r.id);
      samples = {
        employeeIds: await sample(`select id from public.employees where id in ${OWNED("employees")} order by random() limit 200`),
        taskIds: await sample(`select id from public.tasks where id in ${OWNED("tasks")} order by random() limit 200`),
        projectIds: await sample(`select id from public.projects where id in ${OWNED("projects")} order by random() limit 50`),
      };
      // Write the file BEFORE committing: if writing fails, the sessions are rolled back (no
      // orphaned sessions without tokens); if the commit fails, the file is removed.
      // (writePrivateFile includes the Windows ACL checks via PowerShell, which can take seconds.)
      file = writePrivateFile(
        out,
        "--out",
        JSON.stringify({ cookieName: "midis_crm_session", runId, createdAt: new Date().toISOString(), expiresAt: expiresAt.toISOString(), roles: result, samples }, null, 2),
      );
      // LAST step before COMMIT (after the file write and its ACL checks, so the window to COMMIT is as short as
      // possible): on a separate READ COMMITTED connection, no publication or logical slot (or other hidden
      // behaviour) appeared during this transaction. Refusing here rolls the sessions back and the catch block
      // removes the tokens file.
      await recheckOnFreshConnection(pool, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
      committing = true;
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      // Remove the tokens file. If that fails (e.g. antivirus or an indexer holding it), never hide it and never
      // lose the original error: report both, and tell the user to delete the file by hand.
      let removed = true;
      let removeNote = "";
      if (file) {
        try {
          rmSync(file, { force: true });
        } catch (rmErr) {
          removed = false;
          removeNote = `\n  WARNING: the tokens file could NOT be removed (${rmErr instanceof Error ? rmErr.message : rmErr}). Delete it manually now from the private folder: ${file}`;
        }
      }
      const original = e instanceof Error ? e.message : String(e);
      if (committing)
        throw new Error(
          `COMMIT failed and its outcome is UNKNOWN: the sessions may or may not exist${removed ? " (the tokens file was removed, so they can't be used)" : " — if they do, the tokens in the file that couldn't be removed ARE valid"}. They are recorded as run ${runId}'s rows; loadtest:cleanup removes them either way. ${original}${removeNote}`,
        );
      if (!removeNote) throw e;
      // Not committed: the sessions were rolled back, so the leftover file's tokens are not valid — but it must still go.
      const note = `${removeNote}\n  (The transaction was rolled back, so the tokens in that file are not valid.)`;
      if (e instanceof GuardError) throw new GuardError(`${original}${note}`);
      throw new Error(`${original}${note}`);
    } finally {
      client.release();
    }
    console.log(`\nWrote ${file}. It contains session tokens for the test database: keep it private and delete it after testing.\n`);
  } finally {
    await pool.end();
  }
});
