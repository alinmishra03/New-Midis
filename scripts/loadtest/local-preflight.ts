/**
 * Run in the SAME shell, just before `npm run build && npm start`, when the
 * CRM is started locally for load testing. Read-only; connects to nothing.
 *
 *   npm run loadtest:preflight
 *
 * Checks that the local server would:
 *   - use the test database (DATABASE_URL's host = LOADTEST_DB_HOST_SHA256, not on the deny list);
 *   - send no email (RESEND_API_KEY unset: the app then skips email safely);
 *   - not use Blob storage (BLOB_READ_WRITE_TOKEN unset);
 *   - not run as a Vercel deployment.
 * It also warns if a local .env file defines any of these, because Next.js
 * loads those files on `npm start` as well.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { GuardError, main, parseDbUrl } from "./guard";

main(async () => {
  const problems: string[] = [];
  const ok = (m: string) => console.log(`  ✓ ${m}`);

  if (process.env.VERCEL || process.env.VERCEL_ENV) problems.push("VERCEL / VERCEL_ENV is set: this must be a local run.");
  else ok("not running as a Vercel deployment");

  const app = parseDbUrl(process.env.DATABASE_URL);
  const expected = process.env.LOADTEST_DB_HOST_SHA256?.trim().toLowerCase();
  const deny = (process.env.LOADTEST_DENY_HOST_SHA256 ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!expected) problems.push("LOADTEST_DB_HOST_SHA256 is not set.");
  else if (app.hostFingerprint !== expected) problems.push("DATABASE_URL does not point at the test database (fingerprint mismatch).");
  else ok(`DATABASE_URL points at the test database "${app.database}"`);
  if (!deny.length) problems.push("LOADTEST_DENY_HOST_SHA256 (production host fingerprint) is not set.");
  else if (deny.includes(app.hostFingerprint)) problems.push("DATABASE_URL is the PRODUCTION database.");
  else ok("DATABASE_URL is not on the production deny list");
  if (!app.pooled) console.log("  ! DATABASE_URL is not the pooled (-pooler) endpoint; use it for tests above 25 virtual users.");

  if (process.env.RESEND_API_KEY) problems.push("RESEND_API_KEY is set: emails would be sent. Unset it for load testing.");
  else ok("no email will be sent (RESEND_API_KEY unset)");
  if (process.env.BLOB_READ_WRITE_TOKEN) problems.push("BLOB_READ_WRITE_TOKEN is set: unset it so no files reach Blob storage.");
  else ok("Blob storage not configured");

  // Next.js also reads these files on `next start`.
  const root = path.resolve(__dirname, "..", "..");
  for (const f of [".env", ".env.local", ".env.production", ".env.production.local"]) {
    const p = path.join(root, f);
    if (!existsSync(p)) continue;
    const names = readFileSync(p, "utf8").split(/\r?\n/).map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1]).filter(Boolean);
    const risky = names.filter((n) => ["DATABASE_URL", "POSTGRES_URL", "RESEND_API_KEY", "BLOB_READ_WRITE_TOKEN", "CRON_SECRET"].includes(n!));
    if (risky.length) problems.push(`${f} defines ${risky.join(", ")}. Next.js loads it on \`npm start\` for any variable this shell leaves unset (e.g. an email key), so remove those entries for the test.`);
  }

  if (problems.length) throw new GuardError(`\n  - ${problems.join("\n  - ")}`);
  console.log("\nLocal preflight passed. Start the CRM in this shell: npm run build && npm start\n");
});
