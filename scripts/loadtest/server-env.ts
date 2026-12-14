/**
 * The environment for a CRM server started for load testing (serve.ts), and
 * the checks behind it (also used by local-preflight.ts).
 *
 * The server's environment is built from an ALLOW-list, not by removing
 * variables: only OS basics plus the values set here reach `next start`. So
 * RESEND_API_KEY, BLOB_READ_WRITE_TOKEN, CRON_SECRET and any other secret in the
 * shell never reach it.
 *
 * Next.js would still load .env files from the repository root on `next build`
 * and `next start`, and its parser accepts more syntax than a simple scan
 * (e.g. `NAME: value`). So no file is parsed at all: the checks FAIL while any
 * `.env*` file exists in the repository root (they must be moved out of the
 * repository for the test). Only file names are reported; contents are never read.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { GuardError, REPO_ROOT, type Target, sha256 } from "./guard";

/* ------------------------------------------------------------ build marker */

/** Written by `loadtest:build` after a guarded build succeeds; required by `loadtest:serve`. */
export const NEXT_DIR = path.join(REPO_ROOT, ".next");
export const BUILD_MARKER = path.join(NEXT_DIR, "loadtest-build.json");
/** Build outputs the marker is bound to (BUILD_ID is required; the others are hashed when present). */
const BOUND_FILES = ["BUILD_ID", "required-server-files.json", "routes-manifest.json", "prerender-manifest.json", "build-manifest.json"];
const MARKER_VERSION = 1;

type BuildFingerprint = { buildId: string; buildIdMtimeMs: number; files: Record<string, string> };
type BuildMarker = { version: number; createdAt: string; nextVersion: string; hostFingerprint: string; database: string; sentinelId: string; build: BuildFingerprint };

const nextVersion = () => String((JSON.parse(readFileSync(path.join(REPO_ROOT, "node_modules", "next", "package.json"), "utf8")) as { version?: unknown }).version ?? "");

/** Identifies the build currently in .next: its BUILD_ID, that file's modification time, and hashes of the main manifests. */
function buildFingerprint(): BuildFingerprint {
  if (!existsSync(NEXT_DIR) || lstatSync(NEXT_DIR).isSymbolicLink()) throw new GuardError(".next is missing or is a link.");
  const idPath = path.join(NEXT_DIR, "BUILD_ID");
  if (!existsSync(idPath) || !lstatSync(idPath).isFile()) throw new GuardError("No .next/BUILD_ID: there is no completed build.");
  const files: Record<string, string> = {};
  for (const f of BOUND_FILES) {
    const p = path.join(NEXT_DIR, f);
    if (existsSync(p) && lstatSync(p).isFile()) files[f] = sha256(readFileSync(p).toString("binary"));
  }
  return { buildId: readFileSync(idPath, "utf8").trim(), buildIdMtimeMs: Math.trunc(lstatSync(idPath).mtimeMs), files };
}

/** Writes the marker for the build now in .next. Only called by build.ts after `next build` exited 0. */
export function writeBuildMarker(target: Target) {
  const marker: BuildMarker = {
    version: MARKER_VERSION,
    createdAt: new Date().toISOString(),
    nextVersion: nextVersion(),
    hostFingerprint: target.hostFingerprint,
    database: target.database,
    sentinelId: target.sentinelId,
    build: buildFingerprint(),
  };
  writeFileSync(BUILD_MARKER, JSON.stringify(marker, null, 2), { flag: "wx" });
  return marker;
}

/**
 * Refuses unless .next holds a build made by `loadtest:build` for THIS test
 * database: the marker must exist, be readable, name the same host, database
 * and sentinel, the same Next.js version, and match the current BUILD_ID, its
 * modification time and every manifest hash it recorded. An existing build
 * without a marker (e.g. one made with `npm run build` while .env.local was
 * present) is never accepted, and any later rebuild invalidates the marker.
 */
