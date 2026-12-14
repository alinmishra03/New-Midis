/**
 * Check-only version of `loadtest:serve`: runs the same environment and
 * connection-string checks, without connecting and without starting anything.
 *
 *   npm run loadtest:preflight
 *
 * It is informational. The CRM must be started with `npm run loadtest:serve`,
 * which repeats these checks, verifies the sentinel, and gives the server an
 * allow-listed environment (no email key, no Blob token, no cron secret). Don't
 * start the CRM for load testing with plain `npm start`.
 */
import { GuardError, checkTarget, main } from "./guard";
import { serverProblems } from "./server-env";

main(async () => {
  const problems = serverProblems();
  if (problems.length) throw new GuardError(`\n  - ${problems.join("\n  - ")}`);
  console.log("  ✓ shell: no email key, Blob token, cron secret or Vercel variables; no .env* file in the repository root");
  const t = checkTarget({ requireConfirm: false });
  console.log(`  ✓ connection string file: private, one Neon host, sslmode set, allowed fingerprint, not on the deny list (database "${t.database}", pooled: ${t.pooled ? "yes" : "no"})`);
  console.log("\nPreflight passed (nothing was connected). The sentinel is checked by loadtest:serve and the data scripts.");
  console.log("Next: npm run loadtest:build -- --confirm-db=<database name>, then npm run loadtest:serve -- --confirm-db=<database name> (never plain npm run build / npm start)\n");
});
