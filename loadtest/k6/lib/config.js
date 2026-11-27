/* global __ENV */
/**
 * Target and safety settings for every k6 script. Evaluated in k6's init
 * stage: if anything here throws, k6 stops before sending a single request.
 *
 *   BASE_URL            where the CRM runs. Default http://localhost:3000.
 *   STAGE               smoke | 25 | 100 | 250 | 500 | 1000   (default smoke)
 *   CONFIRM_STAGE       must equal STAGE for anything above smoke.
 *   ALLOW_REMOTE_HOST   to target a Vercel Preview, the exact host name. Remote
 *                       targets are limited to the smoke stage (max 5 VUs) because the
 *                       Hobby allowance is shared with Production (see loadtest/README.md).
 *   VERCEL_PROTECTION_BYPASS  optional; only with explicit approval (security setting).
 */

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
// Preview deployment URLs of this project. (Production deployment URLs look the
// same; setup() also checks that the sessions belong to synthetic accounts,
// which exist only in the test database.)
const PREVIEW_HOST = /^new-midis-[a-z0-9-]+-alins-projects-358542a0\.vercel\.app$/;

function parse(url) {
  const m = /^(https?):\/\/([^/:?#]+)(?::(\d+))?\/?$/.exec(url);
  if (!m) throw new Error(`BASE_URL must look like http://localhost:3000 (no path). Got: ${url}`);
  return { protocol: m[1], host: m[2].toLowerCase(), origin: url.replace(/\/$/, "") };
}

const target = parse(__ENV.BASE_URL || "http://localhost:3000");
const isLocal = LOCAL_HOSTS.includes(target.host);

if (DENY_HOSTS.includes(target.host) || target.host.endsWith(".midis.in")) {
  throw new Error(`REFUSED: ${target.host} is a production address. Load tests never run against Production.`);
}
if (!isLocal) {
  if (!PREVIEW_HOST.test(target.host)) throw new Error(`REFUSED: ${target.host} is neither localhost nor a new-midis Preview deployment.`);
  if (__ENV.ALLOW_REMOTE_HOST !== target.host) throw new Error(`REFUSED: set ALLOW_REMOTE_HOST=${target.host} to confirm this Preview target.`);
  if (target.protocol !== "https") throw new Error("REFUSED: remote targets must use https.");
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
