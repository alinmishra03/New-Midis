/**
 * End-to-end checks for the email activity log and admin notifications.
 *
 *   npm run crm:test-email
 *
 * SAFETY — this script cannot email anyone and cannot touch a hosted database:
 * - It refuses to start if DATABASE_URL (or VERCEL) is set; it only ever uses
 *   the embedded development database in ./.data/pglite. Run it in a throwaway
 *   copy of the project after `npm run db:migrate && npm run db:seed`.
 * - global fetch is replaced before anything is imported. Calls to Resend are
 *   answered by a local fake; any other outbound request throws.
 * - The Resend key below is a made-up placeholder and every address is on a
 *   domain that does not exist.
 */
import Module from "node:module";

if (process.env.DATABASE_URL || process.env.VERCEL) {
  console.error("Refusing to run: DATABASE_URL/VERCEL is set. This test only runs against the local embedded database.");
  process.exit(2);
}
const FAKE_KEY = "re_FAKE_test_key_not_real_000000";
Object.assign(process.env, { RESEND_API_KEY: FAKE_KEY, EMAIL_FROM: "MIDIS CRM <connect@midis.in>", EMAIL_REPLY_TO: "connect@midis.in", CRM_BASE_URL: "https://crm.invalid-test-host.internal", VERCEL_ENV: "production" });

// Outside Next's bundler, "next/navigation" resolves to its client build, which can't load under the
// react-server condition these scripts use. Point it at Next's own server build instead.
const resolver = Module as unknown as { _resolveFilename: (request: string, ...rest: unknown[]) => string };
const resolveFilename = resolver._resolveFilename;
resolver._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
  return resolveFilename.call(this, request === "next/navigation" ? "next/dist/client/components/navigation.react-server" : request, ...rest);
};

type Call = { to: string; subject: string; key: string | null; body: string };
const calls: Call[] = [];
const authHeaders: string[] = [];
const rejectFor = new Set<string>();
const unavailableFor = new Set<string>();
const byKey = new Map<string, string>();
let seq = 0;
// A fake of Resend's "list sent emails" API (GET /emails), newest first, with cursor pagination.
type Remote = { id: string; to: string[]; from: string; subject: string; created_at: string; last_event: string; scheduled_at: string | null };
const remote: Remote[] = [];
const listCalls: { limit: number; after: string | null; auth: string }[] = [];
let listFailure: { status: number; body: Record<string, unknown>; times: number; headers?: Record<string, string> } | null = null;
function listFake(url: string, init?: RequestInit) {
  const q = new URL(url).searchParams;
  const limit = Number(q.get("limit"));
  const after = q.get("after");
  listCalls.push({ limit, after, auth: (init?.headers as Record<string, string>).Authorization ?? "" });
  if (listFailure && listFailure.times-- > 0) return new Response(JSON.stringify(listFailure.body), { status: listFailure.status, headers: listFailure.headers });
  if (limit < 1 || limit > 100) return new Response(JSON.stringify({ name: "validation_error" }), { status: 422 });
  const start = after ? remote.findIndex((r) => r.id === after) + 1 : 0;
  return new Response(JSON.stringify({ object: "list", has_more: start + limit < remote.length, data: remote.slice(start, start + limit) }), { status: 200 });
}
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("https://api.resend.com/emails?") && init?.method === "GET") return listFake(url, init);
  if (url !== "https://api.resend.com/emails") throw new Error(`Blocked outbound request in test: ${url}`);
  const body = JSON.parse(String(init?.body)) as { to: string[]; subject: string };
  const key = (init?.headers as Record<string, string>)["Idempotency-Key"] ?? null;
  authHeaders.push((init?.headers as Record<string, string>).Authorization ?? "");
  const to = body.to[0]!;
  calls.push({ to, subject: body.subject, key, body: String(init?.body) });
  if (rejectFor.has(to)) return new Response(JSON.stringify({ name: "validation_error", message: "rejected by fake" }), { status: 422 });
  if (unavailableFor.has(to)) return new Response(JSON.stringify({ name: "internal_server_error" }), { status: 500 });
  const id = (key && byKey.get(key)) || `fake-resend-${String(++seq).padStart(4, "0")}`;
  if (key) byKey.set(key, id);
  return new Response(JSON.stringify({ id }), { status: 200 });
}) as typeof fetch;

