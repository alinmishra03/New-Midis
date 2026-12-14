/**
 * Starts the CRM locally for load testing, only after every safety check:
 *
 *   npm run loadtest:build -- --confirm-db=<database name>
 *   npm run loadtest:serve -- --confirm-db=<database name>
 *
 *  1. No email key, Blob token, cron secret or Vercel variables in the shell,
 *     and no .env* file in the repository root (server-env.ts).
 *  2. The connection string (from LOADTEST_DATABASE_URL_FILE) passes every
 *     guard check, and the sentinel proves it is the test database. This is a
 *     read-only connection, closed before the server starts. The same read-only
 *     transaction refuses if any public table has a trigger, rewrite rule,
 *     row-level security, partitioning/inheritance or publication, or if any
 *     logical replication slot exists (guard.ts verifyServerDatabase).
 *  3. The build in .next carries a load-test build marker that matches it and
 *     this test database (server-env.ts assertBuildMarker); a BUILD_ID alone,
 *     e.g. from `npm run build`, is refused.
 *  4. `next start` runs with an allow-listed environment: DATABASE_URL is the
 *     verified string, MIDIS_LOADTEST=1 (email is never sent), no
 *     RESEND_API_KEY / BLOB_READ_WRITE_TOKEN / CRON_SECRET, telemetry off,
 *     bound to 127.0.0.1:3000 only.
 *
 * The connection string is passed to the child process's environment only; it
 * is never printed or written anywhere.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { GuardError, REPO_ROOT, checkTarget, main, openPool, verifyServerDatabase } from "./guard";
import { LOCAL_ORIGIN, LOCAL_PORT, assertBuildMarker, serverEnv, serverProblems } from "./server-env";

main(async () => {
  const problems = serverProblems();
  if (problems.length) throw new GuardError(`\n  - ${problems.join("\n  - ")}`);

  const target = checkTarget();
  const pool = openPool(target);
  try {
    // Read-only: sentinel + no trigger/rule/RLS/partition/publication on any public table + no logical slot.
    await verifyServerDatabase(pool, target);
  } finally {
    await pool.end();
  }
  console.log(`\n  ✓ sentinel verified: database "${target.database}" is the prepared test database; no hidden behaviour or logical slots`);
  if (!target.pooled) console.log("  ! not the pooled (-pooler) endpoint; use it for tests above 25 virtual users.");

  const nextBin = path.join(REPO_ROOT, "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(nextBin)) throw new GuardError("next isn't installed in this repository (node_modules/next).");
  // A .next/BUILD_ID alone never authorises start-up: the build must carry a matching load-test marker.
  assertBuildMarker(target);
  console.log("  ✓ the build in .next is the guarded load-test build for this test database");

  console.log(`  ✓ starting the CRM at ${LOCAL_ORIGIN} with email, Blob storage and the cron route disabled (Ctrl+C to stop)\n`);
  // stdin detached (not a TTY): no interactive prompt (e.g. Next.js's upgrade menu) can appear. Ctrl+C still stops it.
  const child = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(LOCAL_PORT)], { cwd: REPO_ROOT, env: serverEnv(target.serverUrl), stdio: ["ignore", "inherit", "inherit"] });
  const stop = () => child.kill();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  if (code) process.exitCode = code;
});
