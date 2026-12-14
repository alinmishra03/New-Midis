/* global __ENV, __VU */
/**
 * MIDIS CRM: role-based browsing load test (page loads only; no form submissions).
 *
 *   k6 run -e "SESSIONS_FILE=$LT\sessions.json" loadtest/k6/crm.js                                   # smoke: 1–5 VUs, ~2 min, localhost ($LT: see loadtest/README.md)
 *   k6 run -e SESSIONS_FILE=… -e STAGE=25 -e CONFIRM_STAGE=25 loadtest/k6/crm.js                           # next stage
 *
 * Each VU keeps one synthetic account for the whole run. Roles are mixed like a
 * real company: ~75% employees, 15% managers, 5% HR, 3% finance, 2% Super Admin.
 * Every page check fails if the response is an error or the login page.
 *
 * Optional:
 *   INCLUDE_EXPORTS=1   HR and Super Admin VUs occasionally download a report CSV (heavy; local only).
 *   THINK_MIN / THINK_MAX   seconds between page views (default 3–8; at least 3 against a remote target).
 *
 * Remote (Preview) runs are hard-limited to 5 VUs and 3 minutes (lib/config.js).
 */
import http from "k6/http";
import { check, group, sleep } from "k6";
import { Trend } from "k6/metrics";
import { BASE_URL, PROFILE, SAFETY_THRESHOLDS, STAGE, THINK, REMOTE_OPTIONS, checkResponse, guardIteration, guardRequest, isLoginResponse, requestParams } from "./lib/config.js";
import { ROLES, hasRole, headersFor, safeSetup, samples, sessionFor } from "./lib/session.js";

const pageTime = new Trend("crm_page_duration", true);

export const options = {
  scenarios: {
    browse: { executor: "ramping-vus", startVUs: 0, stages: PROFILE.stages, gracefulRampDown: "30s" },
  },
  thresholds: {
    ...SAFETY_THRESHOLDS,
    checks: ["rate>0.99"],
    crm_page_duration: ["p(95)<1500", "p(99)<4000"],
  },
  // Pages are server-rendered; don't keep large bodies beyond the checks.
  discardResponseBodies: false,
  noConnectionReuse: false,
  tags: { stage: STAGE },
  ...REMOTE_OPTIONS,
};

const WEIGHTS = { employee: 75, manager: 15, hr: 5, finance: 3, super_admin: 2 };

/** Role for a VU: deterministic from the VU number, following WEIGHTS over the roles that have sessions. */
function roleFor(vu) {
  const available = ROLES.filter(hasRole);
  const total = available.reduce((s, r) => s + WEIGHTS[r], 0);
  let x = ((vu * 37) % 100) * (total / 100);
  for (const r of available) {
    if (x < WEIGHTS[r]) return r;
    x -= WEIGHTS[r];
  }
  return available[0];
}

const pick = (xs) => (xs && xs.length ? xs[Math.floor(Math.random() * xs.length)] : null);
const think = () => sleep(THINK.min + Math.random() * (THINK.max - THINK.min));
const iso = (d) => d.toISOString().slice(0, 10);

function page(session, path, name) {
  guardRequest();
  const res = checkResponse(http.get(`${BASE_URL}${path}`, requestParams(headersFor(session), name)));
  pageTime.add(res.timings.duration, { name });
  check(res, {
    [`${name}: 200`]: (r) => r.status === 200,
    [`${name}: not the login page`]: (r) => !isLoginResponse(r),
  });
  think();
  return res;
}

const SEARCH_TERMS = ["Sharma", "Iyer", "Kapoor", "Meera", "Rohan", "LT-"];

const JOURNEYS = {
  employee: (s) => {
    page(s, "/crm", "dashboard");
    page(s, "/crm/attendance", "attendance: mine");
    page(s, "/crm/leave", "leave: mine");
    if (Math.random() < 0.4) page(s, "/crm/wfh", "wfh: mine");
    page(s, "/crm/tasks", "tasks: mine");
    if (Math.random() < 0.5) page(s, `/crm/employees?q=${pick(SEARCH_TERMS)}`, "employees: search");
    const id = pick(samples.employeeIds);
    if (id && Math.random() < 0.5) page(s, `/crm/employees/${id}`, "employee: profile");
    if (Math.random() < 0.3) page(s, "/crm/notifications", "notifications");
    if (Math.random() < 0.2) page(s, "/crm/calendar", "calendar");
  },
  manager: (s) => {
    page(s, "/crm", "dashboard");
    page(s, "/crm/attendance?tab=team", "attendance: team day");
    page(s, "/crm/leave?tab=approvals", "leave: approvals");
    if (Math.random() < 0.5) page(s, "/crm/wfh?tab=approvals", "wfh: approvals");
    page(s, "/crm/tasks?view=team", "tasks: team");
    if (Math.random() < 0.4) page(s, "/crm/attendance?tab=corrections", "attendance: corrections");
    if (Math.random() < 0.3) page(s, "/crm/leave?tab=calendar", "leave: calendar");
    const id = pick(samples.employeeIds);
    if (id) page(s, `/crm/employees/${id}`, "employee: profile");
  },
  hr: (s) => {
    page(s, "/crm", "dashboard");
    page(s, "/crm/employees", "employees: list");
    page(s, `/crm/employees?q=${pick(SEARCH_TERMS)}`, "employees: search");
    page(s, `/crm/employees?page=${2 + Math.floor(Math.random() * 10)}`, "employees: page N");
    const id = pick(samples.employeeIds);
    if (id) page(s, `/crm/employees/${id}?tab=attendance`, "employee: profile attendance");
    page(s, "/crm/attendance?tab=team", "attendance: team day");
    page(s, "/crm/leave?tab=approvals", "leave: approvals");
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 86400000);
    if (Math.random() < 0.3) page(s, `/crm/reports?r=attendance&from=${iso(from)}&to=${iso(to)}`, "reports: attendance");
    if (__ENV.INCLUDE_EXPORTS === "1" && Math.random() < 0.05) page(s, `/crm/api/reports/attendance?from=${iso(from)}&to=${iso(to)}`, "export: attendance CSV");
  },
  finance: (s) => {
    page(s, "/crm", "dashboard");
    page(s, "/crm/payroll?tab=runs", "payroll: runs");
    page(s, "/crm/payroll?tab=salaries", "payroll: salaries");
    if (Math.random() < 0.3) page(s, "/crm/reports?r=payroll", "reports: payroll");
  },
  super_admin: (s) => {
    page(s, "/crm", "dashboard");
    page(s, "/crm/tasks?view=all", "tasks: all");
    const p = pick(samples.projectIds);
    if (p) page(s, `/crm/tasks/projects/${p}`, "project: detail");
    const t = pick(samples.taskIds);
    if (t) page(s, `/crm/tasks/${t}`, "task: detail");
    if (Math.random() < 0.3) page(s, "/crm/settings/audit", "settings: audit log");
    if (Math.random() < 0.2) page(s, "/crm/reports?r=headcount", "reports: headcount");
    if (__ENV.INCLUDE_EXPORTS === "1" && Math.random() < 0.05) page(s, "/crm/api/employees/export", "export: employees CSV");
  },
};

export function setup() {
  return safeSetup();
}

export default function browse(data) {
  guardIteration(data);
  const role = roleFor(__VU);
  const session = sessionFor(role, __VU);
  group(role, () => JOURNEYS[role](session));
}