export function assertBuildMarker(target: Target) {
  if (!existsSync(BUILD_MARKER)) throw new GuardError("No load-test build marker. The build in .next wasn't made by `npm run loadtest:build` (an ordinary build is never trusted). Run `npm run loadtest:build -- --confirm-db=<name>` first.");
  let m: BuildMarker;
  try {
    m = JSON.parse(readFileSync(BUILD_MARKER, "utf8")) as BuildMarker;
  } catch {
    throw new GuardError("The load-test build marker is unreadable. Run `npm run loadtest:build` again.");
  }
  const now = buildFingerprint();
  const problems: string[] = [];
  if (m.version !== MARKER_VERSION) problems.push("marker version differs");
  if (m.hostFingerprint !== target.hostFingerprint || m.database !== target.database || m.sentinelId !== target.sentinelId) problems.push("it was built for a different test database");
  if (m.nextVersion !== nextVersion()) problems.push("Next.js version changed since the build");
  if (!m.build || m.build.buildId !== now.buildId || m.build.buildIdMtimeMs !== now.buildIdMtimeMs) problems.push("BUILD_ID differs (the app was rebuilt since)");
  const recorded = m.build?.files ?? {};
  for (const f of new Set([...Object.keys(recorded), ...Object.keys(now.files)])) if (recorded[f] !== now.files[f]) problems.push(`${f} differs`);
  if (!recorded.BUILD_ID) problems.push("marker doesn't cover BUILD_ID");
  if (problems.length) throw new GuardError(`The build in .next isn't the guarded load-test build (${problems.join("; ")}). Run \`npm run loadtest:build -- --confirm-db=<name>\` again.`);
}
/** OS variables a Node/Next process needs on Windows and elsewhere. Compared case-insensitively. */
const PASS_THROUGH = ["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "HOMEDRIVE", "HOMEPATH", "HOME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "LANG", "TZ"];

export const LOCAL_PORT = 3000;
export const LOCAL_ORIGIN = `http://127.0.0.1:${LOCAL_PORT}`;

/** Problems that make starting a load-test server unsafe. Empty = fine. */
export function serverProblems(): string[] {
  const problems: string[] = [];
  if (process.env.VERCEL || process.env.VERCEL_ENV) problems.push("VERCEL / VERCEL_ENV is set: this must be a local run.");
  if (process.env.RESEND_API_KEY) problems.push("RESEND_API_KEY is set in this shell. Remove it (Remove-Item Env:RESEND_API_KEY); load testing refuses to start while an email key is present.");
  if (process.env.BLOB_READ_WRITE_TOKEN) problems.push("BLOB_READ_WRITE_TOKEN is set in this shell. Remove it (Remove-Item Env:BLOB_READ_WRITE_TOKEN).");
  if (process.env.CRON_SECRET) problems.push("CRON_SECRET is set in this shell. Remove it (Remove-Item Env:CRON_SECRET) so the scheduled-job route stays closed.");
  const pool = process.env.DATABASE_POOL_MAX;
  if (pool !== undefined && !(Number.isInteger(Number(pool)) && Number(pool) >= 1 && Number(pool) <= 20)) problems.push("DATABASE_POOL_MAX must be a whole number from 1 to 20.");
  // Any .env* entry in the repository root (file, link or folder; any case): Next.js might load it.
  // Only *.example templates are exempt: Next.js never loads them.
  const envFiles = readdirSync(REPO_ROOT).filter((name) => /^\.env/i.test(name) && !/\.example$/i.test(name));
  if (envFiles.length)
    problems.push(`${envFiles.join(", ")} exist in the repository root. Next.js loads .env files on \`next build\` and \`next start\`, so move them OUT of the repository (not just rename) for the test, and move them back afterwards.`);
  return problems;
}

/** The complete environment for the load-test server. */
export function serverEnv(databaseUrl: string): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS_THROUGH.includes(k.toUpperCase())) env[k] = v;
  if (process.env.DATABASE_POOL_MAX) env.DATABASE_POOL_MAX = process.env.DATABASE_POOL_MAX;
  env.NODE_ENV = "production";
  env.DATABASE_URL = databaseUrl;
  // Read by src/crm/lib/email.ts: no email is sent, whatever else is configured.
  env.MIDIS_LOADTEST = "1";
  env.CRM_BASE_URL = LOCAL_ORIGIN;
  env.NEXT_TELEMETRY_DISABLED = "1";
  return env as NodeJS.ProcessEnv;
}
