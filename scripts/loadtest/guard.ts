/**
 * Safety checks shared by every load-test script that touches a database.
 *
 * Layers, in order. Each must pass before the next runs:
 *
 *  A. Environment (no connection yet):
 *     - not on Vercel; RESEND_API_KEY and BLOB_READ_WRITE_TOKEN unset (fail closed);
 *     - no libpq PG* variables (they can redirect a connection);
 *     - LOADTEST_DATABASE_URL is refused: the connection string is read only from
 *       the file named by LOADTEST_DATABASE_URL_FILE, kept outside the repository
 *       and OneDrive (on Windows: inside %LOCALAPPDATA%\midis-loadtest), so the
 *       password never appears in a shell command or PowerShell history.
 *  B. Connection string (no connection yet):
 *     - exactly one Neon host (ep-….neon.tech), port 5432 or none, one database,
 *       user and password present;
 *     - sslmode is REQUIRED (require|verify-full); the only other parameter
 *       allowed is channel_binding=require; anything else, or a repeat, is refused;
 *     - pg is given explicit host/port/database/user/password fields, never the
 *       raw string, so nothing in it can be reinterpreted; TLS is always verified
 *       (channel binding is only PREFERRED: see Target.channelBinding). The CRM server gets a URL rebuilt from
 *       the validated parts with sslmode=verify-full (Target.serverUrl).
 *  Windows secret files: directly in <known LocalApplicationData>\midis-loadtest,
 *  whose ACL (and each file's) is READ AND ENFORCED via PowerShell Get-Acl
 *  (only the current user, SYSTEM, Administrators); any failure refuses.
 *  C. Host filter (no connection yet). It is a filter, NOT proof of identity:
 *     - the host is reduced to its canonical form (Neon's "-pooler" suffix
 *       removed), so the pooled and direct hosts of one endpoint share one
 *       fingerprint;
 *     - it must equal LOADTEST_DB_HOST_SHA256, and must not be in
 *       LOADTEST_DENY_HOST_SHA256 (required, non-empty);
 *     - --confirm-db=<database name> must match the URL.
 *  D. Sentinel (after connecting; this is the identity proof):
 *     - loadtest.sentinel holds exactly one row whose instance_id equals
 *       LOADTEST_SENTINEL_ID, whose label is "midis-crm-test", whose
 *       database_name equals current_database() and whose host_sha256 equals the
 *       canonical host fingerprint. Production has no such table, and copying
 *       a connection string can't create one. The sentinel is created by hand,
 *       once, with separate approval (loadtest/README.md); no script creates or
 *       changes it.
 *     - Writing scripts check it again inside every write transaction.
 *
 * Nothing here prints a connection string, password or token.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { Pool, type PoolClient } from "pg";

export const TEST_EMAIL_DOMAIN = "example.test";
export const SENTINEL_LABEL = "midis-crm-test";
export const RUN_ID_RE = /^[0-9a-f]{10}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
// ep-<name>[-pooler].<region…>.neon.tech, letters, digits and hyphens only: no commas, sockets, IPs or ports.
const NEON_HOST_RE = /^ep-[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9-]+(?:\.[a-z0-9-]+)*\.neon\.tech$/;

export const REPO_ROOT = path.resolve(__dirname, "..", "..");

export class GuardError extends Error {}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function arg(name: string): string | undefined {
  const hits = process.argv.filter((a) => a.startsWith(`--${name}=`));
  if (hits.length > 1) throw new GuardError(`--${name} was given more than once.`);
  return hits[0]?.slice(name.length + 3);
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

/** Markers that tie every generated row to its run. */
export function markers(runId: string) {
  if (!RUN_ID_RE.test(runId)) throw new GuardError("Run IDs are 10 lowercase hex characters.");
  return {
    email: (n: number) => `lt.${runId}.${String(n).padStart(5, "0")}@${TEST_EMAIL_DOMAIN}`,
    emailLike: `lt.${runId}.%@${TEST_EMAIL_DOMAIN}`,
    codePrefix: `LT-${runId}-`,
    titlePrefix: `[LT ${runId}] `,
  };
}

/** Rows of `table` owned by the run passed as $1 (uuid-keyed tables only). */
export const OWNED = (table: string) => `(select row_id::uuid from loadtest.owned_rows where run_id = $1 and table_name = '${table}')`;

/* ------------------------------------------------------------ A. environment */

