/**
 * Safety checks shared by every load-test script that touches a database.
 *
 * A script may only connect when ALL of these hold:
 *
 *  1. The connection string comes from LOADTEST_DATABASE_URL, never from
 *     DATABASE_URL, POSTGRES_URL or any variable the app itself reads.
 *  2. It is not running on Vercel (VERCEL / VERCEL_ENV must be unset).
 *  3. The database host's SHA-256 fingerprint equals
 *     LOADTEST_DB_HOST_SHA256, the fingerprint of the test database
 *     (midis-crm-test), worked out once with `fingerprint` and checked by a
 *     person.
 *  4. The fingerprint is NOT in LOADTEST_DENY_HOST_SHA256 (put the
 *     production database's fingerprint there).
 *  5. --confirm-db=<database name> matches the database name in the URL.
 *
 * Writing scripts also run a read-only preflight (preflightReadOnly) and stop
 * if the database looks like it holds real staff.
 *
 * Nothing here prints a connection string, password or token. Only host
 * fingerprints are shown.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { Pool } from "pg";

export const TEST_EMAIL_DOMAIN = "example.test";
export const CODE_PREFIX = "LT-";
export const TITLE_PREFIX = "[LT] ";

export class GuardError extends Error {}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

export function parseDbUrl(raw: string | undefined) {
  if (!raw?.trim()) throw new GuardError("LOADTEST_DATABASE_URL is not set. (DATABASE_URL is deliberately ignored by load-test scripts.)");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new GuardError("LOADTEST_DATABASE_URL is not a valid connection URL.");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new GuardError("LOADTEST_DATABASE_URL must be a postgres:// URL.");
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  return { url: raw.trim(), host: u.hostname.toLowerCase(), hostFingerprint: sha256(u.hostname.toLowerCase()), database, pooled: /-pooler\./.test(u.hostname) };
}

/** Checks 1–5. Returns the parsed target or throws GuardError. Doesn't connect. */
export function checkTarget() {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new GuardError("Refusing to run on Vercel. Load-test scripts run only on a local machine.");
  const target = parseDbUrl(process.env.LOADTEST_DATABASE_URL);

  const expected = process.env.LOADTEST_DB_HOST_SHA256?.trim().toLowerCase();
  if (!expected) throw new GuardError("LOADTEST_DB_HOST_SHA256 is not set. Run the `fingerprint` command, confirm it is the midis-crm-test host, then set it.");
  if (expected !== target.hostFingerprint) throw new GuardError("The database host does not match LOADTEST_DB_HOST_SHA256. Refusing to connect.");

  const deny = (process.env.LOADTEST_DENY_HOST_SHA256 ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (deny.includes(target.hostFingerprint)) throw new GuardError("This host is on the deny list (production). Refusing to connect.");
  if (!deny.length) throw new GuardError("LOADTEST_DENY_HOST_SHA256 is not set. Add the production database host's fingerprint so it can never be used by mistake.");

  const confirm = arg("confirm-db");
  if (confirm !== target.database) throw new GuardError(`Pass --confirm-db=<database name> to confirm the target database. (The URL names a database; it must be typed exactly.)`);

  return target;
}

/** A small pool for scripts; never shared with the app's own client. */
export function openPool(target: ReturnType<typeof parseDbUrl>) {
  return new Pool({ connectionString: target.url, max: 2, idleTimeoutMillis: 5_000, application_name: "midis-loadtest-script" });
}

/**
 * Read-only checks before any write: the schema is the CRM's, and the database
 * doesn't look like production (few real, non-synthetic employees).
 */
export async function preflightReadOnly(pool: Pool, opts: { maxRealEmployees: number }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const tables = await client.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = any($1)`,
      [["employees", "users", "roles", "sessions", "attendance_records", "leave_requests", "wfh_requests", "projects", "tasks", "leave_types", "company_settings"]],
    );
    if (tables.rows[0]!.n !== 11) throw new GuardError("This database doesn't have the CRM schema (missing tables). Refusing to continue.");
    const real = await client.query<{ n: number }>(`select count(*)::int as n from employees where official_email not like $1`, [`%@${TEST_EMAIL_DOMAIN}`]);
    const synthetic = await client.query<{ n: number }>(`select count(*)::int as n from employees where official_email like $1`, [`%@${TEST_EMAIL_DOMAIN}`]);
    const roles = await client.query<{ key: string; id: string }>(`select key, id from roles`);
    const leaveTypes = await client.query<{ id: string; name: string }>(`select id, name from leave_types where is_active order by name`).catch(() => ({ rows: [] as { id: string; name: string }[] }));
    await client.query("COMMIT");
    const realCount = real.rows[0]!.n;
    if (realCount > opts.maxRealEmployees) {
      throw new GuardError(`This database holds ${realCount} non-synthetic employees (more than --max-real-employees=${opts.maxRealEmployees}). It may be production. Refusing to write.`);
    }
    return { realEmployees: realCount, syntheticEmployees: synthetic.rows[0]!.n, roles: Object.fromEntries(roles.rows.map((r) => [r.key, r.id])), leaveTypes: leaveTypes.rows };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Output files hold session tokens: refuse to write them inside the repository. */
export function assertOutsideRepo(file: string) {
  const repo = path.resolve(__dirname, "..", "..");
  const abs = path.resolve(file);
  if (abs === repo || abs.startsWith(repo + path.sep)) throw new GuardError(`--out must be outside the repository (${repo}). It will contain session tokens for the test database.`);
  return abs;
}

/** Runs a script body and prints guard failures as a plain message (exit code 2). */
export async function main(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof GuardError) {
      console.error(`\nSTOPPED (safety check): ${e.message}\n`);
      process.exit(2);
    }
    console.error(e instanceof Error ? `\nFailed: ${e.message}\n` : e);
    process.exit(1);
  }
}
