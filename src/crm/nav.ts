import { BIRTHDAY_MANAGER_ROLES, roleAllows } from "@/crm/auth/feature-roles";
import type { Permission, RoleKey } from "@/crm/auth/permissions";

/**
 * Sidebar modules, in the order the spec lists them. `requires` lists
 * permissions of which the user needs at least one; modules without it are
 * open to every employee because everyone has their own records there
 * (own attendance, own payslips, own reviews…). Hiding a link is a UX
 * nicety only — each page and action re-checks on the server.
 */
export type NavKey =
  | "dashboard"
  | "employees"
  | "birthdays"
  | "attendance"
  | "leave"
  | "wfh"
  | "my-work"
  | "tasks"
  | "payroll"
  | "performance"
  | "recruitment"
  | "documents"
  | "calendar"
  | "holidays"
  | "announcements"
  | "reports"
  | "settings";

/** `myWork`: only designers and developers see the module (services/my-work.ts); checked again on the server. */
/** `roles`: only these system roles see the module (crm/auth/feature-roles.ts); checked again on the server. */
export const NAV: { key: NavKey; label: string; href: string; requires?: Permission[]; roles?: readonly RoleKey[]; myWork?: true }[] = [
  { key: "dashboard", label: "Dashboard", href: "/crm" },
  { key: "employees", label: "Employees", href: "/crm/employees" },
  { key: "birthdays", label: "Birthdays", href: "/crm/birthdays", roles: BIRTHDAY_MANAGER_ROLES },
  { key: "attendance", label: "Attendance", href: "/crm/attendance" },
  { key: "leave", label: "Leave Management", href: "/crm/leave" },
  { key: "wfh", label: "Work From Home", href: "/crm/wfh" },
  { key: "my-work", label: "My Work", href: "/crm/my-work", myWork: true },
  { key: "tasks", label: "Tasks & Projects", href: "/crm/tasks" },
  { key: "payroll", label: "Payroll", href: "/crm/payroll" },
  { key: "performance", label: "Performance", href: "/crm/performance" },
  { key: "recruitment", label: "Recruitment", href: "/crm/recruitment", requires: ["recruitment.manage", "onboarding.manage"] },
  { key: "documents", label: "Documents", href: "/crm/documents" },
  { key: "calendar", label: "Calendar", href: "/crm/calendar" },
  { key: "holidays", label: "Holidays", href: "/crm/holidays" },
  { key: "announcements", label: "Announcements", href: "/crm/announcements" },
  { key: "reports", label: "Reports", href: "/crm/reports", requires: ["reports.view_team", "reports.view_all", "payroll.view"] },
  {
    key: "settings",
    label: "Settings",
    href: "/crm/settings",
    requires: ["settings.manage", "roles.manage", "audit.view", "users.invite"],
  },
];

export function visibleNav(permissions: ReadonlySet<Permission>, roleKey?: string, myWork = false) {
  return NAV.filter((n) => (!n.requires || n.requires.some((p) => permissions.has(p))) && (!n.roles || roleAllows(n.roles, roleKey)) && (!n.myWork || myWork)).map(({ key, label, href }) => ({ key, label, href }));
}