export function checkEnvironment() {
  if (process.env.VERCEL || process.env.VERCEL_ENV) throw new GuardError("Refusing to run on Vercel. Load-test scripts run only on a local machine.");
  if (process.env.RESEND_API_KEY) throw new GuardError("RESEND_API_KEY is set in this shell. Load-test scripts refuse to run while an email key is present. Remove it (Remove-Item Env:RESEND_API_KEY) and try again.");
  if (process.env.BLOB_READ_WRITE_TOKEN) throw new GuardError("BLOB_READ_WRITE_TOKEN is set in this shell. Remove it (Remove-Item Env:BLOB_READ_WRITE_TOKEN) and try again.");
  if (process.env.LOADTEST_DATABASE_URL)
    throw new GuardError("LOADTEST_DATABASE_URL is no longer read: a connection string in a shell variable usually got there by being typed or pasted into a command. Put it in a file (see loadtest/README.md), set LOADTEST_DATABASE_URL_FILE, and remove the variable (Remove-Item Env:LOADTEST_DATABASE_URL).");
  const pg = Object.keys(process.env).filter((k) => /^PG[A-Z_]+$/i.test(k));
  if (pg.length) throw new GuardError(`libpq variables are set (${pg.join(", ")}). They can change where a connection goes; remove them for load testing.`);
}

/* ------------------------------------------------------------ private files */

