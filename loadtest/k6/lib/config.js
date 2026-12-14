/* global __ENV, __VU */
/**
 * Target and safety settings for every k6 script.
 *
 *   BASE_URL            where the CRM runs. Default http://127.0.0.1:3000 (the server
 *                       started by `npm run loadtest:serve`).
 *   STAGE               smoke | 25 | 100 | 250 | 500 | 1000   (default smoke; local only above smoke)
 *   CONFIRM_STAGE       must equal STAGE for anything above smoke.
 *   ALLOW_REMOTE_HOST   to target a Vercel Preview BRANCH alias, the exact host name.
 *   VERCEL_PROTECTION_BYPASS  optional; only with explicit approval (security setting).
 *
 * Targets are checked in the init stage, before any request: Production
 * addresses are refused, and the only remote targets accepted are Preview
 * branch aliases (never per-deployment URLs, which can be Production).
 *
 * Remote (Preview) runs are hard-limited, whatever the script options, k6 CLI
 * flags (-u, -d, -i, --stages, --no-setup) or K6_* variables say:
 *   - at most 5 VUs, 3 minutes of scheduled time, 5 iterations for
 *     iteration-based executors, no externally-controlled executor;
 *   - checked in setup() against the CONSOLIDATED options (exec.test.options,
 *     which already include every CLI/env override) and the initialised VUs;
 *     if they can't be read, the run is refused; --insecure-skip-tls-verify and
 *     --no-thresholds are refused (best effort, if k6 reports them there);
 *   - at the start of every iteration: a VU number above 5 or more than 5
 *     active VUs aborts the whole test;
 *   - before EVERY request: more than 240 s since setup aborts the whole test
 *     (guardRequest); each remote request times out after 20 s;
 *   - every iteration requires setup()'s result, so --no-setup aborts;
 *   - think time is between 3 and 10 s and CSV exports are disabled.
 * Everywhere: a k6 `hosts` mapping is refused, and proxy variables are refused
 * when visible in __ENV (best effort).
 * These limits are PER k6 PROCESS. A script can't see other k6 processes or
 * machines, so two runs at once against the same Preview would each get 5 VUs.
 * Run one k6 process at a time against a remote target.
 *
 * Not verified against k6's documentation or type definitions (neither is
 * installed here): that exec.test.options carries the consolidated scenarios
 * and an `httpDebug` property. If the scenarios can't be read, remote runs are
 * refused. The --http-debug check (and K6_HTTP_DEBUG) is BEST EFFORT: if k6
 * doesn't expose the setting, it isn't detected. Never pass --http-debug: it
 * prints request headers, including session cookies.
 */
import exec from "k6/execution";

// Production and anything that may serve it. Never a target.
const DENY_HOSTS = [
  "new-midis-ten.vercel.app",
  "new-midis-alins-projects-358542a0.vercel.app",
  "new-midis-git-main-alins-projects-358542a0.vercel.app",
  "midis.in",
  "www.midis.in",
  "crm.midis.in",
];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// Remote targets: ONLY branch-alias Preview URLs (new-midis-git-<branch>-…), never
// per-deployment hash URLs (new-midis-<hash>-…), because a Production deployment's
// hash URL looks exactly like a Preview one and can't be told apart before a
// request is sent. The production branch is `main`, so new-midis-git-main-… (and
// any branch alias starting "main-") is refused too. ASSUMPTION: Production
// deploys only from `main` (Vercel project setting; not verifiable from here).
const PREVIEW_ALIAS = /^new-midis-git-[a-z0-9-]+-alins-projects-358542a0\.vercel\.app$/;
const isPreviewAlias = (host) => PREVIEW_ALIAS.test(host) && !host.startsWith("new-midis-git-main-");

export const REMOTE_LIMITS = {
  maxVUs: 5,
  maxScheduledSeconds: 180,
  /** Hard stop: no request is sent after this many seconds since setup. */
  maxRunSeconds: 240,
  maxIterations: 5,
  minThinkSeconds: 3,
  maxThinkSeconds: 10,
  /** Per-request timeout against a remote target, so one slow request can't extend the run much. */
  requestTimeout: "20s",
};

function parse(url) {
  // No user info, path, query or fragment; a bracketed IPv6 literal or a plain host name.
  const m = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(url);
  if (!m) throw new Error(`BASE_URL must look like http://127.0.0.1:3000 (scheme, host and optional port only).`);
  return { protocol: m[1], host: m[2].toLowerCase(), origin: url.replace(/\/$/, "") };
}

const target = parse(__ENV.BASE_URL || "http://127.0.0.1:3000");
const isLocal = LOCAL_HOSTS.includes(target.host);

