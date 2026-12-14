/* global __ENV, open */
/**
 * Synthetic test sessions, read from the file made by `npm run loadtest:sessions`
 * (SESSIONS_FILE, outside the repository). Shared read-only across VUs.
 * Tokens are only ever sent as the session cookie; nothing here logs them.
 */
import http from "k6/http";
import { check, fail } from "k6";
import { SharedArray } from "k6/data";
import { BASE_URL, baseHeaders, checkResponse, enforceRunLimits, isLoginResponse, requestParams, setupToken } from "./config.js";

if (!__ENV.SESSIONS_FILE) throw new Error("Set SESSIONS_FILE to the JSON written by `npm run loadtest:sessions`.");
const raw = JSON.parse(open(__ENV.SESSIONS_FILE));
if (raw.cookieName !== "midis_crm_session" || !/^[0-9a-f]{10}$/.test(String(raw.runId))) throw new Error("SESSIONS_FILE is not a load-test sessions file.");
if (new Date(raw.expiresAt).getTime() < Date.now() + 10 * 60 * 1000) throw new Error("The test sessions expire within 10 minutes. Create fresh ones.");

// Only synthetic accounts of this file's run: lt.<run>.NNNNN@example.test
const EMAIL_RE = new RegExp(`^lt\\.${raw.runId}\\.\\d{5}@example\\.test$`);

export const ROLES = ["employee", "manager", "hr", "finance", "super_admin"];
const pools = {};
for (const role of ROLES) pools[role] = new SharedArray(`sessions-${role}`, () => (raw.roles[role] || []).filter((s) => EMAIL_RE.test(s.email)));
export const samples = new SharedArray("samples", () => [raw.samples || { employeeIds: [], taskIds: [], projectIds: [] }])[0];

export const hasRole = (role) => pools[role].length > 0;

/** A session for this VU: each VU keeps the same account for the whole test. */
export function sessionFor(role, vu) {
  const list = pools[role];
  if (!list.length) return null;
  return list[(vu - 1) % list.length];
}

export function headersFor(session) {
  return Object.assign(baseHeaders(), { Cookie: `midis_crm_session=${session.token}` });
}

/**
 * The whole of setup() for every script: hard run limits first (no request is
 * sent if they fail), then the identity check — every role's session must open
 * the dashboard (not the login page) showing that exact synthetic account.
 * Against Production these sessions don't exist, so this also stops a mistaken
 * target. Returns the token every iteration requires.
 */
export function safeSetup() {
  enforceRunLimits();
  let checked = 0;
  for (const role of ROLES) {
    const s = sessionFor(role, 1);
    if (!s) continue;
    const res = checkResponse(http.get(`${BASE_URL}/crm`, requestParams(headersFor(s), "setup identity check")));
    const okIdentity = check(res, {
      [`${role}: dashboard opens (200)`]: (r) => r.status === 200,
      [`${role}: not redirected to login`]: (r) => !isLoginResponse(r),
      [`${role}: signed in as this synthetic account`]: (r) => typeof r.body === "string" && r.body.includes(s.email),
    });
    if (!okIdentity) fail(`Identity check failed for ${role} (status ${res.status}). Wrong target, expired sessions, or not the test database. Stopping.`);
    checked++;
  }
  if (!checked) fail("SESSIONS_FILE has no sessions.");
  return setupToken();
}
