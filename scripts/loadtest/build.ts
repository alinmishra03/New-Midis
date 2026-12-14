/**
 * The only build `loadtest:serve` accepts:
 *
 *   npm run loadtest:build -- --confirm-db=<database name>
 *
 *  1. Same checks as serve: no email key, Blob token, cron secret or Vercel
 *     variables in the shell, and NO .env* file in the repository root
 *     (server-env.ts); every guard check on the connection string; the
 *     sentinel verified over a read-only connection (closed before building).
 *  2. Deletes ONLY the previous load-test build marker (.next/loadtest-build.json);
 *     nothing else is deleted or changed by this script. `next build` itself
 *     replaces the build output in .next, as it always does.
 *  3. Runs `next build` with the same allow-listed environment as the server
 *     (no secrets from the shell, MIDIS_LOADTEST=1, telemetry off, DATABASE_URL
 *     = the verified sslmode=verify-full string), with stdin detached so no
 *     interactive prompt can appear. NOTE: next.config.ts sets
 *     experimental.agentUpgrade = "security". During `next build` that upgrade
 *     check returns before any network request unless Next.js detects an AI
 *     agent (env vars such as AI_AGENT / CLAUDECODE / CURSOR_* / CODEX_*, none of
 *     which the allow-listed env passes, or a file at /opt/.devin). If one were
 *     detected, it would query registry.npmjs.org and might fail the build, in
 *     which case no marker is written. No secrets are sent either way.
 *  4. Only if `next build` exits 0 and the .env* check still passes: writes the
 *     marker, bound to this build (BUILD_ID, its modification time, manifest
 *     hashes) and to this test database (host fingerprint, database, sentinel).
 *
 * The existing build in .next (made by `npm run build` while .env.local was in
 * the repository) has no marker, so serve refuses it until this has run.
 */
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { GuardError, REPO_ROOT, checkTarget, main, openPool, verifySentinel } from "./guard";
import { BUILD_MARKER, serverEnv, serverProblems, writeBuildMarker } from "./server-env";

main(async () => {
  const problems = serverProblems();
  if (problems.length) throw new GuardError(`\n  - ${problems.join("\n  - ")}`);

  const target = checkTarget();
  const pool = openPool(target);
  try {
    await verifySentinel(pool, target);
  } finally {
    await pool.end();
  }
  console.log(`\n  ✓ sentinel verified: database "${target.database}" is the prepared test database`);

  const nextBin = path.join(REPO_ROOT, "node_modules", "next", "dist", "bin", "next");
  if (!existsSync(nextBin)) throw new GuardError("next isn't installed in this repository (node_modules/next).");

  // A previous marker must never survive into a new (possibly failed) build.
  rmSync(BUILD_MARKER, { force: true });

  console.log("  ✓ building with the allow-listed environment (this takes a while)\n");
  // stdin is NOT a terminal: next.config.ts sets experimental.agentUpgrade = "security", and Next.js only shows
  // its interactive upgrade menu (whose "update" runs `next upgrade`) when stdin AND stdout are TTYs
  // (node_modules/next/dist/lib/upgrade/nudge.js canPromptForUpgrade). Output still goes to this terminal.
  const child = spawn(process.execPath, [nextBin, "build"], { cwd: REPO_ROOT, env: serverEnv(target.serverUrl), stdio: ["ignore", "inherit", "inherit"] });
  const stop = () => child.kill();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  if (code !== 0) throw new GuardError(`next build failed (exit ${code}). No load-test build marker was written; serve will refuse.`);

  const after = serverProblems();
  if (after.length) throw new GuardError(`The environment changed during the build; no marker written:\n  - ${after.join("\n  - ")}`);
  const marker = writeBuildMarker(target);
  console.log(`\n  ✓ load-test build marker written for build ${marker.build.buildId}. Start the CRM with: npm run loadtest:serve -- --confirm-db=${target.database}\n`);
});
