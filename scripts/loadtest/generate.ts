/**
 * Synthetic data for load testing: employees, accounts, a reporting tree,
 * attendance history, leave, WFH, projects and tasks.
 *
 *   npm run loadtest:generate -- --employees=1000 --attendance-days=22            # dry run (default): plan only, no connection
 *   npm run loadtest:generate -- --employees=1000 --execute --confirm-db=<name>   # writes (needs every guard in guard.ts)
 *
 * Everything it creates is recognisable and removable by `loadtest:cleanup`:
 *   - emails end in @example.test (a reserved domain that never delivers)
 *   - employee, department and project codes start with "LT-"
 *   - task titles start with "[LT] "
 *
 * Accounts are created "active". If LOADTEST_PASSWORD is set (12+ characters),
 * every synthetic account gets that password (hashed once, with the app's own
 * hashing); otherwise they have no password and can only be used through test
 * sessions (`loadtest:sessions`).
 *
 * It refuses to run if synthetic data already exists (run cleanup first), or if
 * the estimated size is too large for Neon's free storage.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { CODE_PREFIX, GuardError, TEST_EMAIL_DOMAIN, TITLE_PREFIX, arg, checkTarget, flag, main, openPool, preflightReadOnly } from "./guard";

const TZ_OFFSET_MIN = 330; // Asia/Kolkata, the company timezone (no DST)
const MAX_EMPLOYEES = 10_000;
const MAX_ATTENDANCE_DAYS = 66; // about three months of working days
const MAX_ESTIMATED_MB = 250; // Neon Free storage is about 0.5–1 GB per project; leave room for indexes and existing data

/* ------------------------------------------------------------ randomness */

// Deterministic: the same options produce the same data.
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const FIRST = ["Aarav", "Diya", "Kabir", "Meera", "Rohan", "Ananya", "Vikram", "Isha", "Arjun", "Saanvi", "Nikhil", "Priya", "Rahul", "Neha", "Karan", "Pooja", "Aditya", "Riya", "Siddharth", "Tara"];
const LAST = ["Sharma", "Verma", "Gupta", "Iyer", "Reddy", "Nair", "Mehta", "Kapoor", "Singh", "Das", "Bose", "Joshi", "Kulkarni", "Patel", "Rao"];
const DEPARTMENTS = ["Engineering", "Design", "Marketing", "Sales", "Operations", "Finance", "People"];

/* ------------------------------------------------------------ dates */