if (DENY_HOSTS.includes(target.host) || target.host.endsWith(".midis.in")) {
  throw new Error(`REFUSED: ${target.host} is a production address. Load tests never run against Production.`);
}
if (!isLocal) {
  if (!isPreviewAlias(target.host)) throw new Error(`REFUSED: ${target.host} is neither localhost nor a new-midis Preview BRANCH alias (new-midis-git-<branch>-alins-projects-358542a0.vercel.app, not main). Per-deployment URLs are refused because Production ones look the same.`);
  if (__ENV.ALLOW_REMOTE_HOST !== target.host) throw new Error(`REFUSED: set ALLOW_REMOTE_HOST=${target.host} to confirm this Preview target.`);
  if (target.protocol !== "https") throw new Error("REFUSED: remote targets must use https.");
  if (__ENV.INCLUDE_EXPORTS === "1") throw new Error("REFUSED: CSV exports are local-only.");
}

/** Ramping profiles. Each holds its peak long enough to read steady-state numbers. */
const STAGES = {
  smoke: { peak: 5, stages: [{ duration: "30s", target: 1 }, { duration: "1m", target: 5 }, { duration: "30s", target: 0 }] },
  25: { peak: 25, stages: [{ duration: "2m", target: 25 }, { duration: "10m", target: 25 }, { duration: "1m", target: 0 }] },
  100: { peak: 100, stages: [{ duration: "5m", target: 100 }, { duration: "15m", target: 100 }, { duration: "2m", target: 0 }] },
  250: { peak: 250, stages: [{ duration: "5m", target: 250 }, { duration: "15m", target: 250 }, { duration: "2m", target: 0 }] },
  500: { peak: 500, stages: [{ duration: "8m", target: 500 }, { duration: "15m", target: 500 }, { duration: "3m", target: 0 }] },
  1000: { peak: 1000, stages: [{ duration: "10m", target: 1000 }, { duration: "15m", target: 1000 }, { duration: "3m", target: 0 }] },
};

export const STAGE = String(__ENV.STAGE || "smoke");
const profile = STAGES[STAGE];
if (!profile) throw new Error(`STAGE must be one of: ${Object.keys(STAGES).join(", ")}`);
if (STAGE !== "smoke" && __ENV.CONFIRM_STAGE !== STAGE) throw new Error(`Stage ${STAGE} needs CONFIRM_STAGE=${STAGE} (run the previous stage first).`);
if (!isLocal && STAGE !== "smoke") throw new Error("REFUSED: remote (Vercel) targets are limited to the smoke stage on the free plan.");

export const BASE_URL = target.origin;
export const IS_LOCAL = isLocal;
export const PROFILE = profile;

/** A number from the environment, or the default when unset/invalid. Remote runs never go below the minimum think time. */
function envNumber(name, dflt) {
  const v = Number(__ENV[name]);
  return __ENV[name] !== undefined && Number.isFinite(v) && v >= 0 ? v : dflt;
}
const thinkMin = isLocal ? envNumber("THINK_MIN", 3) : Math.min(REMOTE_LIMITS.maxThinkSeconds, Math.max(REMOTE_LIMITS.minThinkSeconds, envNumber("THINK_MIN", 3)));
const thinkMax = Math.max(thinkMin, envNumber("THINK_MAX", 8));
// Remote: think time between 3 and 10 s whatever THINK_MIN/THINK_MAX say.
export const THINK = { min: thinkMin, max: isLocal ? thinkMax : Math.min(REMOTE_LIMITS.maxThinkSeconds, thinkMax) };

/**
 * Parameters for every request: headers, a name tag, and (remote) a short
 * timeout. Every request in these scripts goes through this.
 */
export function requestParams(headers, name) {
  const p = { headers, tags: { name } };
  if (!isLocal) {
    p.timeout = REMOTE_LIMITS.requestTimeout;
    // Don't follow redirects against a remote target, so no request goes to a redirect destination and
    // the allow-list, timeout and time limit can't be bypassed that way. CONDITIONAL: relies on the
    // installed k6 honouring the per-request `redirects` param, which k6 documents as overriding
    // --max-redirects / K6_MAX_REDIRECTS (unverified here; k6 isn't installed). checkResponse below
    // still aborts on any cross-host redirect or response.
    p.redirects = 0;
  }
  return p;
}

/** Script-level options for remote targets (in addition to the per-request redirects: 0). */
export const REMOTE_OPTIONS = isLocal ? {} : { maxRedirects: 0 };

