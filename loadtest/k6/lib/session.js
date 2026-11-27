/* global __ENV, open */
/**
 * Synthetic test sessions, read from the file made by `npm run loadtest:sessions`
 * (SESSIONS_FILE, outside the repository). Shared read-only across VUs.
 */
import http from "k6/http";
import { check, fail } from "k6";
import { SharedArray } from "k6/data";
import { BASE_URL, baseHeaders } from "./config.js";

if (!__ENV.SESSIONS_FILE) throw new Error("Set SESSIONS_FILE to the JSON written by `npm run loadtest:sessions`.");
const raw = JSON.parse(open(__ENV.SESSIONS_FILE));
if (raw.cookieName !== "midis_crm_session") throw new Error("SESSIONS_FILE is not a load-test sessions file.");
if (new Date(raw.expiresAt).getTime() < Date.now() + 10 * 60 * 1000) throw new Error("The test sessions expire within 10 minutes. Create fresh ones.");

export const ROLES = ["employee", "manager", "hr", "finance", "super_admin"];
const pools = {};
for (const role of ROLES) pools[role] = new SharedArray(`sessions-${role}`, () => (raw.roles[role] || []).filter((s) => /@example\.test$/.test(s.email)));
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
 * setup() check: every role's session must open the dashboard (not the login
 * page) as a synthetic @example.test account. Against Production these sessions
 * don't exist, so this also stops a mistaken target.
 */
export function verifySyntheticIdentity() {
  let checked = 0;
  for (const role of ROLES) {
    const s = sessionFor(role, 1);
    if (!s) continue;
    const res = http.get(`${BASE_URL}/crm`, { headers: headersFor(s), tags: { name: "setup identity check" } });
    const okIdentity = check(res, {
      [`${role}: dashboard opens (200)`]: (r) => r.status === 200,
      [`${role}: not redirected to login`]: (r) => !r.url.includes("/crm/login"),
      [`${role}: signed in as a synthetic @example.test account`]: (r) => typeof r.body === "string" && r.body.includes("@example.test"),
    });
    if (!okIdentity) fail(`Identity check failed for ${role} (status ${res.status}). Wrong target, expired sessions, or not the test database. Stopping.`);
    checked++;
  }
  if (!checked) fail("SESSIONS_FILE has no sessions.");
}