const pad = (n: number) => String(n).padStart(2, "0");
const isoDate = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
/** Today's date in the company timezone, as a UTC-midnight Date. */
function companyToday() {
  const now = new Date(Date.now() + TZ_OFFSET_MIN * 60_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const isWeekday = (d: Date) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
/** A wall-clock time in the company timezone on `day`, as a UTC instant. */
const at = (day: Date, minutesAfterMidnight: number) => new Date(day.getTime() + (minutesAfterMidnight - TZ_OFFSET_MIN) * 60_000);

/* ------------------------------------------------------------ plan */

type Plan = ReturnType<typeof buildPlan>;

function buildPlan(n: number, attendanceDays: number) {
  const r = rng(n * 7919 + attendanceDays);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const today = companyToday();

  const departments = DEPARTMENTS.map((name, i) => ({ id: randomUUID(), name: `[LT] ${name}`, code: `${CODE_PREFIX}D${pad(i + 1)}` }));

  // Reporting tree, breadth-first so every manager row precedes its reports.
  const people: { id: string; userId: string; index: number; managerIdx: number | null; level: number }[] = [];
  people.push({ id: randomUUID(), userId: randomUUID(), index: 0, managerIdx: null, level: 0 });
  for (let i = 0, next = 1; next < n; i++) {
    const span = 4 + Math.floor(r() * 7); // 4–10 direct reports
    for (let k = 0; k < span && next < n; k++, next++) people.push({ id: randomUUID(), userId: randomUUID(), index: next, managerIdx: i, level: people[i]!.level + 1 });
  }
  const hasReports = new Set(people.filter((p) => p.managerIdx !== null).map((p) => p.managerIdx!));
  const hrCount = Math.max(2, Math.round(n / 200));
  const financeCount = Math.max(1, Math.round(n / 500));
  const role = (i: number) => (i === 0 ? "super_admin" : i <= hrCount ? "hr" : i <= hrCount + financeCount ? "finance" : hasReports.has(i) ? "manager" : "employee");

  const employees = people.map((p) => {
    const first = pick(FIRST);
    const last = pick(LAST);
    const code = `${CODE_PREFIX}${String(p.index + 1).padStart(5, "0")}`;
    return {
      id: p.id,
      userId: p.userId,
      role: role(p.index),
      code,
      firstName: first,
      lastName: last,
      email: `lt-${String(p.index + 1).padStart(5, "0")}@${TEST_EMAIL_DOMAIN}`,
      departmentId: departments[p.index % departments.length]!.id,
      managerId: p.managerIdx === null ? null : people[p.managerIdx]!.id,
      joiningDate: isoDate(addDays(today, -(120 + Math.floor(r() * 1000)))),
      status: r() < 0.85 ? "active" : "probation",
    };
  });

  // Attendance: the last `attendanceDays` working days, not including today
  // (so check-in flows start from a clean day).
  const days: Date[] = [];
  for (let d = addDays(today, -1); days.length < attendanceDays; d = addDays(d, -1)) if (isWeekday(d)) days.push(d);
  const attendance: unknown[][] = [];
  for (const e of employees) {
    for (const day of days) {
      const roll = r();
      if (roll < 0.05) continue; // absent / no record
      const inMin = 9 * 60 + Math.floor(r() * 50); // 09:00–09:50
      const half = roll < 0.08;
      const outMin = half ? inMin + 260 + Math.floor(r() * 60) : 17 * 60 + 30 + Math.floor(r() * 90); // 17:30–19:00
      const breakMin = half ? 0 : 30 + Math.floor(r() * 30);
      const worked = Math.max(0, outMin - inMin - breakMin);
      const status = worked >= 480 ? "present" : worked >= 240 ? "half_day" : "absent";
      attendance.push([randomUUID(), e.id, isoDate(day), at(day, inMin), at(day, outMin), r() < 0.06 ? "remote" : "office", status, Math.max(0, inMin - (9 * 60 + 15)), 0, breakMin, worked]);
    }
  }

  // Leave and WFH: some approved in the past, some pending in the future.
  const leave: { employeeId: string; start: string; end: string; days: number; status: "approved" | "pending" }[] = [];
  const wfh: { employeeId: string; start: string; end: string; status: "approved" | "pending" }[] = [];
  for (const e of employees) {
    const x = r();
    if (x < 0.15) {
      const d = days[Math.floor(r() * days.length)] ?? addDays(today, -7);
      leave.push({ employeeId: e.id, start: isoDate(d), end: isoDate(d), days: 1, status: "approved" });
    } else if (x < 0.23) {
      let d = addDays(today, 3 + Math.floor(r() * 25));
      while (!isWeekday(d)) d = addDays(d, 1);
      leave.push({ employeeId: e.id, start: isoDate(d), end: isoDate(d), days: 1, status: "pending" });
    }
    const y = r();
    if (y < 0.05) {
      let d = addDays(today, 2 + Math.floor(r() * 20));
      while (!isWeekday(d)) d = addDays(d, 1);
      wfh.push({ employeeId: e.id, start: isoDate(d), end: isoDate(d), status: "pending" });
    } else if (y < 0.1) {
      const d = days[Math.floor(r() * days.length)] ?? addDays(today, -3);
      wfh.push({ employeeId: e.id, start: isoDate(d), end: isoDate(d), status: "approved" });
    }
  }

  // Projects (about one per 25 people, at least 5) and tasks (about 2 per person).
  const managers = employees.filter((e) => e.role === "manager");
  const projectCount = Math.max(5, Math.round(n / 25));
  const projects = Array.from({ length: projectCount }, (_, i) => ({
    id: randomUUID(),
    name: `[LT] Project ${i + 1}`,
    code: `${CODE_PREFIX}P${String(i + 1).padStart(4, "0")}`,
    status: pick(["planning", "active", "active", "active", "on_hold", "completed"]),
    ownerId: (managers.length ? pick(managers) : employees[0]!).id,
    departmentId: pick(departments).id,
  }));
  const members = new Map<string, Set<string>>();
  const tasks = Array.from({ length: n * 2 }, (_, i) => {
    const p = pick(projects);
    const assignee = pick(employees);
    (members.get(p.id) ?? members.set(p.id, new Set()).get(p.id)!).add(assignee.id);
    const status = pick(["todo", "todo", "in_progress", "in_progress", "review", "completed"]);
    return {
      id: randomUUID(),
      projectId: p.id,
      title: `${TITLE_PREFIX}Task ${i + 1}`,
      status,
      priority: pick(["low", "medium", "medium", "high", "urgent"]),
      assigneeId: assignee.id,
      createdById: assignee.managerId ?? assignee.id,
      dueDate: isoDate(addDays(today, -10 + Math.floor(r() * 40))),
      progress: status === "completed" ? 100 : status === "todo" ? 0 : 10 + Math.floor(r() * 80),
    };
  });

  return { departments, employees, attendance, leave, wfh, projects, members, tasks, days: days.length };
}

function summarise(plan: Plan) {
  const byRole = plan.employees.reduce<Record<string, number>>((m, e) => ((m[e.role] = (m[e.role] ?? 0) + 1), m), {});
  const memberRows = [...plan.members.values()].reduce((s, m) => s + m.size, 0);
  // Rough on-disk size including indexes (bytes per row, generous).
  const bytes = plan.employees.length * (900 + 400) + plan.attendance.length * 260 + (plan.leave.length + plan.wfh.length) * 320 + plan.tasks.length * 380 + memberRows * 120;
  return { byRole, memberRows, estimatedMb: Math.ceil(bytes / 1024 / 1024) };
}

/* ------------------------------------------------------------ writes */

async function insertRows(client: PoolClient, table: string, columns: string[], rows: unknown[][], casts: Record<string, string> = {}) {
  const perRow = columns.length;
  const chunk = Math.max(1, Math.floor(60_000 / perRow)); // stay under Postgres's 65,535 parameters per statement
  for (let i = 0; i < rows.length; i += chunk) {
    const slice = rows.slice(i, i + chunk);
    const values = slice.map((_, r) => `(${columns.map((c, k) => `$${r * perRow + k + 1}${casts[c] ? `::${casts[c]}` : ""}`).join(", ")})`).join(", ");
    await client.query(`insert into ${table} (${columns.join(", ")}) values ${values}`, slice.flat());
  }
}

async function write(plan: Plan, pre: Awaited<ReturnType<typeof preflightReadOnly>>, passwordHash: string | null) {
  const target = checkTarget();
  const pool = openPool(target);
  const client = await pool.connect();
  const leaveType = pre.leaveTypes[0];
  for (const k of ["super_admin", "hr", "finance", "manager", "employee"]) if (!pre.roles[k]) throw new GuardError(`Role "${k}" is missing in this database. Run the seed first.`);
  if (!leaveType) throw new GuardError("No active leave type in this database. Run the seed first.");
  try {
    const step = async (label: string, fn: () => Promise<void>) => {
      const t = Date.now();
      await client.query("BEGIN");
      try {
        await fn();
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`${label} failed and was rolled back (earlier steps are kept; run loadtest:cleanup to remove them): ${e instanceof Error ? e.message : e}`);
      }
      console.log(`  ✓ ${label} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    };
    const e = plan.employees;
    await step(`${plan.departments.length} departments`, () => insertRows(client, "departments", ["id", "name", "code"], plan.departments.map((d) => [d.id, d.name, d.code])));
    await step(`${e.length} accounts`, () => insertRows(client, "users", ["id", "email", "password_hash", "role_id", "status"], e.map((x) => [x.userId, x.email, passwordHash, pre.roles[x.role], "active"]), { status: "user_status" }));
    await step(`${e.length} employees`, () =>
      insertRows(
        client,
        "employees",
        ["id", "user_id", "employee_code", "first_name", "last_name", "official_email", "department_id", "manager_id", "joining_date", "employment_status", "work_location"],
        e.map((x) => [x.id, x.userId, x.code, x.firstName, x.lastName, x.email, x.departmentId, x.managerId, x.joiningDate, x.status, "[LT] Synthetic office"]),
        { employment_status: "employment_status", joining_date: "date" },
      ),
    );
    await step(`${plan.attendance.length} attendance records`, () =>
      insertRows(
        client,
        "attendance_records",
        ["id", "employee_id", "work_date", "check_in_at", "check_out_at", "work_mode", "status", "late_minutes", "early_leave_minutes", "break_minutes", "worked_minutes"],
        plan.attendance,
        { work_date: "date", work_mode: "work_mode", status: "attendance_status" },
      ),
    );
    await step(`${plan.leave.length} leave requests`, () =>
      insertRows(
        client,
        "leave_requests",
        ["id", "employee_id", "leave_type_id", "start_date", "end_date", "days", "reason", "status", "decided_at"],
        plan.leave.map((l) => [randomUUID(), l.employeeId, leaveType.id, l.start, l.end, String(l.days), `${TITLE_PREFIX}Synthetic leave`, l.status, l.status === "approved" ? new Date() : null]),
        { start_date: "date", end_date: "date", status: "request_status" },
      ),
    );
    await step(`${plan.wfh.length} WFH requests`, () =>
      insertRows(
        client,
        "wfh_requests",
        ["id", "employee_id", "start_date", "end_date", "reason", "status", "decided_at"],
        plan.wfh.map((w) => [randomUUID(), w.employeeId, w.start, w.end, `${TITLE_PREFIX}Synthetic WFH`, w.status, w.status === "approved" ? new Date() : null]),
        { start_date: "date", end_date: "date", status: "request_status" },
      ),
    );
    await step(`${plan.projects.length} projects`, () =>
      insertRows(client, "projects", ["id", "name", "code", "status", "owner_id", "department_id"], plan.projects.map((p) => [p.id, p.name, p.code, p.status, p.ownerId, p.departmentId]), { status: "project_status" }),
    );
    const memberRows = [...plan.members.entries()].flatMap(([projectId, ids]) => [...ids].map((employeeId) => [projectId, employeeId]));
    await step(`${memberRows.length} project memberships`, () => insertRows(client, "project_members", ["project_id", "employee_id"], memberRows));
    await step(`${plan.tasks.length} tasks`, () =>
      insertRows(
        client,
        "tasks",
        ["id", "project_id", "title", "status", "priority", "assignee_id", "created_by_id", "due_date", "progress", "completed_at"],
        plan.tasks.map((t) => [t.id, t.projectId, t.title, t.status, t.priority, t.assigneeId, t.createdById, t.dueDate, t.progress, t.status === "completed" ? new Date() : null]),
        { status: "task_status", priority: "task_priority", due_date: "date" },
      ),
    );
  } finally {
    client.release();
    await pool.end();
  }
}

/* ------------------------------------------------------------ main */

main(async () => {
  const n = Number(arg("employees") ?? 1000);
  const attendanceDays = Number(arg("attendance-days") ?? 22);
  if (!Number.isInteger(n) || n < 10 || n > MAX_EMPLOYEES) throw new GuardError(`--employees must be a whole number from 10 to ${MAX_EMPLOYEES}.`);
  if (!Number.isInteger(attendanceDays) || attendanceDays < 0 || attendanceDays > MAX_ATTENDANCE_DAYS) throw new GuardError(`--attendance-days must be 0–${MAX_ATTENDANCE_DAYS}.`);

  const plan = buildPlan(n, attendanceDays);
  const s = summarise(plan);
  console.log(`\nSynthetic data plan (${flag("execute") ? "EXECUTE" : "dry run — nothing is written, no connection is made"})`);
  console.log(`  employees + accounts : ${plan.employees.length}  ${JSON.stringify(s.byRole)}`);
  console.log(`  departments          : ${plan.departments.length}`);
  console.log(`  attendance records   : ${plan.attendance.length} (${plan.days} working days, today excluded)`);
  console.log(`  leave / WFH requests : ${plan.leave.length} / ${plan.wfh.length}`);
  console.log(`  projects / members   : ${plan.projects.length} / ${s.memberRows}`);
  console.log(`  tasks                : ${plan.tasks.length}`);
  console.log(`  estimated size       : ~${s.estimatedMb} MB (limit for this script: ${MAX_ESTIMATED_MB} MB)`);
  if (s.estimatedMb > MAX_ESTIMATED_MB) throw new GuardError(`Estimated size ~${s.estimatedMb} MB is too large for Neon's free storage. Use fewer --employees or --attendance-days.`);
  if (!flag("execute")) {
    console.log("\nDry run complete. To write, add: --execute --confirm-db=<database name> (all checks in scripts/loadtest/guard.ts must pass).\n");
    return;
  }

  const target = checkTarget();
  console.log(`\nTarget: host fingerprint ${target.hostFingerprint.slice(0, 12)}…, database "${target.database}", pooled: ${target.pooled}`);
  const pool = openPool(target);
  const pre = await preflightReadOnly(pool, { maxRealEmployees: Number(arg("max-real-employees") ?? 50) }).finally(() => pool.end());
  console.log(`Preflight (read-only): ${pre.realEmployees} non-synthetic employees, ${pre.syntheticEmployees} synthetic.`);
  if (pre.syntheticEmployees > 0) throw new GuardError("Synthetic data already exists in this database. Run loadtest:cleanup first.");

  let passwordHash: string | null = null;
  const pw = process.env.LOADTEST_PASSWORD;
  if (pw) {
    if (pw.length < 12) throw new GuardError("LOADTEST_PASSWORD must be at least 12 characters.");
    const { hashPassword } = await import("@/crm/auth/crypto");
    passwordHash = await hashPassword(pw);
  }
  console.log("Writing…");
  await write(plan, pre, passwordHash);
  console.log("\nDone. Next: npm run loadtest:sessions (see loadtest/README.md).\n");
});
