/**
 * Email categories and the CRM events behind admin notifications.
 *
 * Plain data with no server imports, so pages, forms and services share one
 * catalogue. Nothing here is stored except the keys.
 *
 * - An email CATEGORY groups messages in Settings → Email management.
 * - An ADMIN category (the thirteen below) can also be switched on or off and
 *   given recipients by a Super Admin.
 * - An ADMIN EVENT is a real CRM action that already exists and is already
 *   audited. Admin notifications are sent only for the events listed here;
 *   nothing is emailed for any other database change.
 */

export type AdminCategoryKey =
  | "onboarding"
  | "profile_updates"
  | "attendance"
  | "attendance_exceptions"
  | "leave_requests"
  | "leave_decisions"
  | "wfh"
  | "tasks"
  | "projects"
  | "recruitment"
  | "payroll"
  | "documents"
  | "system";

/** Categories that only ever carry employee-facing or test mail (never admin notifications). */
export type EmailOnlyCategoryKey = "account_security" | "birthday" | "test";
export type EmailCategoryKey = AdminCategoryKey | EmailOnlyCategoryKey | "external";

export const ADMIN_CATEGORIES: { key: AdminCategoryKey; label: string; description: string }[] = [
  { key: "onboarding", label: "Employee onboarding and account creation", description: "A new employee record and account is created, directly or by hiring a candidate." },
  { key: "profile_updates", label: "Employee profile updates", description: "Employment or personal details edited, sign-in email changed, an employee deactivated or reactivated." },
  { key: "attendance", label: "Attendance and late arrivals", description: "An employee checks in after their shift's grace period." },
  { key: "attendance_exceptions", label: "Check-in and check-out exceptions", description: "Missed check-outs closed automatically, attendance corrections requested or decided, HR edits to a day's times." },
  { key: "leave_requests", label: "Leave requests", description: "An employee applies for leave." },
  { key: "leave_decisions", label: "Leave approvals and rejections", description: "A leave request is approved or rejected, or approved leave is cancelled." },
  { key: "wfh", label: "Work from home requests", description: "A work-from-home request is submitted, approved or rejected." },
  { key: "tasks", label: "Task assignments and updates", description: "A task is assigned to someone else, or a task is completed." },
  { key: "projects", label: "Project updates", description: "A project is created or its details are changed." },
  { key: "recruitment", label: "Recruitment and applications", description: "A candidate is added, an interview is scheduled, or a candidate is hired." },
  { key: "payroll", label: "Payroll processing and important payroll events", description: "A pay adjustment needs approval, a payroll run is approved or marked paid. Never includes amounts." },
  { key: "documents", label: "Employee document updates", description: "A document is uploaded to or deleted from an employee's record or the company library." },
  { key: "system", label: "System errors and important system alerts", description: "Resend rejects a CRM email, or the automatic check-out job fails." },
];

export const EMAIL_CATEGORIES: { key: EmailCategoryKey; label: string }[] = [
  ...ADMIN_CATEGORIES.map(({ key, label }) => ({ key, label })),
  { key: "account_security", label: "Password resets and security notices" },
  // Sent only to the employee whose birthday it is (services/birthday-wishes.ts); never to admins.
  { key: "birthday", label: "Birthday wishes" },
  { key: "test", label: "Test emails" },
  // Found in the Resend account, but not sent by a CRM event recorded in this log.
  { key: "external", label: "External / Resend" },
];
export const EXTERNAL_SOURCE = "External / Resend";

const ADMIN_KEYS = new Set<string>(ADMIN_CATEGORIES.map((c) => c.key));
const EMAIL_KEYS = new Set<string>(EMAIL_CATEGORIES.map((c) => c.key));
export const isAdminCategory = (v: unknown): v is AdminCategoryKey => typeof v === "string" && ADMIN_KEYS.has(v);
export const isEmailCategory = (v: unknown): v is EmailCategoryKey => typeof v === "string" && EMAIL_KEYS.has(v);
export const categoryLabel = (key: string) => EMAIL_CATEGORIES.find((c) => c.key === key)?.label ?? key;

