/**
 * Prints the SHA-256 fingerprint of a database host's canonical form (Neon's
 * "-pooler" suffix removed, so the pooled and direct hosts of one endpoint give
 * the same value). It never connects to anything and never prints the
 * connection string.
 *
 *   npm run loadtest:fingerprint                         # host from the file in LOADTEST_DATABASE_URL_FILE
 *   npm run loadtest:fingerprint -- --host=<hostname>    # e.g. the production host from the Neon console, for the deny list
 *
 * A fingerprint is a FILTER that stops scripts before they send credentials to
 * an unexpected host. It is not proof that a database is the test database:
 * the scripts only trust the sentinel (loadtest.sentinel), checked after
 * connecting.
 */
import { GuardError, arg, canonicalHost, hostFingerprint, main, parseDbUrl, readDatabaseUrl } from "./guard";

main(async () => {
  const host = arg("host");
  if (host) {
    const h = host.trim().toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(h)) throw new GuardError("--host must be a bare hostname (no scheme, user, port or path).");
    console.log(`\ncanonical host   : ${canonicalHost(h)}${canonicalHost(h) !== h ? " (\"-pooler\" removed)" : ""}`);
    console.log(`host fingerprint : ${hostFingerprint(h)}\n`);
    return;
  }
  const t = parseDbUrl(readDatabaseUrl());
  console.log(`\nhost fingerprint : ${t.hostFingerprint}   (same for the pooled and direct host)`);
  console.log(`database name    : ${t.database}`);
  console.log(`pooled endpoint  : ${t.pooled ? "yes" : "no (use the -pooler host for load tests)"}`);
  console.log("\nThis is a filter, not proof. Check in the Neon console that this endpoint belongs to midis-crm-test before using it;");
  console.log("the scripts additionally require the sentinel (see loadtest/README.md).\n");
});