async function main() {
  const { and, eq, sql } = await import("drizzle-orm");
  const { closeDb, db } = await import("@/crm/db");
  const S = await import("@/crm/db/schema");
  const { ALL_PERMISSIONS } = await import("@/crm/auth/permissions");
  const { ForbiddenError } = await import("@/crm/auth/dal");
  const { issueToken } = await import("@/crm/auth/tokens");
  const { sendEmail } = await import("@/crm/lib/email");
  const { createEmployeeWithAccount } = await import("@/crm/services/accounts");
  const { emailAccessLink } = await import("@/crm/services/account-emails");
  const { deliverAdminNotification } = await import("@/crm/services/admin-notifications");
  const M = await import("@/crm/services/email-management");
  const { createTask } = await import("@/crm/services/tasks");
  const { decideWfh, requestWfh } = await import("@/crm/services/wfh");
  const { emailPasswordChanged, emailRequestDecided, emailRequestSubmitted } = await import("@/crm/services/workflow-emails");
  type Viewer = import("@/crm/auth/dal").Viewer;

  let passed = 0;
  const failures: string[] = [];
  const check = (name: string, cond: unknown, extra?: unknown) => {
    if (cond) passed++;
    else failures.push(`${name}${extra !== undefined ? ` — got ${JSON.stringify(extra)}` : ""}`);
    console.log(`${cond ? "  ok  " : " FAIL "} ${name}`);
  };
  const section = (t: string) => console.log(`\n${t}`);
  const msgs = (where?: ReturnType<typeof and>) => db.select().from(S.emailMessages).where(where);
  const count = async (where?: ReturnType<typeof and>) => (await msgs(where)).length;
  /** Work queued with sendAfterResponse() runs detached in a script: wait until it goes quiet. */
  const settle = async () => {
    let last = -1;
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const n = calls.length + (await count());
      if (n === last && i > 4) return;
      last = n;
    }
  };

  const run = Date.now().toString(36);
  const addr = (n: string) => `${n}.${run}@qa.midis-crm.internal`;
  const mk = async (first: string, roleKey: string, managerId: string | null = null) => {
    const c = await createEmployeeWithAccount({ email: addr(first.toLowerCase()), firstName: first, lastName: "Tester", roleKey, managerId }, null);
    await db.update(S.users).set({ status: "active" }).where(eq(S.users.id, c.userId));
    return c;
  };
  const viewerFor = async (userId: string): Promise<Viewer> => {
    const u = (await db.query.users.findFirst({ where: eq(S.users.id, userId) }))!;
    const role = (await db.query.roles.findFirst({ where: eq(S.roles.id, u.roleId) }))!;
    const perms = await db.select({ key: S.rolePermissions.permissionKey }).from(S.rolePermissions).where(eq(S.rolePermissions.roleId, u.roleId));
    const e = (await db.query.employees.findFirst({ where: eq(S.employees.userId, userId) }))!;
    return {
      userId,
      sessionId: "test",
      email: u.email,
      role: { id: role.id, key: role.key, name: role.name },
      permissions: new Set(role.key === "super_admin" ? ALL_PERMISSIONS : (perms.map((p) => p.key) as typeof ALL_PERMISSIONS)),
      theme: "system",
      employee: { id: e.id, firstName: e.firstName, lastName: e.lastName, fullName: `${e.firstName} ${e.lastName}`, employeeCode: e.employeeCode, photoFileId: null, departmentId: e.departmentId, managerId: e.managerId },
    };
  };

  const sa = await mk("Admin", "super_admin");
  const hr = await mk("Hira", "hr");
  const fin = await mk("Fin", "finance");
  const mgr = await mk("Mona", "manager");
  const emp = await mk("Esha", "employee", mgr.employeeId);
  const [vSa, vHr, vFin, vMgr, vEmp] = await Promise.all([sa, hr, fin, mgr, emp].map((x) => viewerFor(x.userId)));
  const baseline = await count();

  /* ------------------------------------------------------------------ */
  section("1. Existing templates still send, and each send is logged");
  let r = await emailAccessLink(emp.userId, "invite", emp.invite.token, sa.userId);
  let [row] = await msgs(eq(S.emailMessages.entityId, emp.userId));
  check("invitation accepted by (fake) Resend", r.ok && calls.length === 1);
  check("invitation recipient unchanged (the employee's own address)", calls[0]?.to === addr("esha"));
  check("invitation subject from the existing template", /^Activate your .* employee portal account$/.test(calls[0]?.subject ?? ""), calls[0]?.subject);
  check("logged: category onboarding / Employees / account.invite / workflow", row?.category === "onboarding" && row.module === "Employees" && row.action === "account.invite" && row.audience === "workflow", row);
  check("logged: status accepted (not delivered) with the Resend id", row?.status === "accepted" && r.ok && row.providerMessageId === r.id && !!row.acceptedAt && row.deliveredAt === null, row?.status);
  check("logged: originating record and actor", row?.entityType === "user" && row.entityId === emp.userId && row.actorUserId === sa.userId);
  check("logged: HTTP status 200, no error", row?.httpStatus === 200 && row.errorMessage === null);
  let events = await db.select().from(S.emailEvents).where(eq(S.emailEvents.emailId, row!.id));
  check("history: crm.queued then crm.accepted", events.map((e) => e.type).join(",") === "crm.queued,crm.accepted", events.map((e) => e.type));

  section("2. No duplicate sends, no duplicate records");
  r = await emailAccessLink(emp.userId, "invite", emp.invite.token, sa.userId);
  check("repeat of the same invitation is not sent again", calls.length === 1 && r.ok && r.deduplicated === true);
  check("still exactly one activity record", (await count(eq(S.emailMessages.entityId, emp.userId))) === 1);
  events = await db.select().from(S.emailEvents).where(eq(S.emailEvents.emailId, row!.id));
  check("the blocked repeat is noted in the history", events.some((e) => e.type === "crm.duplicate_suppressed"));

  const reset = await issueToken(emp.userId, "password_reset", null);
  r = await emailAccessLink(emp.userId, "password_reset", reset.token, null);
  [row] = await msgs(eq(S.emailMessages.action, "account.password_reset"));
  check("password reset: sent, category account_security", r.ok && row?.category === "account_security" && row.module === "Account");
  await emailPasswordChanged(emp.userId, "change", "evt-1");
  [row] = await msgs(eq(S.emailMessages.action, "account.password_changed"));
  check("password changed: sent and logged", row?.status === "accepted" && row.recipient === addr("esha"));
  const dump = JSON.stringify([await msgs(), await db.select().from(S.emailEvents)]);
  check("log holds no API key, token, link or body", !dump.includes(FAKE_KEY) && !dump.includes(emp.invite.token) && !dump.includes(reset.token) && !dump.includes("set-password") && !dump.includes("<html"));
  check("the API key is only ever sent to Resend in the Authorization header", calls.every((c) => !c.body.includes(FAKE_KEY)));

  /* ------------------------------------------------------------------ */
  section("3. Failures are logged");
  const log = { category: "test", audience: "test", module: "Settings", action: "email.test" } as const;
  rejectFor.add(addr("bad"));
  let before = calls.length;
  let res = await sendEmail({ to: addr("bad"), subject: "T", text: "t", html: "<body>t</body>", idempotencyKey: `t-reject-${run}`, log });
  [row] = await msgs(eq(S.emailMessages.idempotencyKey, `t-reject-${run}`));
  check("rejected by Resend → failed, reason rejected, HTTP 422, no Resend id", !res.ok && row?.status === "failed" && row.errorReason === "rejected" && row.httpStatus === 422 && row.providerMessageId === null, row);
  check("failure has a readable error message", !!row?.errorMessage && row.errorMessage.includes("validation_error"), row?.errorMessage);
  rejectFor.delete(addr("bad"));
  res = await sendEmail({ to: addr("bad"), subject: "T", text: "t", html: "<body>t</body>", idempotencyKey: `t-reject-${run}`, log });
  const again = await msgs(eq(S.emailMessages.idempotencyKey, `t-reject-${run}`));
  check("retry after a failure: same record, attempt 2, now accepted", res.ok && again.length === 1 && again[0]!.attempts === 2 && again[0]!.status === "accepted" && again[0]!.errorMessage === null, again[0]);
  check("retry made exactly one more API call", calls.length === before + 2);

  unavailableFor.add(addr("down"));
  res = await sendEmail({ to: addr("down"), subject: "T", text: "t", html: "<body>t</body>", log });
  [row] = await msgs(eq(S.emailMessages.recipient, addr("down")));
  check("Resend 5xx → failed, reason unavailable, HTTP 500", !res.ok && row?.status === "failed" && row.errorReason === "unavailable" && row.httpStatus === 500);

  before = calls.length;
  res = await sendEmail({ to: "someone@example.com", subject: "T", text: "t", html: "<body>t</body>", log });
  [row] = await msgs(eq(S.emailMessages.recipient, "someone@example.com"));
  check("reserved address in production: never sent, logged as suppressed", !res.ok && calls.length === before && row?.status === "suppressed");
  res = await sendEmail({ to: "not-an-address", subject: "T", text: "t", html: "<body>t</body>", log });
  check("invalid address: never sent, logged as failed", !res.ok && calls.length === before && (await count(eq(S.emailMessages.errorReason, "invalid_recipient"))) === 1);
  const savedKey = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  res = await sendEmail({ to: addr("nokey"), subject: "T", text: "t", html: "<body>t</body>", log });
  process.env.RESEND_API_KEY = savedKey;
  check("email not configured: never sent, logged as failed (not_configured)", !res.ok && calls.length === before && (await count(eq(S.emailMessages.errorReason, "not_configured"))) === 1);

  process.env.VERCEL_ENV = "preview";
  res = await sendEmail({ to: addr("preview"), subject: "Hello", text: "t", html: "<body>t</body>", log });
  process.env.VERCEL_ENV = "production";
  [row] = await msgs(eq(S.emailMessages.intendedRecipient, addr("preview")));
  check("outside production: redirected to the test mailbox, never to the recipient", res.ok && calls.at(-1)?.to === "connect@midis.in" && calls.at(-1)?.subject === "[Preview] Hello");
  check("the redirect is recorded (actual + intended recipient)", row?.recipient === "connect@midis.in" && row.intendedRecipient === addr("preview") && row.subject === "[Preview] Hello", row);

  /* ------------------------------------------------------------------ */
  section("4. CRM modules map to the right categories (no admin recipients configured yet)");
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  before = calls.length;
  await requestWfh(vEmp, { startDate: day(3), endDate: day(3), reason: "Plumber visit" });
  await settle();
  let wfh = (await db.select().from(S.wfhRequests).where(eq(S.wfhRequests.employeeId, emp.employeeId)))[0]!;
  let rows = await msgs(eq(S.emailMessages.entityId, wfh.id));
  const approverSet = [addr("mona"), addr("hira"), addr("admin")].sort().join();
  check("WFH request → one email each to the manager, HR and Super Admin (existing recipients)", rows.map((x) => x.recipient).sort().join() === approverSet, rows.map((x) => x.recipient));
  check("WFH request logged as wfh / Work From Home / wfh.submitted / workflow", rows.every((x) => x.category === "wfh" && x.module === "Work From Home" && x.action === "wfh.submitted" && x.audience === "workflow"));
  check("with no admin recipients configured, no admin notification is sent", (await count(eq(S.emailMessages.audience, "admin"))) === 0 && calls.length === before + 3);
  await decideWfh(vMgr, wfh.id, true, "ok");
  await settle();
  rows = await msgs(and(eq(S.emailMessages.entityId, wfh.id), eq(S.emailMessages.action, "wfh.approved")));
  check("WFH approval → one email to the employee only", rows.length === 1 && rows[0]!.recipient === addr("esha") && rows[0]!.category === "wfh");

  const leaveType = (await db.select().from(S.leaveTypes).limit(1))[0]!;
  const [leave] = await db.insert(S.leaveRequests).values({ employeeId: emp.employeeId, leaveTypeId: leaveType.id, startDate: day(10), endDate: day(11), days: "2", reason: "Private medical reason" }).returning();
  await emailRequestSubmitted("leave", leave!.id, emp.userId);
  rows = await msgs(eq(S.emailMessages.entityId, leave!.id));
  check("leave request → approvers, category leave_requests / Leave / leave.submitted", rows.length === 3 && rows.every((x) => x.category === "leave_requests" && x.module === "Leave" && x.action === "leave.submitted"));
  await db.update(S.leaveRequests).set({ status: "rejected", approverId: mgr.userId, decisionComment: "no" }).where(eq(S.leaveRequests.id, leave!.id));
  await emailRequestDecided("leave", leave!.id, false, mgr.userId);
  rows = await msgs(and(eq(S.emailMessages.entityId, leave!.id), eq(S.emailMessages.action, "leave.rejected")));
  check("leave rejection → the employee, category leave_decisions", rows.length === 1 && rows[0]!.recipient === addr("esha") && rows[0]!.category === "leave_decisions");

  /* ------------------------------------------------------------------ */
  section("5. Permissions: Super Admin only (checked at the data, not the navigation)");
  const others: [string, Viewer][] = [["HR", vHr!], ["Finance", vFin!], ["Manager", vMgr!], ["Employee", vEmp!]];
  const guarded: [string, (v: Viewer) => Promise<unknown>][] = [
    ["list email activity", (v) => M.listEmails(v, { page: 1 })],
    ["read email statistics", (v) => M.emailStats(v, {})],
    ["open an email's detail", (v) => M.getEmail(v, row!.id)],
    ["read notification settings", (v) => M.getNotificationSettings(v)],
    ["add a recipient", (v) => M.addRecipient(v, { email: addr("intruder"), name: null, categories: ["system"] })],
    ["edit a recipient", (v) => M.updateRecipient(v, sa.userId, { name: null, isActive: true, categories: [] })],
    ["remove a recipient", (v) => M.removeRecipient(v, sa.userId)],
    ["change a recipient's address", (v) => M.updateRecipient(v, sa.userId, { email: addr("intruder2"), name: null, isActive: true, categories: [] })],
    ["enable/disable a category", (v) => M.setCategoryEnabled(v, "system", false)],
  ];
  for (const [what, fn] of guarded) {
    const outcomes = await Promise.all(others.map(([, v]) => fn(v).then(() => "allowed", (e) => (e instanceof ForbiddenError ? "forbidden" : `error:${e}`))));
    check(`HR, Finance, Manager and Employee cannot ${what}`, outcomes.every((o) => o === "forbidden"), outcomes);
  }
  check("nothing was changed by the refused calls", (await db.select().from(S.adminNotificationRecipients)).length === 0 && (await db.select().from(S.adminNotificationCategories)).length === 0);
  check("Super Admin can read activity, statistics and settings", (await M.listEmails(vSa!, { page: 1 })).total > 0 && (await M.getNotificationSettings(vSa!)).categories.length === 13);

  /* ------------------------------------------------------------------ */
  section("6. Admin notification recipients");
  const bad = async (email: string) => M.addRecipient(vSa!, { email, name: null, categories: [] }).then(() => "added", () => "refused");
  check("invalid and reserved addresses are refused", (await bad("nope")) === "refused" && (await bad("a@b")) === "refused" && (await bad("x@example.com")) === "refused" && (await bad("a b@c.com")) === "refused");
  check("unknown category is refused", (await M.addRecipient(vSa!, { email: addr("zz"), name: null, categories: ["nonsense"] }).then(() => "added", () => "refused")) === "refused");
  await M.addRecipient(vSa!, { email: `  Ops.${run}@QA.Midis-CRM.internal `, name: "Ops mailbox", categories: ["wfh", "leave_requests", "tasks", "recruitment", "onboarding"] });
  await M.addRecipient(vSa!, { email: addr("audit"), name: null, categories: ["leave_requests", "system"] });
  await M.addRecipient(vSa!, { email: addr("hira"), name: "HR (also an approver)", categories: ["wfh"] });
  const settings = await M.getNotificationSettings(vSa!);
  const ops = settings.recipients.find((x) => x.email === addr("ops"))!;
  check("addresses are trimmed and lower-cased", !!ops && settings.recipients.length === 3);
  check("the same address can't be added twice (any letter case)", (await bad(addr("ops").toUpperCase())) === "refused" && (await M.getNotificationSettings(vSa!)).recipients.length === 3);
  check("settings show recipients per category and active status", settings.categories.find((c) => c.key === "wfh")!.sending === true && settings.categories.find((c) => c.key === "payroll")!.sending === false && settings.categories.find((c) => c.key === "leave_requests")!.recipients.length === 2);
  const audits = await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityType, "email_settings"));
  check("each change is in the audit log, with the address masked", audits.length === 3 && audits.every((a) => a.action === "email.recipient_add" && a.actorUserId === sa.userId && !JSON.stringify(a).includes(addr("ops"))), audits.map((a) => a.summary));

  before = calls.length;
  await requestWfh(vEmp, { startDate: day(20), endDate: day(20), reason: "Second request" });
  await settle();
  wfh = (await db.select().from(S.wfhRequests).where(and(eq(S.wfhRequests.employeeId, emp.employeeId), eq(S.wfhRequests.startDate, day(20)))))[0]!;
  rows = await msgs(eq(S.emailMessages.entityId, wfh.id));
  let admin = rows.filter((x) => x.audience === "admin");
  check("existing approver emails are unchanged by admin recipients", rows.filter((x) => x.audience === "workflow").map((x) => x.recipient).sort().join() === approverSet);
  check("the WFH admin notification goes to the subscribed address", admin.length === 1 && admin[0]!.recipient === addr("ops") && admin[0]!.category === "wfh" && admin[0]!.action === "wfh.submitted", admin.map((x) => x.recipient));
  check("an approver who is also an admin recipient is emailed once, not twice", calls.slice(before).filter((c) => c.to === addr("hira")).length === 1);
  check("an address not subscribed to the category gets nothing", !calls.slice(before).some((c) => c.to === addr("audit")));
  check("the admin email leaves out the request's reason", !calls.slice(before).filter((c) => c.to === addr("ops")).some((c) => c.body.includes("Second request")));

  const [leave2] = await db.insert(S.leaveRequests).values({ employeeId: emp.employeeId, leaveTypeId: leaveType.id, startDate: day(30), endDate: day(30), days: "1", reason: "Private medical reason" }).returning();
  before = calls.length;
  await emailRequestSubmitted("leave", leave2!.id, emp.userId);
  admin = (await msgs(eq(S.emailMessages.entityId, leave2!.id))).filter((x) => x.audience === "admin");
  check("multiple recipients of one category each get one email", admin.map((x) => x.recipient).sort().join() === [addr("audit"), addr("ops")].sort().join() && admin.every((x) => x.category === "leave_requests"));
  check("the admin email leaves out the leave reason", !calls.slice(before).filter((c) => c.to === addr("ops")).some((c) => c.body.includes("medical")));
  const n = calls.length;
  await emailRequestSubmitted("leave", leave2!.id, emp.userId);
  check("re-running the same event sends nothing more (no duplicates)", calls.length === n && (await count(eq(S.emailMessages.entityId, leave2!.id))) === 5);

  section("7. Disabled categories and paused recipients");
  await M.setCategoryEnabled(vSa!, "wfh", false);
  before = calls.length;
  await requestWfh(vEmp, { startDate: day(40), endDate: day(40), reason: "Third" });
  await settle();
  wfh = (await db.select().from(S.wfhRequests).where(and(eq(S.wfhRequests.employeeId, emp.employeeId), eq(S.wfhRequests.startDate, day(40)))))[0]!;
  rows = await msgs(eq(S.emailMessages.entityId, wfh.id));
  check("disabled category sends no admin notification", rows.filter((x) => x.audience === "admin").length === 0);
  check("disabling a category doesn't touch the approver emails", rows.filter((x) => x.audience === "workflow").length === 3 && calls.length === before + 3);
  check("the settings screen shows the category as not sending", (await M.getNotificationSettings(vSa!)).categories.find((c) => c.key === "wfh")!.enabled === false);
  await M.setCategoryEnabled(vSa!, "wfh", true);
  await M.updateRecipient(vSa!, ops.id, { name: "Ops mailbox", isActive: false, categories: ops.categories });
  before = calls.length;
  await deliverAdminNotification("wfh.submitted", { entityType: "wfh", entityId: `paused-${run}`, actorUserId: null, headline: "x" });
  check("a paused address receives nothing", !calls.slice(before).some((c) => c.to === addr("ops")));
  await M.updateRecipient(vSa!, ops.id, { name: "Ops mailbox", isActive: true, categories: ops.categories });

  section("8. One email per recipient, and no notification loops");
  before = calls.length;
  const hired = await deliverAdminNotification("candidate.hired", { entityType: "employee", entityId: `hire-${run}`, actorUserId: sa.userId, headline: "Hired" });
  check("an event in two categories (hire = recruitment + onboarding) sends one email per recipient", hired.sent === 1 && calls.length === before + 1 && calls.at(-1)?.to === addr("ops"));
  await deliverAdminNotification("candidate.hired", { entityType: "employee", entityId: `hire-${run}`, actorUserId: sa.userId, headline: "Hired" });
  check("the same admin event twice sends once", calls.length === before + 1);

  before = calls.length;
  const task = await createTask(vMgr!, { title: "Quarterly report", description: null, projectId: null, assigneeId: emp.employeeId, priority: "high", dueDate: null });
  await settle();
  rows = await msgs(eq(S.emailMessages.entityId, task.id));
  check("Tasks module: assigning a task notifies the tasks category only", rows.length === 1 && rows[0]!.category === "tasks" && rows[0]!.module === "Tasks" && rows[0]!.action === "task.assigned" && rows[0]!.recipient === addr("ops"));
  check("the employee is not emailed about the task (in-app only, as before)", !calls.slice(before).some((c) => c.to === addr("esha")));

  rejectFor.add(addr("audit"));
  const sysBefore = await count(eq(S.emailMessages.action, "system.email_rejected"));
  await deliverAdminNotification("leave.submitted", { entityType: "leave", entityId: `loop-${run}`, actorUserId: null, headline: "x" });
  await settle();
  check("a rejected ADMIN notification is logged as failed", (await count(and(eq(S.emailMessages.entityId, `loop-${run}`), eq(S.emailMessages.status, "failed")))) === 1);
  check("…and raises no further alert (no loop)", (await count(eq(S.emailMessages.action, "system.email_rejected"))) === sysBefore);
  rejectFor.delete(addr("audit"));
  rejectFor.add(addr("fin"));
  for (const evt of ["evt-a", "evt-b"]) await emailPasswordChanged(fin.userId, "change", evt);
  await settle();
  rows = await msgs(eq(S.emailMessages.action, "system.email_rejected"));
  check("a rejected EMPLOYEE email raises one system alert, not one per failure", rows.length === sysBefore + 1 && rows.at(-1)!.recipient === addr("audit") && rows.at(-1)!.category === "system", rows.length);
  rejectFor.delete(addr("fin"));

  /* ------------------------------------------------------------------ */
  section("9. Dashboard queries: filters, limits, honest statistics");
  const all = await M.listEmails(vSa!, { page: 1 });
  const total = await count();
  check("pagination: at most 25 rows a page, total counts everything", all.rows.length <= 25 && all.pageSize === 25 && all.total === total && total > 25, { total, page: all.rows.length });
  const p2 = await M.listEmails(vSa!, { page: 2 });
  check("page 2 continues without overlap", p2.rows.length > 0 && !p2.rows.some((x) => all.rows.some((y) => y.id === x.id)));
  check("search by recipient", (await M.listEmails(vSa!, { q: addr("audit"), page: 1 })).rows.every((x) => x.recipient === addr("audit")));
  check("search by subject", (await M.listEmails(vSa!, { q: "Quarterly report", page: 1 })).total === 1);
  check("filter by category", (await M.listEmails(vSa!, { category: "tasks", page: 1 })).rows.every((x) => x.category === "tasks"));
  check("filter by status", (await M.listEmails(vSa!, { status: "failed", page: 1 })).rows.every((x) => x.status === "failed"));
  check("filter by date range", (await M.listEmails(vSa!, { from: "2000-01-01", to: "2000-01-02", page: 1 })).total === 0 && (await M.listEmails(vSa!, { from: day(0), to: day(0), page: 1 })).total > 0);
  check("malformed filters are ignored, not sent to the database", (await M.listEmails(vSa!, { category: "'; drop table", status: "x", from: "2026-13-45", page: -5 })).total === total);
  const stats = await M.emailStats(vSa!, {});
  const accepted = await count(sql`${S.emailMessages.providerMessageId} is not null`);
  check("statistics: total and accepted match the records", stats.total === total && stats.accepted === accepted && stats.failed > 0, stats);
  check("statistics: nothing is reported as delivered, bounced, opened or clicked without a webhook", stats.delivered === 0 && stats.bounced === 0 && stats.opened === 0 && stats.clicked === 0 && stats.webhookActive === false);
  check("statistics: rates and delayed/complaints are 'unknown' (null), not zero, without webhook events", stats.deliveryRate === null && stats.opensTracked === false && stats.clicksTracked === false && stats.failureRate !== null && stats.failureRate > 0, stats);
  check("every accepted email has a unique Resend id to match webhook events on", new Set((await msgs(sql`${S.emailMessages.providerMessageId} is not null`)).map((x) => x.providerMessageId)).size === accepted);
  const detail = await M.getEmail(vSa!, all.rows[0]!.id);
  check("detail view returns the message with its history", !!detail && detail.events.length >= 2);
  check("detail view ignores malformed ids", (await M.getEmail(vSa!, "not-a-uuid")) === null);

  /* ------------------------------------------------------------------ */
  section("10. Resend webhook: signature, idempotency, status updates");
  const { createHmac, randomBytes } = await import("node:crypto");
  const { POST: webhook } = await import("@/app/api/webhooks/resend/route");
  const hookKey = randomBytes(24); // made up for this run; never a real signing secret
  let evtSeq = 0;
  const hook = async (type: string, emailId: string, o: { id?: string; key?: Buffer; ts?: number; extra?: Record<string, unknown>; tamper?: boolean; at?: string } = {}) => {
    const id = o.id ?? `msg_test_${run}_${++evtSeq}`;
    const ts = String(o.ts ?? Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type, created_at: o.at ?? new Date().toISOString(), data: { email_id: emailId, to: ["x@qa.midis-crm.internal"], click: { link: "https://secret-link.invalid/x", ipAddress: "203.0.113.9" }, ...o.extra } });
    const sig = createHmac("sha256", o.key ?? hookKey).update(`${id}.${ts}.${body}`).digest("base64");
    const res = await webhook(new Request("http://localhost/api/webhooks/resend", { method: "POST", headers: { "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` }, body: o.tamper ? body.replace("email_id", "email_id ") : body }));
    return res.status;
  };
  const target = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.action, "account.invite"))))[0]!;
  const one = async (id: string) => (await msgs(eq(S.emailMessages.id, id)))[0]!;
  const hookEvents = async () => (await db.select().from(S.emailEvents).where(eq(S.emailEvents.source, "resend_webhook"))).length;

  delete process.env.RESEND_WEBHOOK_SECRET;
  check("no signing secret configured → every event refused (503), nothing stored", (await hook("email.delivered", target.providerMessageId!)) === 503 && (await hookEvents()) === 0 && (await one(target.id)).status === "accepted");
  process.env.RESEND_WEBHOOK_SECRET = `whsec_${hookKey.toString("base64")}`;
  check("wrong signature → 401, nothing stored", (await hook("email.delivered", target.providerMessageId!, { key: randomBytes(24) })) === 401 && (await hookEvents()) === 0);
  check("body changed after signing → 401", (await hook("email.delivered", target.providerMessageId!, { tamper: true })) === 401 && (await hookEvents()) === 0);
  check("stale timestamp (replay) → 401", (await hook("email.delivered", target.providerMessageId!, { ts: Math.floor(Date.now() / 1000) - 3600 })) === 401 && (await hookEvents()) === 0);
  const unsigned = await webhook(new Request("http://localhost/api/webhooks/resend", { method: "POST", body: "{}" }));
  check("no signature headers → 401", unsigned.status === 401 && (await one(target.id)).status === "accepted");
  check("before any verified event, nothing is reported as delivered", (await M.emailStats(vSa!, {})).webhookActive === false);

  check("verified email.sent → stored, status stays accepted", (await hook("email.sent", target.providerMessageId!)) === 200 && (await one(target.id)).status === "accepted" && (await hookEvents()) === 1);
  check("verified email.delivered → status delivered with a delivery time", (await hook("email.delivered", target.providerMessageId!, { id: `dup-${run}` })) === 200 && (await one(target.id)).status === "delivered" && !!(await one(target.id)).deliveredAt);
  const firstDelivered = (await one(target.id)).deliveredAt!.getTime();
  check("the same event redelivered → acknowledged, stored once", (await hook("email.delivered", target.providerMessageId!, { id: `dup-${run}` })) === 200 && (await hookEvents()) === 2 && (await one(target.id)).deliveredAt!.getTime() === firstDelivered);
  check("a late 'delayed' event can't move delivered backwards", (await hook("email.delivery_delayed", target.providerMessageId!)) === 200 && (await one(target.id)).status === "delivered");
  await hook("email.opened", target.providerMessageId!);
  await hook("email.opened", target.providerMessageId!);
  await hook("email.clicked", target.providerMessageId!);
  let t = await one(target.id);
  check("opens and clicks are counted (2 opens, 1 click), status still delivered", t.openCount === 2 && t.clickCount === 1 && !!t.firstOpenedAt && !!t.firstClickedAt && t.status === "delivered", { o: t.openCount, c: t.clickCount });
  const hookDump = JSON.stringify(await db.select().from(S.emailEvents).where(eq(S.emailEvents.source, "resend_webhook")));
  check("clicked link and IP address are not stored", !hookDump.includes("secret-link") && !hookDump.includes("203.0.113.9"));

  const second = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.action, "wfh.submitted"))))[0]!;
  await hook("email.delivery_delayed", second.providerMessageId!);
  check("delayed → status delivery_delayed", (await one(second.id)).status === "delivery_delayed");
  await hook("email.bounced", second.providerMessageId!, { extra: { bounce: { type: "Permanent", subType: "General", message: "Mailbox does not exist" } } });
  t = await one(second.id);
  check("bounced → status bounced with the reason", t.status === "bounced" && !!t.bouncedAt && t.errorMessage === "Mailbox does not exist", t.status);
  const third = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.action, "leave.submitted"))))[0]!;
  await hook("email.complained", third.providerMessageId!);
  await hook("email.delivered", third.providerMessageId!);
  check("spam complaint is kept even if 'delivered' arrives after it", (await one(third.id)).status === "complained" && !!(await one(third.id)).deliveredAt);
  const fourth = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.action, "wfh.approved"))))[0]!;
  await hook("email.failed", fourth.providerMessageId!, { extra: { failed: { reason: "reached_daily_quota" } } });
  check("email.failed → status failed with Resend's reason", (await one(fourth.id)).status === "failed" && (await one(fourth.id)).errorMessage === "reached_daily_quota");

  const evBefore = await hookEvents();
  const outside = (await hook("email.delivered", "not-a-crm-email")) === 200 ? (await msgs(eq(S.emailMessages.providerMessageId, "not-a-crm-email")))[0] : undefined;
  check("event for an email the CRM didn't send → kept as External / Resend, not given a CRM module", !!outside && outside.audience === "external" && outside.category === "external" && outside.module === "External / Resend" && outside.status === "delivered" && (await hookEvents()) === evBefore + 1, outside?.status);
  check("unknown event type → acknowledged, nothing stored", (await hook("contact.created", target.providerMessageId!)) === 200 && (await hookEvents()) === evBefore + 1);
  const sup = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.audience, "workflow"))))[0]!;
  await hook("email.suppressed", sup.providerMessageId!, { extra: { suppressed: { type: "OnAccountSuppressionList", message: "Address is on the suppression list" } } });
  check("email.suppressed → status suppressed with Resend's reason", (await one(sup.id)).status === "suppressed" && (await one(sup.id)).errorMessage === "Address is on the suppression list", (await one(sup.id)).status);
  check("email.scheduled for an unknown email → scheduled, not counted as accepted", (await hook("email.scheduled", `sched-${run}`)) === 200 && (await msgs(eq(S.emailMessages.providerMessageId, `sched-${run}`)))[0]?.status === "scheduled" && (await msgs(eq(S.emailMessages.providerMessageId, `sched-${run}`)))[0]?.acceptedAt === null);
  const ooo = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.audience, "workflow"))))[0]!;
  const tNew = new Date(Date.now() - 60_000).toISOString();
  const tOld = new Date(Date.now() - 3_600_000).toISOString();
  await hook("email.delivered", ooo.providerMessageId!, { at: tNew });
  await hook("email.sent", ooo.providerMessageId!, { at: tOld });
  t = await one(ooo.id);
  check("out-of-order events: an older event arriving late changes neither the status nor the latest event", t.status === "delivered" && t.lastEvent === "delivered" && t.deliveredAt?.toISOString() === tNew, { s: t.status, l: t.lastEvent });
  const oooEvents = (await M.getEmail(vSa!, ooo.id))!.events.filter((x) => x.source === "resend_webhook");
  check("events keep their original timestamps and are listed in the order they happened", oooEvents.length === 2 && oooEvents[0]!.type === "email.sent" && oooEvents[0]!.occurredAt.toISOString() === tOld && oooEvents[1]!.type === "email.delivered");
  const live = await M.emailStats(vSa!, {});
  check("dashboard statistics now come from webhook events", live.webhookActive === true && live.delivered === 3 && live.bounced === 1 && live.opened === 1 && live.clicked === 1, live);
  check("statistics: delayed, complaints and rates are calculated from the recorded events", live.complained === 1 && live.delayed === 0 && live.opensTracked && live.clicksTracked && live.deliveryRate === Math.round((live.delivered / live.accepted) * 1000) / 10 && live.failureRate === Math.round(((live.sendFailed + live.bounced) / live.total) * 1000) / 10, live);
  check("the Authorization header carries the configured API key on every send", authHeaders.length === calls.length && authHeaders.every((h) => h === `Bearer ${FAKE_KEY}`));
  const hist = await M.getEmail(vSa!, target.id);
  check("the email's history shows CRM and Resend events together", !!hist && hist.events.filter((e) => e.source === "resend_webhook").length === 6 && hist.events.some((e) => e.source === "crm"), hist?.events.length);
  check("the signing secret is nowhere in the database", !JSON.stringify([await msgs(), await db.select().from(S.emailEvents)]).includes(hookKey.toString("base64")));

  /* ------------------------------------------------------------------ */
  section("11. Resend history synchronisation (mocked Resend list API)");
  const Sync = await import("@/crm/services/email-sync");
  const syncDenied = await Promise.all(others.flatMap(([, v]) => [Sync.syncResendEmails(v), Sync.getSyncState(v)].map((p) => p.then(() => "allowed", (e) => (e instanceof ForbiddenError ? "forbidden" : `error:${e}`)))));
  check("HR, Finance, Manager and Employee cannot synchronise or read the sync state", syncDenied.every((o) => o === "forbidden") && listCalls.length === 0, syncDenied);
  check("before any synchronisation: never synchronised", (await Sync.getSyncState(vSa!)).lastSuccessAt === null);

  const fifth = (await msgs(and(eq(S.emailMessages.status, "accepted"), eq(S.emailMessages.audience, "admin"))))[0]!;
  const ext = (i: number, last_event: string, to?: string[]): Remote => ({ id: `ext-${run}-${i}`, to: to ?? [`person${i}.${run}@qa.midis-crm.internal`], from: "Website <hello@midis.in>", subject: `External ${run} ${i}`, created_at: "2026-04-03 22:13:42.674981+00", last_event, scheduled_at: null });
  const own = (r: { providerMessageId: string | null; recipient: string; subject: string }, last_event: string): Remote => ({ id: r.providerMessageId!, to: [r.recipient], from: "MIDIS CRM <connect@midis.in>", subject: r.subject, created_at: "2026-12-01 10:00:00.000000+00", last_event, scheduled_at: null });
  remote.push(ext(1, "delivered"), ext(2, "bounced"), own(target, "clicked"), ext(3, "opened"), ext(4, "delivery_delayed"), ext(5, "scheduled"), ext(6, "complained"), ext(7, "sent"), own(fifth, "delivered"), ext(8, "suppressed"), ext(9, "delivered", [`a.${run}@qa.midis-crm.internal`, `b.${run}@qa.midis-crm.internal`]));
  const extRows = () => msgs(sql`${S.emailMessages.subject} like ${`External ${run} %`}`);
  const byPid = async (pid: string) => (await msgs(eq(S.emailMessages.providerMessageId, pid)))[0]!;

  let sy = await Sync.syncResendEmails(vSa!, { pageSize: 4, maxPages: 2 });
  check("first run reads a bounded number of pages and says more remain", sy.ok && sy.pages === 2 && sy.fetched === 8 && sy.imported === 7 && !sy.historyComplete, sy);
  check("cursor pagination: page 2 asks for emails after the last id of page 1", listCalls.length === 2 && listCalls[0]!.after === null && listCalls[0]!.limit === 4 && listCalls[1]!.after === remote[3]!.id, listCalls);
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4, maxPages: 10 });
  check("the next run continues from where the last one stopped and finishes the history", sy.ok && sy.imported === 2 && sy.historyComplete && listCalls.at(-1)!.after === remote[7]!.id, sy);
  check("all 9 external emails imported once", (await extRows()).length === 9);
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4, maxPages: 10 });
  const pids = (await msgs(sql`${S.emailMessages.providerMessageId} is not null`)).map((x) => x.providerMessageId);
  check("repeating the synchronisation creates no duplicates", sy.ok && sy.imported === 0 && sy.updated === 0 && (await extRows()).length === 9 && new Set(pids).size === pids.length, sy);
  const st = await Sync.getSyncState(vSa!);
  check("last successful synchronisation time is recorded", !!st.lastSuccessAt && st.historyComplete && st.lastError === null && st.importedTotal === 9, st);

  const e = async (i: number) => byPid(`ext-${run}-${i}`);
  check("status mapping: delivered, bounced, delayed, complained, suppressed", (await e(1)).status === "delivered" && (await e(2)).status === "bounced" && (await e(4)).status === "delivery_delayed" && (await e(6)).status === "complained" && (await e(8)).status === "suppressed");
  check("status mapping: sent → accepted (not delivered); scheduled → scheduled and not counted as accepted", (await e(7)).status === "accepted" && !!(await e(7)).acceptedAt && (await e(5)).status === "scheduled" && (await e(5)).acceptedAt === null);
  check("status mapping: opened → delivered, and shown as opened", (await e(3)).status === "delivered" && (await M.listEmails(vSa!, { q: `External ${run} 3`, page: 1 })).rows[0]?.opened === true);
  check("emails without a CRM event are labelled External / Resend, not given a CRM module", (await extRows()).every((x) => x.audience === "external" && x.category === "external" && x.module === "External / Resend" && x.actorUserId === null));
  check("sender, Resend id and Resend's own sent time are stored", (await e(1)).sender === "Website <hello@midis.in>" && (await e(1)).createdAt.toISOString() === "2026-04-03T22:13:42.674Z");
  check("an email to several recipients keeps all of them", (await e(9)).recipient === `a.${run}@qa.midis-crm.internal, b.${run}@qa.midis-crm.internal`);
  const fifthNow = await byPid(fifth.providerMessageId!);
  check("a CRM email keeps its category, module and trigger; only its status and sender are updated", fifthNow.id === fifth.id && fifthNow.status === "delivered" && fifthNow.category === fifth.category && fifthNow.module === fifth.module && fifthNow.action === fifth.action && fifthNow.audience === "admin" && fifthNow.sender === "MIDIS CRM <connect@midis.in>", fifthNow.status);
  check("a CRM email already tracked by webhook is matched, not duplicated", (await msgs(eq(S.emailMessages.providerMessageId, target.providerMessageId!))).length === 1 && (await one(target.id)).category === target.category);

  remote.find((r) => r.id === `ext-${run}-7`)!.last_event = "delivered";
  remote.find((r) => r.id === `ext-${run}-1`)!.last_event = "sent";
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4 });
  check("a later status at Resend updates the record", (await e(7)).status === "delivered" && sy.updated >= 1);
  check("an older status never replaces a newer one", (await e(1)).status === "delivered");
  const e7 = await M.getEmail(vSa!, (await e(7)).id);
  check("each status seen at Resend is kept in the email's history, once", !!e7 && e7.events.filter((x) => x.type === "resend.status" && x.source === "resend_api").length === 2, e7?.events.length);
  check("events stay with their own email", e7!.events.every((x) => x.detail === null || ["sent", "delivered"].includes(String((x.detail as { lastEvent?: string }).lastEvent))));

  const afterSync = await M.emailStats(vSa!, {});
  const allRows = await msgs();
  const nOf = (...keys: string[]) => allRows.filter((x) => keys.includes(x.status)).length;
  check("dashboard metrics match the underlying records", afterSync.total === allRows.length && afterSync.delivered === nOf("delivered") && afterSync.bounced === nOf("bounced") && afterSync.complained === nOf("complained") && afterSync.delayed === nOf("delivery_delayed") && afterSync.pending === nOf("pending", "scheduled", "accepted") && afterSync.failed === nOf("failed", "suppressed", "canceled") && afterSync.accepted === allRows.filter((x) => x.acceptedAt).length, afterSync);
  check("every email is counted exactly once across the status cards", afterSync.delivered + afterSync.pending + afterSync.delayed + afterSync.failed + afterSync.bounced + afterSync.complained === afterSync.total);
  check("a delayed, bounced or complained email is not counted as delivered", afterSync.delivered === allRows.filter((x) => x.status === "delivered").length && afterSync.deliveryRate === Math.round((afterSync.delivered / afterSync.accepted) * 1000) / 10 && afterSync.tracking === true);
  check("filter by category External / Resend", (await M.listEmails(vSa!, { category: "external", page: 1 })).rows.every((x) => x.audience === "external") && (await M.listEmails(vSa!, { category: "external", page: 1 })).total === 11);
  check("search by sender and by Resend email id", (await M.listEmails(vSa!, { q: "hello@midis.in", page: 1 })).total === 9 && (await M.listEmails(vSa!, { q: `ext-${run}-4`, page: 1 })).total === 1);
  check("filter by the new statuses", (await M.listEmails(vSa!, { status: "scheduled", page: 1 })).total === 2);

  const okAt = (await Sync.getSyncState(vSa!)).lastSuccessAt!.getTime();
  listFailure = { status: 401, body: { name: "restricted_api_key", message: "This API key is restricted to only send emails" }, times: 9 };
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4 });
  let state = await Sync.getSyncState(vSa!);
  check("a sending-only API key is reported clearly, and the last good sync time is kept", !sy.ok && sy.message.includes("full-access") && state.lastError === sy.message && state.lastSuccessAt!.getTime() === okAt, sy.message);
  listFailure = { status: 401, body: { name: "invalid_api_key" }, times: 9 };
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4 });
  check("an invalid API key is reported as an authentication error", !sy.ok && sy.message.includes("refused the API key"));
  listFailure = { status: 500, body: { name: "internal_server_error" }, times: 9 };
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4 });
  check("a Resend outage is reported as temporary; nothing is lost", !sy.ok && sy.message.includes("temporarily unavailable") && (await extRows()).length === 9);
  listFailure = { status: 429, body: { name: "rate_limit_exceeded" }, times: 1, headers: { "retry-after": "1" } };
  sy = await Sync.syncResendEmails(vSa!, { pageSize: 4 });
  state = await Sync.getSyncState(vSa!);
  check("a rate limit is waited out and retried", sy.ok && state.lastError === null && state.lastSuccessAt!.getTime() > okAt, sy.message);
  listFailure = null;
  await Sync.syncResendEmails(vSa!, { pageSize: 500, maxPages: 1 });
  check("the page size never exceeds Resend's maximum of 100", listCalls.at(-1)!.limit === 100 && listCalls.every((c) => c.limit >= 1 && c.limit <= 100));
  check("the API key is sent only in the Authorization header, and appears in no result, state or record", listCalls.every((c) => c.auth === `Bearer ${FAKE_KEY}`) && !JSON.stringify([sy, state, await msgs(), await db.select().from(S.emailEvents), await db.select().from(S.emailSyncState)]).includes(FAKE_KEY));

  // Resend reports an email (webhook) before the CRM has recorded the id it was given.
  const raceId = `fake-resend-${String(seq + 1).padStart(4, "0")}`;
  await hook("email.delivered", raceId);
  check("an event for an email not yet in the log creates an External / Resend record", (await byPid(raceId)).audience === "external");
  await sendEmail({ to: addr("race"), subject: "Race", text: "t", html: "<body>t</body>", idempotencyKey: `t-race-${run}`, log });
  const raced = await msgs(eq(S.emailMessages.providerMessageId, raceId));
  const racedEvents = raced[0] ? (await M.getEmail(vSa!, raced[0].id))!.events.map((x) => x.type) : [];
  check("when the CRM then records that email, the two become one record with one history", raced.length === 1 && raced[0]!.audience !== "external" && raced[0]!.idempotencyKey === `t-race-${run}` && raced[0]!.status === "delivered" && racedEvents.includes("email.delivered") && racedEvents.includes("crm.accepted"), { n: raced.length, racedEvents });

  /* ------------------------------------------------------------------ */
  section("12. Admin recipients: edit, duplicates, audit trail");
  const { ValidationError } = await import("@/crm/lib/actions");
  const rejects = (p: Promise<unknown>) => p.then(() => false, (err) => err instanceof ValidationError);
  await M.addRecipient(vSa!, { email: `  Mixed.Case.${run}@QA.midis-crm.internal `, name: "First label", categories: ["leave_requests"] });
  const find = async (email: string) => (await M.getNotificationSettings(vSa!)).recipients.find((x) => x.email === email);
  const mixed = (await find(addr("mixed.case")))!;
  check("addresses are trimmed and stored lower-cased", !!mixed && mixed.categories.join() === "leave_requests");
  check("the same address in different capitals is refused as a duplicate", await rejects(M.addRecipient(vSa!, { email: addr("mixed.case").toUpperCase(), name: null, categories: [] })));
  check("an invalid address is refused", (await rejects(M.addRecipient(vSa!, { email: "not-an-address", name: null, categories: [] }))) && (await rejects(M.updateRecipient(vSa!, mixed.id, { email: "nope", name: null, isActive: true, categories: [] }))));
  await M.updateRecipient(vSa!, mixed.id, { email: addr("renamed").toUpperCase(), name: "Second label", isActive: true, categories: ["leave_requests", "system"] });
  const renamed = (await find(addr("renamed")))!;
  check("a Super Admin can change an existing address and its categories", !!renamed && renamed.id === mixed.id && renamed.name === "Second label" && [...renamed.categories].sort().join() === "leave_requests,system" && !(await find(addr("mixed.case"))));
  check("changing an address to one already in the list is refused", await rejects(M.updateRecipient(vSa!, mixed.id, { email: addr("ops").toUpperCase(), name: null, isActive: true, categories: [] })));
  check("each category lists the addresses that receive it", (await M.getNotificationSettings(vSa!)).categories.find((c) => c.key === "system")!.recipients.some((r) => r.email === addr("renamed")));
  before = calls.length;
  const toRenamed = await deliverAdminNotification("system.auto_checkout_failed", { entityType: "system", entityId: `sel-${run}`, actorUserId: null, headline: "x" });
  check("a category's notification goes to the addresses selected for it", toRenamed.sent >= 1 && calls.slice(before).some((c) => c.to === addr("renamed")), calls.slice(before).map((c) => c.to));
  await M.updateRecipient(vSa!, mixed.id, { name: "Second label", isActive: false, categories: ["system"] });
  check("editing without a new address keeps the address; disabling is recorded", (await find(addr("renamed")))?.isActive === false);
  await M.setCategoryEnabled(vSa!, "projects", false);
  await M.setCategoryEnabled(vSa!, "projects", true);
  await M.removeRecipient(vSa!, mixed.id);
  const trail = await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityId, mixed.id)).orderBy(S.auditLogs.createdAt);
  const meta = (action: string, i = 0) => trail.filter((t) => t.action === action)[i]?.metadata as { before: { address?: string; label?: string; active?: boolean; categories?: string[] } | null; after: { address?: string; label?: string; active?: boolean; categories?: string[] } | null } | undefined;
  check("audit: add, each update and removal are recorded with the Super Admin who made them", trail.filter((t) => t.action === "email.recipient_add").length === 1 && trail.filter((t) => t.action === "email.recipient_update").length === 2 && trail.filter((t) => t.action === "email.recipient_remove").length === 1 && trail.every((t) => t.actorUserId === sa.userId && !!t.createdAt));
  const upd = meta("email.recipient_update");
  check("audit: previous and new configuration are both recorded", !!upd?.before && !!upd.after && upd.before.label === "First label" && upd.after.label === "Second label" && upd.before.categories?.join() === "leave_requests" && upd.after.categories?.join() === "leave_requests,system" && meta("email.recipient_add")?.before === null && meta("email.recipient_remove")?.after === null && meta("email.recipient_update", 1)?.after?.active === false, upd);
  const catTrail = (await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityId, "projects"))).filter((t) => t.action.startsWith("email.category_"));
  check("audit: category enable/disable records before and after", catTrail.length >= 2 && catTrail.every((t) => typeof (t.metadata as { before?: { enabled?: boolean } }).before?.enabled === "boolean" && typeof (t.metadata as { after?: { enabled?: boolean } }).after?.enabled === "boolean"));
  const auditDump = JSON.stringify(await db.select().from(S.auditLogs).where(eq(S.auditLogs.entityType, "email_settings")));
  check("audit: no API key, signing secret or full address is recorded", !auditDump.includes(FAKE_KEY) && !auditDump.includes(hookKey.toString("base64")) && !auditDump.includes(addr("renamed")) && !auditDump.includes(addr("mixed.case")));

  await M.removeRecipient(vSa!, ops.id);
  check("removing an address removes its subscriptions", (await db.select().from(S.adminNotificationSubscriptions).where(eq(S.adminNotificationSubscriptions.recipientId, ops.id))).length === 0);
  check("only Resend was ever contacted, and never with a real address", calls.every((c) => c.to.endsWith("@qa.midis-crm.internal") || c.to === "connect@midis.in"));

  console.log(`\n${passed} passed, ${failures.length} failed (${calls.length} fake Resend calls, ${total - baseline} activity records)`);
  for (const f of failures) console.log(`  FAILED: ${f}`);
  await closeDb();
  process.exitCode = failures.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