/**
 * The CRM actions that raise an admin notification. `categories` is usually
 * one; an event listed under two (a hire is both recruitment and onboarding)
 * still produces ONE email per recipient.
 */
export const ADMIN_EVENTS = {
  "employee.created": { categories: ["onboarding"], module: "Employees", label: "Employee account created" },
  "candidate.hired": { categories: ["recruitment", "onboarding"], module: "Recruitment", label: "Candidate hired (employee account created)" },
  "employee.updated": { categories: ["profile_updates"], module: "Employees", label: "Employment record edited" },
  "employee.personal_updated": { categories: ["profile_updates"], module: "Employees", label: "Personal details edited" },
  "user.email_changed": { categories: ["profile_updates"], module: "Employees", label: "Sign-in email changed" },
  "employee.deactivated": { categories: ["profile_updates"], module: "Employees", label: "Employee deactivated" },
  "employee.reactivated": { categories: ["profile_updates"], module: "Employees", label: "Employee reactivated" },
  "attendance.late_check_in": { categories: ["attendance"], module: "Attendance", label: "Late check-in" },
  "attendance.auto_checked_out": { categories: ["attendance_exceptions"], module: "Attendance", label: "Missed check-outs closed automatically" },
  "attendance.correction_requested": { categories: ["attendance_exceptions"], module: "Attendance", label: "Attendance correction requested" },
  "attendance.correction_decided": { categories: ["attendance_exceptions"], module: "Attendance", label: "Attendance correction approved or rejected" },
  "attendance.hr_edited": { categories: ["attendance_exceptions"], module: "Attendance", label: "Attendance edited by HR" },
  "leave.submitted": { categories: ["leave_requests"], module: "Leave", label: "Leave requested" },
  "leave.approved": { categories: ["leave_decisions"], module: "Leave", label: "Leave approved" },
  "leave.rejected": { categories: ["leave_decisions"], module: "Leave", label: "Leave rejected" },
  "leave.cancelled": { categories: ["leave_decisions"], module: "Leave", label: "Approved leave cancelled" },
  "wfh.submitted": { categories: ["wfh"], module: "Work From Home", label: "Work from home requested" },
  "wfh.approved": { categories: ["wfh"], module: "Work From Home", label: "Work from home approved" },
  "wfh.rejected": { categories: ["wfh"], module: "Work From Home", label: "Work from home rejected" },
  "task.assigned": { categories: ["tasks"], module: "Tasks", label: "Task assigned" },
  "task.completed": { categories: ["tasks"], module: "Tasks", label: "Task completed" },
  "project.created": { categories: ["projects"], module: "Projects", label: "Project created" },
  "project.updated": { categories: ["projects"], module: "Projects", label: "Project details changed" },
  "candidate.added": { categories: ["recruitment"], module: "Recruitment", label: "Candidate added" },
  "interview.scheduled": { categories: ["recruitment"], module: "Recruitment", label: "Interview scheduled" },
  "payroll.adjustment_submitted": { categories: ["payroll"], module: "Payroll", label: "Pay adjustment needs approval" },
  "payroll.run_approved": { categories: ["payroll"], module: "Payroll", label: "Payroll run approved" },
  "payroll.run_paid": { categories: ["payroll"], module: "Payroll", label: "Payroll run marked paid" },
  "document.uploaded": { categories: ["documents"], module: "Documents", label: "Document uploaded" },
  "document.deleted": { categories: ["documents"], module: "Documents", label: "Document deleted" },
  "system.email_rejected": { categories: ["system"], module: "System", label: "Resend rejected a CRM email" },
  "system.auto_checkout_failed": { categories: ["system"], module: "System", label: "Automatic check-out job failed" },
} as const satisfies Record<string, { categories: readonly AdminCategoryKey[]; module: string; label: string }>;

export type AdminEventKey = keyof typeof ADMIN_EVENTS;

/** The events mapped to a category, for the settings screen. */
export function eventsForCategory(key: AdminCategoryKey) {
  return (Object.keys(ADMIN_EVENTS) as AdminEventKey[]).filter((e) => (ADMIN_EVENTS[e].categories as readonly string[]).includes(key)).map((e) => ({ key: e, ...ADMIN_EVENTS[e] }));
}