const caseless = process.platform === "win32";
const norm = (p: string) => (caseless ? p.toLowerCase() : p);
function isInside(child: string, parent: string) {
  const c = norm(path.resolve(child));
  const p = norm(path.resolve(parent));
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}
function realOrSelf(p: string) {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** Name of the private folder under %LOCALAPPDATA% that must hold secret files on Windows. */
export const PRIVATE_DIR_NAME = "midis-loadtest";

/* Well-known SIDs allowed in a private folder's ACL besides the current user. */
const SID_SYSTEM = "S-1-5-18";
const SID_ADMINISTRATORS = "S-1-5-32-544";

type WinSecurity = { user: string; owner: string; localAppData: string; rules: { sid: string; type: string }[] };

/**
 * Windows PowerShell by ABSOLUTE path under the Windows directory
 * (%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe), never by PATH
 * search (which on Windows can include the current folder, i.e. the
 * repository). The child gets a MINIMAL environment: no secrets, no PATH, and a
 * PSModulePath containing only the system module folder, so a module elsewhere
 * can't shadow Get-Acl. The script also calls Get-Acl module-qualified.
 * Refuses if the executable isn't where it must be.
 */
function trustedPowerShell() {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "";
  if (!/^[A-Za-z]:\\[^\\/:*?"<>|]+$/.test(root)) throw new GuardError("SystemRoot isn't a plain Windows directory (e.g. C:\\Windows); refusing to look for PowerShell.");
  const psHome = path.win32.join(root, "System32", "WindowsPowerShell", "v1.0");
  const exePath = path.win32.join(psHome, "powershell.exe");
  if (!existsSync(exePath) || !lstatSync(exePath).isFile()) throw new GuardError(`Windows PowerShell wasn't found at ${exePath}; can't check access rules. Refusing to continue.`);
  const pass: Record<string, string | undefined> = {
    SystemRoot: root,
    windir: root,
    // Needed for PowerShell's own start-up caches; not secrets.
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  };
  return {
    path: exePath,
    env: (target: string): NodeJS.ProcessEnv => {
      const env: Record<string, string | undefined> = { PSModulePath: path.win32.join(psHome, "Modules"), MIDIS_LT_ACL_PATH: target };
      for (const [k, v] of Object.entries(pass)) if (v) env[k] = v;
      return env as NodeJS.ProcessEnv;
    },
  };
}

/**
 * Reads, through Windows PowerShell (language-neutral SIDs, no account names):
 * the current user's SID, the known-folder path of LocalApplicationData (from
 * the shell API, not the LOCALAPPDATA variable), and the owner and access rules
 * of `target`. The path is passed in an environment variable, never in the
 * command text. Any failure → GuardError (fail closed).
 */
function windowsSecurity(target: string): WinSecurity {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$acl = Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $env:MIDIS_LT_ACL_PATH",
    "$sidType = [System.Security.Principal.SecurityIdentifier]",
    "$rules = @($acl.GetAccessRules($true, $true, $sidType) | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Value; type = [string]$_.AccessControlType } })",
    "[pscustomobject]@{ user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; owner = $acl.GetOwner($sidType).Value; localAppData = [Environment]::GetFolderPath('LocalApplicationData'); rules = $rules } | ConvertTo-Json -Depth 4 -Compress",
  ].join("; ");
  const exe = trustedPowerShell();
  let out: string;
  try {
    out = execFileSync(exe.path, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      env: exe.env(target),
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new GuardError(`Couldn't read the Windows access rules of ${target}, so it can't be shown to be private. Refusing to continue.`);
  }
  let parsed: { user?: unknown; owner?: unknown; localAppData?: unknown; rules?: unknown };
  try {
    parsed = JSON.parse(out.trim());
  } catch {
    throw new GuardError(`Couldn't parse the Windows access rules of ${target}. Refusing to continue.`);
  }
  const rawRules = Array.isArray(parsed.rules) ? parsed.rules : parsed.rules ? [parsed.rules] : [];
  const rules = rawRules.map((r) => ({ sid: String((r as { sid?: unknown }).sid ?? ""), type: String((r as { type?: unknown }).type ?? "") }));
  if (typeof parsed.user !== "string" || typeof parsed.owner !== "string" || typeof parsed.localAppData !== "string" || !parsed.user.startsWith("S-1-")) {
    throw new GuardError(`Incomplete Windows security information for ${target}. Refusing to continue.`);
  }
  return { user: parsed.user, owner: parsed.owner, localAppData: parsed.localAppData, rules };
}

/**
 * ENFORCED on Windows: `target` (the private folder, or a secret file in it) is
 * owned by the current user (or SYSTEM/Administrators), and every ALLOW rule —
 * inherited or explicit — is for the current user, SYSTEM or Administrators.
 * Any other account (Users, Authenticated Users, Everyone, another user…) with
 * any access → refused. Returns the known LocalApplicationData folder.
 */
function assertWindowsPrivate(target: string): string {
  const s = windowsSecurity(target);
  const allowed = new Set([s.user, SID_SYSTEM, SID_ADMINISTRATORS]);
  if (!allowed.has(s.owner)) throw new GuardError(`${target} is owned by another account (${s.owner}). It must be owned by you.`);
  const others = [...new Set(s.rules.filter((r) => r.type === "Allow" && !allowed.has(r.sid)).map((r) => r.sid))];
  if (others.length)
    throw new GuardError(`${target} is accessible to other accounts (${others.join(", ")}). Restrict it to your account (see loadtest/README.md, "Private files": icacls … /inheritance:r /grant:r …) and try again.`);
  return s.localAppData;
}

/**
 * The Windows private folder: exactly <known LocalApplicationData>\midis-loadtest
 * (the shell's known-folder path for the current user, which must also equal
 * LOCALAPPDATA), a real folder (not a link or junction), whose ACL passes
 * assertWindowsPrivate. Returns its real path.
 */
function windowsPrivateRoot(): string {
  const base = process.env.LOCALAPPDATA;
  if (!base) throw new GuardError("LOCALAPPDATA isn't set, so the private folder can't be located.");
  const root = path.join(base, PRIVATE_DIR_NAME);
  if (!existsSync(root)) throw new GuardError(`Create the private folder first: ${root} (see loadtest/README.md, "Private files").`);
  if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) throw new GuardError(`${root} must be a real folder, not a link or junction.`);
  const known = assertWindowsPrivate(root);
  if (norm(realOrSelf(known)) !== norm(realOrSelf(base))) throw new GuardError("LOCALAPPDATA doesn't match your profile's known LocalApplicationData folder. Refusing to continue.");
  const real = realpathSync.native(root);
  if (norm(real) !== norm(path.join(realOrSelf(known), PRIVATE_DIR_NAME))) throw new GuardError(`${root} resolves somewhere else. It must be a real folder in your profile.`);
  return real;
}

/**
 * A file that holds a secret (connection string, session tokens) must be
 * outside the repository and outside OneDrive-synced folders. On Windows it must
 * also sit DIRECTLY in %LOCALAPPDATA%\midis-loadtest, whose ACL is checked
 * (see windowsPrivateRoot). Comparison is case-insensitive on Windows, and
 * symlinks/junctions are resolved. Returns the real path.
 */
export function assertPrivateLocation(file: string, what: string): string {
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  if (!existsSync(dir)) throw new GuardError(`The folder for ${what} doesn't exist. Create it first (see loadtest/README.md, "Private files").`);
  const real = path.join(realpathSync.native(dir), path.basename(abs));
  if (process.platform === "win32") {
    const root = windowsPrivateRoot();
    if (norm(path.dirname(real)) !== norm(root)) throw new GuardError(`On Windows, ${what} must be a file directly inside ${root} (file permissions like 0o600 don't apply on Windows; the folder's access rules are checked instead).`);
  }
  const repo = realOrSelf(REPO_ROOT);
  if (isInside(abs, REPO_ROOT) || isInside(real, repo)) throw new GuardError(`${what} must be outside the repository (${REPO_ROOT}).`);
  for (const k of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const root = process.env[k];
    if (root && (isInside(abs, root) || isInside(real, realOrSelf(root)))) throw new GuardError(`${what} must not be inside a OneDrive-synced folder (${root}); use the private folder (see loadtest/README.md, "Private files").`);
  }
  if (existsSync(real) && lstatSync(real).isSymbolicLink()) throw new GuardError(`${what} must not be a symbolic link.`);
  return real;
}

/**
 * Creates a new private file; refuses to overwrite (delete the old one first).
 * Mode 0o600 restricts it on Linux/macOS only. On Windows the file is created
 * EMPTY, its own access rules are checked (it inherits the folder's), and only
 * then is the secret written; on any failure the empty file is removed.
 */
export function writePrivateFile(file: string, what: string, content: string) {
  const real = assertPrivateLocation(file, what);
  let fd: number;
  try {
    fd = openSync(real, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new GuardError(`${what} already exists (${real}). Delete it first; it is never overwritten.`);
    throw e;
  }
  try {
    if (process.platform === "win32") assertWindowsPrivate(real);
    writeSync(fd, content);
  } catch (e) {
    // Clean up without ever replacing the original error: if closing or removing fails too, say so and name the
    // file (it may hold tokens already written; they are only valid if the caller's transaction later commits,
    // which it won't, because this error propagates and the caller rolls back).
    const cleanupErrors: string[] = [];
    try {
      closeSync(fd);
    } catch (closeErr) {
      cleanupErrors.push(`close: ${closeErr instanceof Error ? closeErr.message : closeErr}`);
    }
    try {
      rmSync(real, { force: true });
    } catch (rmErr) {
      cleanupErrors.push(`remove: ${rmErr instanceof Error ? rmErr.message : rmErr}`);
    }
    if (!cleanupErrors.length) throw e;
    const note = `\n  WARNING: the partially written ${what} could NOT be cleaned up (${cleanupErrors.join("; ")}). Delete it manually: ${real}`;
    const original = e instanceof Error ? e.message : String(e);
    if (e instanceof GuardError) throw new GuardError(`${original}${note}`);
    throw new Error(`${original}${note}`);
  }
  // Content is written; if closing fails, try to remove the file and report the outcome with its path.
  try {
    closeSync(fd);
  } catch (closeErr) {
    let removedNote = "It was removed.";
    try {
      rmSync(real, { force: true });
    } catch (rmErr) {
      removedNote = `It could NOT be removed (${rmErr instanceof Error ? rmErr.message : rmErr}); delete it manually: ${real}`;
    }
    throw new Error(`Couldn't close ${what} after writing it (${closeErr instanceof Error ? closeErr.message : closeErr}). ${removedNote}`);
  }
  return real;
}

/** The connection string, read from LOADTEST_DATABASE_URL_FILE. Never printed. */
export function readDatabaseUrl(): string {
  const f = process.env.LOADTEST_DATABASE_URL_FILE;
  if (!f) throw new GuardError("LOADTEST_DATABASE_URL_FILE is not set. Save the midis-crm-test connection string in a file in the private folder (see loadtest/README.md, \"Private files\"), then set this variable to its path.");
  const real = assertPrivateLocation(f, "LOADTEST_DATABASE_URL_FILE");
  if (!existsSync(real)) throw new GuardError("The file named by LOADTEST_DATABASE_URL_FILE doesn't exist.");
  const st = lstatSync(real);
  if (!st.isFile() || st.size > 2048) throw new GuardError("LOADTEST_DATABASE_URL_FILE must be a small regular file.");
  if (st.nlink !== 1) throw new GuardError("LOADTEST_DATABASE_URL_FILE must not be hard-linked elsewhere.");
  if (process.platform === "win32") assertWindowsPrivate(real);
  else {
    // Linux/macOS: owned by this user and not readable or writable by group/others (e.g. chmod 600).
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new GuardError("LOADTEST_DATABASE_URL_FILE must be owned by you.");
    if (st.mode & 0o077) throw new GuardError("LOADTEST_DATABASE_URL_FILE must not be accessible to group or others (chmod 600 it).");
  }
  const lines = readFileSync(real, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 1) throw new GuardError("LOADTEST_DATABASE_URL_FILE must contain exactly one line: the connection string.");
  return lines[0]!;
}

/* ------------------------------------------------------------ B. connection string */

export type Target = {
  /**
   * For the local CRM server only (serve.ts): rebuilt from the validated parts
   * as postgresql://user:password@host:5432/db?sslmode=verify-full, so the app's
   * pg client always uses TLS with certificate and host-name verification.
   */
  serverUrl: string;
  /**
   * channel_binding=require was given. The scripts' pool then sets
   * enableChannelBinding, which only PREFERS SCRAM-SHA-256-PLUS: pg 8.23
   * (lib/crypto/sasl.js startSession) silently uses plain SCRAM-SHA-256 if the
   * server doesn't offer PLUS, and clears its SASL state after authentication,
   * so the mechanism can't be confirmed afterwards. Not a guarantee; the
   * protection is the verified TLS connection.
   */
  channelBinding: boolean;
  host: string;
  canonicalHost: string;
  hostFingerprint: string;
  pooled: boolean;
  port: number;
  database: string;
  user: string;
  password: string;
  sentinelId: string;
};

/** Neon's pooled host is the direct host with "-pooler" on the first label. */
export const canonicalHost = (host: string) => host.toLowerCase().replace(/^([^.]+)-pooler\./, "$1.");
export const hostFingerprint = (host: string) => sha256(canonicalHost(host));

export function parseDbUrl(raw: string): Omit<Target, "sentinelId"> {
  // Messages never echo the string: it holds a password.
  if (/\s/.test(raw)) throw new GuardError("The connection string contains whitespace.");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new GuardError("The connection string is not a valid URL.");
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) throw new GuardError("The connection string must start with postgresql://.");
  if (u.hash) throw new GuardError("The connection string must not contain '#'.");
  const host = u.hostname.toLowerCase();
  if (!NEON_HOST_RE.test(host)) throw new GuardError("The connection string must name exactly one Neon host (ep-….neon.tech). Multiple hosts, IP addresses, sockets and other providers are refused.");
  if (u.port && u.port !== "5432") throw new GuardError("Only port 5432 (or no port) is accepted.");
  let database: string;
  try {
    database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  } catch {
    throw new GuardError("The database name in the connection string is malformed.");
  }
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(database)) throw new GuardError("The connection string must name exactly one database (letters, digits, _ and -).");
  if (!u.username || !u.password) throw new GuardError("The connection string must include a user and password.");
  if (!u.searchParams.has("sslmode")) throw new GuardError("The connection string must include sslmode=require or sslmode=verify-full; unencrypted connections are refused.");
  const seen = new Set<string>();
  for (const [k, v] of u.searchParams) {
    const name = /^[a-z_]{1,32}$/.test(k) ? `"${k}"` : "a parameter";
    if (seen.has(k)) throw new GuardError(`The connection string repeats ${name}.`);
    seen.add(k);
    if (k === "sslmode") {
      if (v !== "require" && v !== "verify-full") throw new GuardError("sslmode must be require or verify-full.");
    } else if (k === "channel_binding") {
      if (v !== "require") throw new GuardError("channel_binding may only be require.");
    } else {
      throw new GuardError(`The connection string has an unexpected parameter ${name}. Only sslmode and channel_binding are allowed (anything else could change the host, database or session).`);
    }
  }
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  return {
    serverUrl: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:5432/${database}?sslmode=verify-full`,
    channelBinding: u.searchParams.get("channel_binding") === "require",
    host,
    canonicalHost: canonicalHost(host),
    hostFingerprint: hostFingerprint(host),
    pooled: host !== canonicalHost(host),
    port: 5432,
    database,
    user,
    password,
  };
}

/* ------------------------------------------------------------ C. host filter */

/** Layers A–C. Doesn't connect. */
export function checkTarget(opts: { requireConfirm?: boolean } = {}): Target {
  checkEnvironment();
  const target = parseDbUrl(readDatabaseUrl());

  const expected = process.env.LOADTEST_DB_HOST_SHA256?.trim().toLowerCase() ?? "";
  if (!SHA_RE.test(expected)) throw new GuardError("LOADTEST_DB_HOST_SHA256 must be set to a 64-character fingerprint (npm run loadtest:fingerprint).");
  const deny = (process.env.LOADTEST_DENY_HOST_SHA256 ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!deny.length) throw new GuardError("LOADTEST_DENY_HOST_SHA256 is not set. Add the production database host's fingerprint so it can never be used by mistake.");
  if (deny.some((d) => !SHA_RE.test(d))) throw new GuardError("LOADTEST_DENY_HOST_SHA256 must be comma-separated 64-character fingerprints.");
  if (deny.includes(expected)) throw new GuardError("LOADTEST_DB_HOST_SHA256 is on the deny list. The allowed host and the production host must differ.");
  if (deny.includes(target.hostFingerprint)) throw new GuardError("This host is on the deny list (production). Refusing to connect.");
  if (expected !== target.hostFingerprint) throw new GuardError("The database host does not match LOADTEST_DB_HOST_SHA256. Refusing to connect.");

  const sentinelId = process.env.LOADTEST_SENTINEL_ID?.trim().toLowerCase() ?? "";
  if (!UUID_RE.test(sentinelId)) throw new GuardError("LOADTEST_SENTINEL_ID must be set to the instance_id of the test database's sentinel (a UUID; see loadtest/README.md).");

  if (opts.requireConfirm !== false && arg("confirm-db") !== target.database) throw new GuardError("Pass --confirm-db=<database name> to confirm the target database. It must be typed exactly.");

  return { ...target, sentinelId };
}

/** A small pool for scripts, from explicit fields; never shared with the app's own client. */
export function openPool(target: Target) {
  return new Pool({
    host: target.host,
    port: target.port,
    database: target.database,
    user: target.user,
    password: target.password,
    // Always TLS with certificate and host-name verification, whatever sslmode said.
    ssl: { rejectUnauthorized: true, servername: target.host },
    // Preferred only (see Target.channelBinding); TLS verification above is what's enforced.
    enableChannelBinding: target.channelBinding,
    max: 2,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 20_000,
    application_name: "midis-loadtest-script",
  });
}

/* ------------------------------------------------------------ D. sentinel */

/** Proves the connection is the prepared test database. Call inside a transaction. */
export async function assertSentinel(client: PoolClient, target: Target) {
  const t = await client.query<{ db: string; s: string | null; r: string | null; o: string | null }>(
    `select current_database() as db, to_regclass('loadtest.sentinel')::text as s, to_regclass('loadtest.runs')::text as r, to_regclass('loadtest.owned_rows')::text as o`,
  );
  const row = t.rows[0]!;
  if (!row.s || !row.r || !row.o) throw new GuardError("This database has no load-test sentinel (loadtest.sentinel / runs / owned_rows). It is not the prepared test database. Refusing to continue.");
  if (row.db !== target.database) throw new GuardError("current_database() differs from the database in the connection string. Refusing to continue.");
  const s = await client.query<{ instance_id: string; label: string; database_name: string; host_sha256: string }>(
    `select instance_id::text as instance_id, label, database_name, host_sha256 from loadtest.sentinel`,
  );
  if (s.rows.length !== 1) throw new GuardError("loadtest.sentinel must hold exactly one row. Refusing to continue.");
  const x = s.rows[0]!;
  if (x.instance_id.toLowerCase() !== target.sentinelId) throw new GuardError("The sentinel's instance_id doesn't match LOADTEST_SENTINEL_ID. Refusing to continue.");
  if (x.label !== SENTINEL_LABEL) throw new GuardError(`The sentinel's label isn't "${SENTINEL_LABEL}". Refusing to continue.`);
  if (x.database_name !== row.db) throw new GuardError("The sentinel was created for a different database name. Refusing to continue.");
  if (x.host_sha256 !== target.hostFingerprint) throw new GuardError("The sentinel was created for a different host. Refusing to continue.");

  // The ownership columns must be NOT NULL: cleanup's conditions use `x NOT IN (select row_id …)`, which
  // would silently match nothing (and skip a refusal) if a NULL could ever appear. Fail closed otherwise.
  const cols = await client.query<{ rel: string; col: string; notnull: boolean }>(
    `select c.relname as rel, a.attname as col, a.attnotnull as notnull
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'loadtest' and a.attnum > 0 and not a.attisdropped
        and (c.relname, a.attname) in (('owned_rows', 'run_id'), ('owned_rows', 'table_name'), ('owned_rows', 'row_id'), ('runs', 'run_id'), ('runs', 'status'))`,
  );
  const ok = new Set(cols.rows.filter((r) => r.notnull).map((r) => `${r.rel}.${r.col}`));
  const missing = ["owned_rows.run_id", "owned_rows.table_name", "owned_rows.row_id", "runs.run_id", "runs.status"].filter((k) => !ok.has(k));
  if (missing.length) throw new GuardError(`loadtest.${missing.join(", loadtest.")} must exist and be NOT NULL (see the sentinel setup in loadtest/README.md). Refusing to continue.`);
}

/**
 * Locks `tables` (schema-qualified) in a FIXED order (sorted by name), in one
 * LOCK TABLE statement, with a lock timeout so nothing waits indefinitely.
 * PostgreSQL's lock_timeout applies to EACH lock wait, not to the whole
 * statement: with N tables the statement can wait up to N × `timeoutMs` in the
 * worst case (bounded, never indefinite), while holding the locks it already
 * got. If any single wait exceeds `timeoutMs`, the statement fails and the
 * caller's transaction rolls back (fail closed). Locks are transaction-scoped and are
 * released automatically at COMMIT or ROLLBACK, so they can't leak (also
 * through a transaction-mode connection pooler such as Neon's PgBouncer).
 * Must be the first statement after BEGIN where the snapshot matters
 * (SERIALIZABLE): LOCK and SET don't take a snapshot; the next query does.
 */
export async function lockTables(client: PoolClient, tables: string[], mode: "ROW EXCLUSIVE" | "SHARE ROW EXCLUSIVE", timeoutMs: number) {
  const list = [...new Set(tables)].sort();
  for (const t of list) if (!/^[a-z_]+\.[a-z_]+$/.test(t)) throw new Error(`lockTables: unexpected table name ${t}`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error("lockTables: timeout out of range");
  await client.query(`set local lock_timeout = '${timeoutMs}ms'`);
  await client.query(`lock table ${list.join(", ")} in ${mode} mode`);
}

/**
 * Refuses if any of `tables` (schema-qualified, e.g. "public.tasks") has
 * behaviour a script can't see from its own SQL: a non-internal trigger, a
 * rewrite rule, row-level security or a policy, inheritance/partition children
 * or being itself a partition/inheritance child (both directions),
 * membership of a logical-replication publication (per table, ALL TABLES, or
 * per schema on PostgreSQL 15+), any logical replication slot on the database
 * (with or without a publication), or isn't a plain table. None is reviewed, so
 * any one means refusal. Call inside a transaction, before writing or deleting.
 * Not covered (accepted, see README): column DEFAULT and CHECK expressions —
 * DELETE evaluates neither, but the INSERTs of generate/sessions evaluate both,
 * and so does cleanup's opt-in audit-actor SET NULL (CHECKs on audit_logs);
 * in drizzle/*.sql the only function defaults are gen_random_uuid() and now(),
 * the CHECKs are simple comparisons (and lower()), and no user functions are
 * defined. A side-effecting function added there later would be a schema
 * change this check doesn't look for. Event triggers fire on DDL only.
 */
export async function assertNoHiddenBehaviour(client: PoolClient, tables: string[]) {
  const res = await client.query<{ rel: string; kind: string; triggers: number; rules: number; rls: boolean; policies: number; children: number; parents: number; ispartition: boolean }>(
    `select c.oid::regclass::text as rel, c.relkind::text as kind,
            (select count(*) from pg_trigger t where t.tgrelid = c.oid and not t.tgisinternal)::int as triggers,
            (select count(*) from pg_rewrite w where w.ev_class = c.oid and w.rulename <> '_RETURN')::int as rules,
            (c.relrowsecurity or c.relforcerowsecurity) as rls,
            (select count(*) from pg_policy p where p.polrelid = c.oid)::int as policies,
            (select count(*) from pg_inherits i where i.inhparent = c.oid)::int as children,
            (select count(*) from pg_inherits i where i.inhrelid = c.oid)::int as parents,
            c.relispartition as ispartition
       from pg_class c
      where c.oid = any($1::regclass[])`,
    [tables],
  );
  const problems: string[] = [];
  if (res.rows.length !== new Set(tables).size) problems.push("some tables could not be found");
  for (const r of res.rows) {
    if (r.kind !== "r") problems.push(`${r.rel} is not a plain table (relkind ${r.kind})`);
    if (r.triggers) problems.push(`${r.rel} has ${r.triggers} trigger(s)`);
    if (r.rules) problems.push(`${r.rel} has ${r.rules} rewrite rule(s)`);
    if (r.rls || r.policies) problems.push(`${r.rel} has row-level security or policies`);
    if (r.children) problems.push(`${r.rel} has inheritance/partition children`);
    // Child direction too: a partition (or inheritance child) inherits its parent's triggers/publications,
    // which the per-table checks above wouldn't attribute to it.
    if (r.parents || r.ispartition) problems.push(`${r.rel} is itself a partition or inheritance child`);
  }
  // Logical-replication publications would copy these writes/deletes to another database.
  const allTables = await client.query<{ n: number }>(`select count(*)::int as n from pg_publication where puballtables`);
  if (allTables.rows[0]!.n) problems.push("a publication covers ALL tables (logical replication would copy these changes elsewhere)");
  const pubRel = await client.query<{ rel: string }>(`select distinct pr.prrelid::regclass::text as rel from pg_publication_rel pr where pr.prrelid = any($1::regclass[])`, [tables]);
  for (const r of pubRel.rows) problems.push(`${r.rel} is in a publication (logical replication)`);
  const hasNsPubs = await client.query<{ ok: boolean }>(`select to_regclass('pg_catalog.pg_publication_namespace') is not null as ok`);
  if (hasNsPubs.rows[0]!.ok) {
    const nsPub = await client.query<{ n: number }>(
      `select count(*)::int as n from pg_catalog.pg_publication_namespace pn where pn.pnnspid in (select c.relnamespace from pg_class c where c.oid = any($1::regclass[]))`,
      [tables],
    );
    if (nsPub.rows[0]!.n) problems.push("a publication covers the schema of these tables (logical replication)");
  }
  // Logical decoding doesn't need a publication: a logical slot (pgoutput, wal2json, test_decoding…) on this
  // database receives every committed change. Any logical slot here → refuse. (If the view can't be read,
  // the query errors and the caller refuses too.)
  const slots = await client.query<{ n: number }>(`select count(*)::int as n from pg_catalog.pg_replication_slots where slot_type = 'logical' and database = current_database()`);
  if (slots.rows[0]!.n) problems.push(`${slots.rows[0]!.n} logical replication slot(s) exist on this database (logical decoding would capture these changes)`);
  if (problems.length) throw new GuardError(`Unreviewed database behaviour; refusing to continue:\n  - ${problems.join("\n  - ")}`);
}

/** Tables the data scripts write to (generate, sessions) besides loadtest.*. */
export const WRITTEN_TABLES = ["departments", "users", "employees", "attendance_records", "leave_requests", "wfh_requests", "projects", "project_members", "tasks", "sessions"].map((t) => `public.${t}`);
export const LOADTEST_TABLES = ["loadtest.sentinel", "loadtest.runs", "loadtest.owned_rows"];

/**
 * Re-runs assertNoHiddenBehaviour on a SEPARATE connection at READ COMMITTED,
 * read-only. Called just before COMMIT by write transactions: their own
 * catalog reads may not see what other sessions committed meanwhile (e.g. a
 * publication FOR ALL TABLES or a logical replication slot, which their table
 * locks don't block); a fresh connection does. Catalog reads take no table
 * locks, so this can't wait on the caller's own locks. Needs one free pool
 * connection (the scripts' pools hold 2). Throws GuardError on any finding.
 */
export async function recheckOnFreshConnection(pool: Pool, tables: string[]) {
  const fresh = await pool.connect();
  try {
    await fresh.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    await assertNoHiddenBehaviour(fresh, tables);
    await fresh.query("COMMIT");
  } catch (e) {
    await fresh.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    fresh.release();
  }
}

/**
 * Read-only start-up check for loadtest:serve: the sentinel, plus
 * assertNoHiddenBehaviour on EVERY relation in the public schema (the CRM
 * server may write to any of them: sessions, notifications, leave balances,
 * audit entries…) and the database-wide publication / logical-slot checks.
 * One READ ONLY transaction; no writes; the connection is closed before the
 * server starts. Any finding, missing permission or error refuses start-up.
 */
export async function verifyServerDatabase(pool: Pool, target: Target) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await assertSentinel(client, target);
    const rels = await client.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'f', 'v', 'm')
        order by 1`,
    );
    if (!rels.rows.length) throw new GuardError("No tables found in the public schema. Refusing to start.");
    // Views, materialized views, foreign and partitioned tables are refused as "not a plain table" (fail closed;
    // e.g. an extension that installs views into public, such as pg_stat_statements, blocks start-up — see README).
    await assertNoHiddenBehaviour(client, rels.rows.map((r) => r.name));
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Read-only sentinel check in its own transaction. */
export async function verifySentinel(pool: Pool, target: Target) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await assertSentinel(client, target);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Read-only checks before any write: the sentinel, the CRM schema, and that
 * the database doesn't look like production (few real, non-synthetic employees).
 */
export async function preflightReadOnly(pool: Pool, target: Target, opts: { maxRealEmployees: number }) {
  if (!Number.isInteger(opts.maxRealEmployees) || opts.maxRealEmployees < 0) throw new GuardError("--max-real-employees must be a whole number.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await assertSentinel(client, target);
    const tables = await client.query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_name = any($1)`,
      [["employees", "users", "roles", "sessions", "attendance_records", "leave_requests", "wfh_requests", "projects", "project_members", "tasks", "departments", "leave_types", "company_settings"]],
    );
    if (tables.rows[0]!.n !== 13) throw new GuardError("This database doesn't have the CRM schema (missing tables). Refusing to continue.");
    await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
    // The real-employee count below uses `official_email NOT LIKE …`; a NULL email would make it undercount
    // (NULL NOT LIKE … is NULL). The column must be NOT NULL in the live schema (as in drizzle/0000_init.sql).
    const emailCol = await client.query<{ notnull: boolean }>(
      `select a.attnotnull as notnull from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace ns on ns.oid = c.relnamespace
        where ns.nspname = 'public' and c.relname = 'employees' and a.attname = 'official_email' and a.attnum > 0 and not a.attisdropped`,
    );
    if (emailCol.rows[0]?.notnull !== true) throw new GuardError("public.employees.official_email must exist and be NOT NULL. Refusing to continue.");
    const real = await client.query<{ n: number }>(`select count(*)::int as n from public.employees where official_email not like $1`, [`%@${TEST_EMAIL_DOMAIN}`]);
    const synthetic = await client.query<{ n: number }>(`select count(*)::int as n from public.employees where official_email like $1`, [`%@${TEST_EMAIL_DOMAIN}`]);
    const openRuns = await client.query<{ run_id: string; status: string }>(`select run_id, status from loadtest.runs where status <> 'cleaned' order by created_at`);
    const roles = await client.query<{ key: string; id: string }>(`select key, id from public.roles`);
    const leaveTypes = await client.query<{ id: string; name: string }>(`select id, name from public.leave_types where is_active order by name`);
    const realCount = real.rows[0]!.n;
    if (realCount > opts.maxRealEmployees) {
      throw new GuardError(`This database holds ${realCount} non-synthetic employees (more than --max-real-employees=${opts.maxRealEmployees}). It may be production. Refusing to write.`);
    }
    await client.query("COMMIT");
    return {
      realEmployees: realCount,
      syntheticEmployees: synthetic.rows[0]!.n,
      openRuns: openRuns.rows,
      roles: Object.fromEntries(roles.rows.map((r) => [r.key, r.id])) as Record<string, string>,
      leaveTypes: leaveTypes.rows,
    };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ------------------------------------------------------------ output */

/** Removes anything that could be a connection string or host from an error message. */
export function redact(message: string) {
  return message
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[connection string]")
    .replace(/[a-z0-9.-]+\.neon\.tech/gi, "[database host]");
}

/** Runs a script body and prints guard failures as a plain message (exit code 2). */
export async function main(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof GuardError) {
      console.error(`\nSTOPPED (safety check): ${redact(e.message)}\n`);
      process.exit(2);
    }
    console.error(`\nFailed: ${redact(e instanceof Error ? e.message : String(e))}\n`);
    process.exit(1);
  }
}