/** Host of a Location header value; relative locations are on the target's own host. */
function locationHost(loc) {
  const abs = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(loc);
  const rel = /^\/\/([^/?#]*)/.exec(loc);
  const authority = abs ? abs[1] : rel ? rel[1] : null;
  if (authority === null) return target.host; // path-relative
  return authority.replace(/^.*@/, "").replace(/:\d+$/, "").toLowerCase();
}

/**
 * Call on EVERY response (remote only). A 3xx is never followed (see
 * requestParams). If it points at another host, or the response came from
 * anywhere but the target, the whole test is aborted. A same-host redirect
 * (e.g. to /crm/login) is just a non-200 response for the checks.
 */
export function checkResponse(res) {
  if (isLocal || !res) return res;
  const urlHost = /^https?:\/\/([^/:?#]+)/i.exec(String(res.url || ""));
  if (!urlHost || urlHost[1].toLowerCase() !== target.host) refuse(`a response came from ${urlHost ? urlHost[1] : "an unknown URL"}, not the target.`);
  if (res.status >= 300 && res.status < 400) {
    const h = res.headers || {};
    const loc = String(h.Location || h.location || "");
    if (!loc) refuse(`the target answered ${res.status} without a Location; redirects are never followed against a remote target.`);
    const host = locationHost(loc);
    if (host !== target.host) refuse(`the target redirected to ${host}; redirects are never followed, and another host is never contacted.`);
  }
  return res;
}

/** True if the response is (or redirects to) the sign-in page. Works whether or not redirects were followed. */
export function isLoginResponse(res) {
  if (String(res.url || "").includes("/crm/login")) return true;
  const h = res.headers || {};
  return res.status >= 300 && res.status < 400 && String(h.Location || h.location || "").includes("/crm/login");
}

/** Extra headers for every request. */
export function baseHeaders() {
  const h = { "User-Agent": "k6-loadtest-midis-crm (synthetic)" };
  if (!isLocal && __ENV.VERCEL_PROTECTION_BYPASS) h["x-vercel-protection-bypass"] = __ENV.VERCEL_PROTECTION_BYPASS;
  return h;
}

/**
 * Stops the test early if the target is clearly unhealthy, instead of piling
 * on load: over 5% failed requests (evaluated after the first minute).
 */
export const SAFETY_THRESHOLDS = {
  http_req_failed: [{ threshold: "rate<0.05", abortOnFail: true, delayAbortEval: "1m" }],
};

/* ------------------------------------------------------------ hard run limits */

/** An environment value that switches a k6 setting on ("", "0" and "false" don't). */
const truthy = (v) => v !== undefined && v !== "" && !/^(0|false)$/i.test(String(v));

function refuse(message) {
  exec.test.abort(`REFUSED: ${message}`);
  throw new Error(`REFUSED: ${message}`); // not reached; abort() stops the test
}

/** Go-style duration ("1m30s", "500ms") → seconds; NaN if unreadable (fails closed). */
function seconds(d) {
  if (d === undefined || d === null || d === "") return 0;
  if (typeof d !== "string") return NaN;
  const units = { h: 3600, m: 60, s: 1, ms: 0.001, us: 1e-6, "µs": 1e-6, ns: 1e-9 };
  let total = 0;
  const rest = d.replace(/(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g, (_, n, u) => {
    total += Number(n) * units[u];
    return "";
  });
  return rest === "" ? total : NaN;
}
/** A VU/iteration count; Infinity if present but not a non-negative number (fails closed). */
function count(v, dflt) {
  if (v === undefined || v === null) return dflt;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : Infinity;
}
const stageSeconds = (stages) => (Array.isArray(stages) ? stages.reduce((s, st) => s + seconds(st && st.duration), 0) : NaN);

/** Max VUs, scheduled seconds and (for iteration-based executors) iterations of one scenario. */
function scenarioLimits(s) {
  switch (s && s.executor) {
    case "shared-iterations":
      return { vus: count(s.vus, 1), secs: 0, iterations: count(s.iterations, 1) };
    case "per-vu-iterations":
      return { vus: count(s.vus, 1), secs: 0, iterations: count(s.vus, 1) * count(s.iterations, 1) };
    case "constant-vus":
      return { vus: count(s.vus, 1), secs: seconds(s.duration), iterations: 0 };
    case "ramping-vus":
      return { vus: Math.max(count(s.startVUs, 1), ...(Array.isArray(s.stages) ? s.stages.map((st) => count(st && st.target, Infinity)) : [Infinity])), secs: stageSeconds(s.stages), iterations: 0 };
    case "constant-arrival-rate":
      return { vus: Math.max(count(s.preAllocatedVUs, Infinity), count(s.maxVUs, 0)), secs: seconds(s.duration), iterations: 0 };
    case "ramping-arrival-rate":
      return { vus: Math.max(count(s.preAllocatedVUs, Infinity), count(s.maxVUs, 0)), secs: stageSeconds(s.stages), iterations: 0 };
    default: // externally-controlled (can be scaled while running) or unknown
      return { vus: Infinity, secs: NaN, iterations: Infinity };
  }
}

/** Call first in setup(). Refuses (aborts the test) if a remote run could exceed the limits. */
export function enforceRunLimits() {
  const o = exec.test && exec.test.options;
  // Best effort (see the header): only catches --http-debug if k6 reports it here or in the environment.
  if ((o && o.httpDebug) || truthy(__ENV.K6_HTTP_DEBUG)) refuse("--http-debug prints request headers, including session cookies.");
  // A `hosts` mapping could send "localhost" (unlimited) traffic anywhere: refused for every target.
  if (o && o.hosts && typeof o.hosts === "object" && Object.keys(o.hosts).length) refuse("the k6 `hosts` option remaps host names; it isn't allowed.");
  // Proxies could forward traffic elsewhere. Best effort: only visible when system env vars reach __ENV (k6's default).
  const proxy = Object.keys(__ENV).filter((k) => /^(https?|all)_proxy$/i.test(k) && __ENV[k]);
  if (proxy.length) refuse(`proxy variables are set (${proxy.join(", ")}); unset them for load testing.`);
  if (isLocal) return;
  if (!o || !o.scenarios || typeof o.scenarios !== "object") refuse("the consolidated k6 options can't be read, so the remote limits can't be enforced. Use a newer k6, or test locally.");
  // BEST EFFORT ONLY. These read option names or variables k6 may not expose here (unverified; k6 isn't
  // installed), and __ENV lacks system variables under --include-system-env-vars=false. Nothing relies on them:
  // the enforced limits are the VU/time/iteration checks, the per-request time check, timeouts and redirects: 0.
  if (o.insecureSkipTLSVerify || truthy(__ENV.K6_INSECURE_SKIP_TLS_VERIFY)) refuse("--insecure-skip-tls-verify isn't allowed against a remote target.");
  if (o.noThresholds || truthy(__ENV.K6_NO_THRESHOLDS)) refuse("--no-thresholds would disable the automatic abort; not allowed against a remote target.");
  let vus = 0;
  let end = 0;
  let iterations = 0;
  for (const name of Object.keys(o.scenarios)) {
    const s = o.scenarios[name];
    const l = scenarioLimits(s);
    vus += l.vus;
    iterations += l.iterations;
    end = Math.max(end, seconds(s.startTime) + l.secs);
  }
  if (!(vus <= REMOTE_LIMITS.maxVUs)) refuse(`remote runs are limited to ${REMOTE_LIMITS.maxVUs} VUs (these options allow ${vus}).`);
  if (!(end <= REMOTE_LIMITS.maxScheduledSeconds)) refuse(`remote runs are limited to ${REMOTE_LIMITS.maxScheduledSeconds} s (these options schedule ${end} s).`);
  if (!(iterations <= REMOTE_LIMITS.maxIterations)) refuse(`remote iteration-based runs are limited to ${REMOTE_LIMITS.maxIterations} iterations.`);
  const initialised = exec.instance && exec.instance.vusInitialized;
  if (!(typeof initialised === "number" && initialised <= REMOTE_LIMITS.maxVUs)) refuse(`more than ${REMOTE_LIMITS.maxVUs} VUs were initialised for a remote target.`);
}

/** What setup() returns; every iteration requires it. */
export function setupToken() {
  return { verified: true, startedAtMs: Date.now() };
}

/** Start of the run (from setup), remembered per VU for guardRequest(). */
let runStartedAtMs;

/** Call first in every iteration, before any request. */
export function guardIteration(data) {
  if (!data || data.verified !== true || typeof data.startedAtMs !== "number") refuse("setup() didn't run (--no-setup?). Its safety checks are required.");
  runStartedAtMs = data.startedAtMs;
  if (isLocal) return;
  if (__VU > REMOTE_LIMITS.maxVUs || exec.instance.vusActive > REMOTE_LIMITS.maxVUs) refuse(`more than ${REMOTE_LIMITS.maxVUs} VUs against a remote target.`);
  guardRequest();
}

/**
 * Call immediately before EVERY request inside an iteration. Against a remote
 * target it aborts the whole test once maxRunSeconds have passed since setup,
 * so a long iteration can't keep sending requests (at most one request already
 * in flight, bounded by requestTimeout, can finish after the limit).
 */
export function guardRequest() {
  if (isLocal) return;
  if (typeof runStartedAtMs !== "number") refuse("guardIteration() must run before any request.");
  if ((Date.now() - runStartedAtMs) / 1000 > REMOTE_LIMITS.maxRunSeconds) refuse(`remote runs stop after ${REMOTE_LIMITS.maxRunSeconds} s.`);
}
