/**
 * Test sessions for synthetic accounts, so k6 doesn't have to sign in through
 * the password form (slow on purpose: scrypt) on every virtual user.
 *
 *   npm run loadtest:sessions -- --out=C:\loadtest\sessions.json                                   # dry run: shows what it would create
 *   npm run loadtest:sessions -- --out=C:\loadtest\sessions.json --execute --confirm-db=<name>      # writes sessions
 *
 * Options:
 *   --per-role=employee:200,manager:40,hr:5,finance:2,super_admin:1   accounts per role (default shown)
 *   --hours=12                                                        how long the sessions stay valid (max 24)
 *
 * Sessions are created the way the app creates them: a random 256-bit token
 * whose SHA-256 is the session id. They are "remember me" sessions with a
 * fixed expiry, so the 24-hour absolute limit for normal sessions doesn't
 * end them mid-test. Only synthetic accounts (@example.test) are used.
 *
 * The output file holds the raw tokens (valid only against the test database)
 * plus sample record ids for detail pages. It must be written OUTSIDE the
 * repository, and should be deleted after testing. `loadtest:cleanup` removes
 * the sessions themselves.
 */
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { GuardError, TEST_EMAIL_DOMAIN, TITLE_PREFIX, arg, assertOutsideRepo, checkTarget, flag, main, openPool, preflightReadOnly } from "./guard";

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
  const outArg = arg("out");
  if (!outArg) throw new GuardError("--out=<file> is required (outside the repository).");
  const out = assertOutsideRepo(outArg);
  const perRole = parsePerRole(arg("per-role"));
  const hours = Number(arg("hours") ?? 12);
  if (!(hours > 0 && hours <= 24)) throw new GuardError("--hours must be between 0 and 24.");

  console.log(`\nTest sessions (${flag("execute") ? "EXECUTE" : "dry run — nothing is written, no connection is made"})`);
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
    const pre = await preflightReadOnly(pool, { maxRealEmployees: Number(arg("max-real-employees") ?? 50) });
    if (!pre.syntheticEmployees) throw new GuardError("No synthetic employees found. Run loadtest:generate first.");

    const expiresAt = new Date(Date.now() + hours * 3_600_000);
    const result: Record<string, { token: string; employeeId: string; email: string }[]> = {};
    for (const role of ROLES) {
      const want = perRole[role] ?? 0;
      if (!want) continue;
      const { rows } = await pool.query<{ user_id: string; employee_id: string; email: string }>(
        `select u.id as user_id, e.id as employee_id, u.email
           from users u join employees e on e.user_id = u.id join roles r on r.id = u.role_id
          where r.key = $1 and u.email like $2 and u.status = 'active'
          order by e.employee_code limit $3`,
        [role, `%@${TEST_EMAIL_DOMAIN}`, want],
      );
      if (rows.length < want) console.warn(`  ! only ${rows.length} synthetic ${role} accounts exist (asked for ${want})`);
      const list = rows.map((r) => ({ ...r, token: randomBytes(32).toString("base64url") }));
      if (list.length) {
        // One statement per role; 5 parameters per row stays far below Postgres's limit at ≤ 2,000 rows.
        const values = list.map((_, i) => `($${i * 5 + 1}, $${i * 5 + 2}, $${i * 5 + 3}, true, $${i * 5 + 4}, $${i * 5 + 5})`).join(", ");
        await pool.query(
          `insert into sessions (id, user_id, expires_at, remember, user_agent, ip_address) values ${values}`,
          list.flatMap((s) => [createHash("sha256").update(s.token).digest("hex"), s.user_id, expiresAt, "k6-loadtest (synthetic session)", "127.0.0.1"]),
        );
      }
      result[role] = list.map((s) => ({ token: s.token, employeeId: s.employee_id, email: s.email }));
      console.log(`  ✓ ${role}: ${list.length}`);
    }

    // Sample ids for detail pages (employee profiles, tasks, projects).
    const sample = async (sql: string, params: unknown[]) => (await pool.query<{ id: string }>(sql, params)).rows.map((r) => r.id);
    const samples = {
      employeeIds: await sample(`select id from employees where official_email like $1 order by random() limit 200`, [`%@${TEST_EMAIL_DOMAIN}`]),
      taskIds: await sample(`select id from tasks where title like $1 order by random() limit 200`, [`${TITLE_PREFIX}%`]),
      projectIds: await sample(`select id from projects where code like 'LT-%' order by random() limit 50`, []),
    };

    writeFileSync(out, JSON.stringify({ cookieName: "midis_crm_session", createdAt: new Date().toISOString(), expiresAt: expiresAt.toISOString(), roles: result, samples }, null, 2), { mode: 0o600 });
    console.log(`\nWrote ${out}. It contains session tokens for the test database: keep it private and delete it after testing.\n`);
  } finally {
    await pool.end();
  }
});
