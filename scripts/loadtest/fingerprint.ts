/**
 * Prints the SHA-256 fingerprint of a database host, so the guard variables
 * can be set without ever writing the host or password into a file or chat.
 * It never connects to anything.
 *
 *   npm run loadtest:fingerprint                         # uses LOADTEST_DATABASE_URL
 *   npm run loadtest:fingerprint -- --host=<hostname>    # e.g. the production host from the Neon console, for the deny list
 */
import { GuardError, arg, main, parseDbUrl, sha256 } from "./guard";

main(async () => {
  const host = arg("host");
  if (host) {
    console.log(`\nhost fingerprint: ${sha256(host.trim().toLowerCase())}\n`);
    return;
  }
  if (!process.env.LOADTEST_DATABASE_URL) throw new GuardError("Set LOADTEST_DATABASE_URL, or pass --host=<hostname>.");
  const t = parseDbUrl(process.env.LOADTEST_DATABASE_URL);
  console.log(`\nhost fingerprint : ${t.hostFingerprint}`);
  console.log(`database name    : ${t.database}`);
  console.log(`pooled endpoint  : ${t.pooled ? "yes" : "no (use the -pooler host for load tests)"}`);
  console.log("\nCheck in the Neon console that this host belongs to midis-crm-test, then set LOADTEST_DB_HOST_SHA256 to the fingerprint above.\n");
});
