/* global __VU */
/**
 * Authentication and role-permission checks (functional, 1 VU, read-only).
 * Run before every load stage: a load test is meaningless if access rules
 * are broken.
 *
 *   k6 run -e "SESSIONS_FILE=$LT\sessions.json" loadtest/k6/auth.js      ($LT: the private folder, see loadtest/README.md)
 *
 * Checks:
 *  - no cookie or an invalid cookie → the login page;
 *  - each role can open its own pages;
 *  - restricted pages return 404 for roles without the permission (the app
 *    uses notFound() for those), and restricted tabs aren't shown.
 */
import http from "k6/http";
import { check, fail } from "k6";
import { BASE_URL, baseHeaders, REMOTE_OPTIONS, checkResponse, guardIteration, guardRequest, isLoginResponse, requestParams } from "./lib/config.js";
import { hasRole, headersFor, safeSetup, samples, sessionFor } from "./lib/session.js";

export const options = {
  vus: 1,
  iterations: 1,
  thresholds: { checks: ["rate==1"] },
  ...REMOTE_OPTIONS,
};

const get = (path, headers, name) => {
  guardRequest();
  return checkResponse(http.get(`${BASE_URL}${path}`, requestParams(headers, name)));
};

export function setup() {
  return safeSetup();
}

export default function authChecks(data) {
  guardIteration(data);
  if (__VU !== 1) return;

  // Signed out / bad session → login page.
  const anon = get("/crm", baseHeaders(), "anon dashboard");
  check(anon, { "no cookie → login page": (r) => isLoginResponse(r) });
  const bogus = get("/crm/attendance", Object.assign(baseHeaders(), { Cookie: "midis_crm_session=not-a-real-session-token-000000000000000000" }), "bad cookie");
  check(bogus, { "invalid session → login page": (r) => isLoginResponse(r) });

  const emp = sessionFor("employee", 1);
  if (!emp) fail("No employee sessions in SESSIONS_FILE.");
  const eh = headersFor(emp);

  // An employee's own pages.
  for (const [path, name] of [
    ["/crm", "dashboard"],
    ["/crm/attendance", "attendance"],
    ["/crm/leave", "leave"],
    ["/crm/wfh", "wfh"],
    ["/crm/tasks", "tasks"],
    ["/crm/payroll", "payslips"],
  ]) {
    const r = get(path, eh, `employee ${name}`);
    check(r, { [`employee can open ${name}`]: (x) => x.status === 200 && !isLoginResponse(x) });
  }

  // Pages an employee must not open.
  for (const path of ["/crm/settings/audit", "/crm/settings/users", "/crm/settings/roles", "/crm/reports", "/crm/settings/integrations"]) {
    const r = get(path, eh, `employee denied ${path}`);
    check(r, { [`employee gets 404 on ${path}`]: (x) => x.status === 404 });
  }
  // Restricted tabs: falls back to the employee's own view, without the HR/finance tabs.
  const payroll = get("/crm/payroll?tab=runs", eh, "employee payroll runs tab");
  check(payroll, { "employee sees no 'Payroll runs' tab": (x) => x.status === 200 && !x.body.includes("Payroll runs") && !x.body.includes("/crm/payroll?tab=runs") });
  const other = samples.employeeIds.find((id) => id !== emp.employeeId);
  if (other) {
    const prof = get(`/crm/employees/${other}?tab=salary`, eh, "employee other salary tab");
    check(prof, { "employee can't see another employee's salary": (x) => x.status === 200 && !x.body.includes("Salary structure history") });
  }

  // Other roles reach their own areas.
  const roleChecks = [
    ["manager", "/crm/leave?tab=approvals", "Approvals"],
    ["hr", "/crm/employees", "Employees"],
    ["finance", "/crm/payroll?tab=runs", "Payroll runs"],
    ["super_admin", "/crm/settings/audit", "Audit log"],
  ];
  for (const [role, path, text] of roleChecks) {
    if (!hasRole(role)) continue;
    const r = get(path, headersFor(sessionFor(role, 1)), `${role} ${path}`);
    check(r, { [`${role} can open ${path}`]: (x) => x.status === 200 && x.body.includes(text) });
  }
  // A manager is not an admin.
  if (hasRole("manager")) {
    const r = get("/crm/settings/roles", headersFor(sessionFor("manager", 1)), "manager denied roles");
    check(r, { "manager gets 404 on /crm/settings/roles": (x) => x.status === 404 });
  }
}