/** Emails the CRM already sent to the people concerned before this feature (unchanged by it). */
export const WORKFLOW_EMAILS: { action: string; category: EmailCategoryKey; module: string; label: string; to: string }[] = [
  { action: "account.invite", category: "onboarding", module: "Employees", label: "Account activation link", to: "The new employee" },
  { action: "account.password_reset", category: "account_security", module: "Account", label: "Password reset link", to: "The account's own address" },
  { action: "account.password_changed", category: "account_security", module: "Account", label: "Password changed confirmation", to: "The account's own address" },
  { action: "leave.submitted", category: "leave_requests", module: "Leave", label: "Leave request needs review", to: "The manager and HR who can approve it" },
  { action: "leave.approved", category: "leave_decisions", module: "Leave", label: "Leave approved", to: "The employee who asked" },
  { action: "leave.rejected", category: "leave_decisions", module: "Leave", label: "Leave rejected", to: "The employee who asked" },
  { action: "wfh.submitted", category: "wfh", module: "Work From Home", label: "WFH request needs review", to: "The manager and HR who can approve it" },
  { action: "wfh.approved", category: "wfh", module: "Work From Home", label: "WFH approved", to: "The employee who asked" },
  { action: "wfh.rejected", category: "wfh", module: "Work From Home", label: "WFH rejected", to: "The employee who asked" },
  { action: "birthday.wish", category: "birthday", module: "Birthdays", label: "Employee birthday wish (automatic, once a year)", to: "The employee whose birthday it is" },
];

export const EMAIL_STATUSES = ["pending", "scheduled", "accepted", "delivered", "delivery_delayed", "bounced", "complained", "failed", "suppressed", "canceled"] as const;
export type EmailStatusKey = (typeof EMAIL_STATUSES)[number];
export const isEmailStatus = (v: unknown): v is EmailStatusKey => typeof v === "string" && (EMAIL_STATUSES as readonly string[]).includes(v);

export const EMAIL_STATUS_LABEL: Record<EmailStatusKey, string> = {
  pending: "Pending",
  accepted: "Accepted by Resend",
  delivered: "Delivered",
  delivery_delayed: "Delivery delayed",
  bounced: "Bounced",
  complained: "Marked as spam",
  failed: "Failed",
  suppressed: "Suppressed (not sent)",
  scheduled: "Scheduled",
  canceled: "Canceled",
};

/**
 * How far along an email is. A status only ever moves to a HIGHER rank, so a
 * late or repeated event can't undo a later one (delayed after delivered,
 * delivered after a spam complaint).
 */
export const EMAIL_STATUS_RANK: Record<EmailStatusKey, number> = { pending: 0, scheduled: 0, accepted: 1, delivery_delayed: 2, delivered: 3, bounced: 4, failed: 4, suppressed: 4, canceled: 4, complained: 5 };
export const statusAdvances = (from: string, to: EmailStatusKey) => !isEmailStatus(from) || EMAIL_STATUS_RANK[to] > EMAIL_STATUS_RANK[from];

/** Resend's `last_event` → the CRM's delivery status. Opened/clicked mean delivered; unknown names map to nothing. */
export function statusFromLastEvent(lastEvent: string | null | undefined): EmailStatusKey | null {
  switch (lastEvent) {
    case "queued":
    case "sent":
      return "accepted";
    case "scheduled":
      return "scheduled";
    case "delivered":
    case "opened":
    case "clicked":
      return "delivered";
    case "delivery_delayed":
      return "delivery_delayed";
    case "bounced":
      return "bounced";
    case "complained":
      return "complained";
    case "failed":
      return "failed";
    case "suppressed":
      return "suppressed";
    case "canceled":
      return "canceled";
    default:
      return null;
  }
}
/** The statuses an email may move on from to reach `to` (everything ranked lower). */
export const statusesBelow = (to: EmailStatusKey) => EMAIL_STATUSES.filter((s) => EMAIL_STATUS_RANK[s] < EMAIL_STATUS_RANK[to]);
