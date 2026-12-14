/**
 * Synthetic data for load testing: employees, accounts, a reporting tree,
 * attendance history, leave, WFH, projects and tasks.
 *
 *   npm run loadtest:generate -- --employees=1000 --attendance-days=22            # dry run (default): plan only, no connection
 *   npm run loadtest:generate -- --employees=1000 --execute --confirm-db=<name>   # writes (needs every check in guard.ts, including the sentinel)
 *
 * Every run gets a new run ID (10 hex characters), printed at the start.
 *  - Every row it inserts is recorded in loadtest.owned_rows under that run ID,
 *    in the same transaction as the insert. `loadtest:cleanup --run-id=<id>`
 *    deletes only those rows (and what cascades from them; see cleanup.ts).
 *  - Every row also carries the run ID: emails lt.<run>.NNNNN@example.test,
 *    codes LT-<run>-…, titles and texts "[LT <run>] …".
 *
 * It only INSERTs. It never updates or deletes an existing row. A unique-key
 * clash with an existing row aborts that step (rolled back).
 *
 * Accounts are created "active". If LOADTEST_PASSWORD is set (12+ characters),
 * every synthetic account gets that password (hashed once, with the app's own
 * hashing); otherwise they have no password and can only be used through test
 * sessions (`loadtest:sessions`).
 *
 * It refuses to run if another run hasn't been cleaned up, if synthetic data
 * already exists, or if the estimated size is too large for Neon's free storage.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  GuardError,
  LOADTEST_TABLES,
  type Target,
  WRITTEN_TABLES,
  arg,
  assertNoHiddenBehaviour,
  assertSentinel,
  checkTarget,
  flag,
  lockTables,
  main,
  markers,
  openPool,
  preflightReadOnly,
  recheckOnFreshConnection,
} from "./guard";

const TZ_OFFSET_MIN = 330; // Asia/Kolkata, the company timezone (no DST)
const MAX_EMPLOYEES = 10_000;
const MAX_ATTENDANCE_DAYS = 66; // about three months of working days
const MAX_ESTIMATED_MB = 250; // Neon Free storage is about 0.5–1 GB per project; leave room for indexes and existing data

/* ------------------------------------------------------------ randomness */

// Deterministic: the same options produce the same data (apart from ids and the run ID).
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

function buildPlan(n: number, attendanceDays: number, runId: string) {
  const m = markers(runId);
  const r = rng(n * 7919 + attendanceDays);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const today = companyToday();

  const departments = DEPARTMENTS.map((name, i) => ({ id: randomUUID(), name: `${m.titlePrefix}${name}`, code: `${m.codePrefix}D${pad(i + 1)}` }));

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
    return {
      id: p.id,
      userId: p.userId,
      role: role(p.index),
      code: `${m.codePrefix}${String(p.index + 1).padStart(5, "0")}`,
      firstName: first,
      lastName: last,
      email: m.email(p.index + 1),
      departmentId: departments[p.index % departments.length]!.id,
      managerId: p.managerIdx === null ? null : people[p.managerIdx]!.id,
      joiningDate: isoDate(addDays(today, -(120 + Math.floor(r() * 1000)))),
      status: r() < 0.85 ? "active" : "probation",
    };
  });

  // Attendance: the last `attendanceDays` working days, not including today
  // (so check-in flows start from a clean day). The first column is the row id.
  const days: Date[] = [];
  for (let d = addDays(today, -1); days.length < attendanceDays; d = addDays(d, -1)) if (isWeekday(d)) days.push(d);
  const attendance: [string, ...unknown[]][] = [];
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
  const leave: { id: string; employeeId: string; start: string; end: string; days: number; status: "approved" | "pending" }[] = [];
  const wfh: { id: string; employeeId: string; start: string; end: string; status: "approved" | "pending" }[] = [];
  for (const e of employees) {
    const x = r();
    if (x < 0.15) {
      const d = days[Math.floor(r() * days.length)] ?? addDays(today, -7);
      leave.push({ id: randomUUID(), employeeId: e.id, start: isoDate(d), end: isoDate(d), days: 1, status: "approved" });
    } else if (x < 0.23) {
      let d = addDays(today, 3 + Math.floor(r() * 25));
      while (!isWeekday(d)) d = addDays(d, 1);
      leave.push({ id: randomUUID(), employeeId: e.id, start: isoDate(d), end: isoDate(d), days: 1, status: "pending" });
    }
    const y = r();
    if (y < 0.05) {
      let d = addDays(today, 2 + Math.floor(r() * 20));
      while (!isWeekday(d)) d = addDays(d, 1);
      wfh.push({ id: randomUUID(), employeeId: e.id, start: isoDate(d), end: isoDate(d), status: "pending" });
    } else if (y < 0.1) {
      const d = days[Math.floor(r() * days.length)] ?? addDays(today, -3);
      wfh.push({ id: randomUUID(), employeeId: e.id, start: isoDate(d), end: isoDate(d), status: "approved" });
    }
  }

  // Projects (about one per 25 people, at least 5) and tasks (about 2 per person).
  const managers = employees.filter((e) => e.role === "manager");
  const projectCount = Math.max(5, Math.round(n / 25));
  const projects = Array.from({ length: projectCount }, (_, i) => ({
    id: randomUUID(),
    name: `${m.titlePrefix}Project ${i + 1}`,
    code: `${m.codePrefix}P${String(i + 1).padStart(4, "0")}`,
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
      title: `${m.titlePrefix}Task ${i + 1}`,
      status,
      priority: pick(["low", "medium", "medium", "high", "urgent"]),
      assigneeId: assignee.id,
      createdById: assignee.managerId ?? assignee.id,
      dueDate: isoDate(addDays(today, -10 + Math.floor(r() * 40))),
      progress: status === "completed" ? 100 : status === "todo" ? 0 : 10 + Math.floor(r() * 80),
    };
  });
  const memberRows = [...members.entries()].flatMap(([projectId, ids]) => [...ids].map((employeeId) => [projectId, employeeId] as [string, string]));

  return { runId, markers: m, departments, employees, attendance, leave, wfh, projects, memberRows, tasks, days: days.length };
}

function summarise(plan: Plan) {
  const byRole = plan.employees.reduce<Record<string, number>>((m, e) => ((m[e.role] = (m[e.role] ?? 0) + 1), m), {});
  const ownedRows =
    plan.departments.length + plan.employees.length * 2 + plan.attendance.length + plan.leave.length + plan.wfh.length + plan.projects.length + plan.memberRows.length + plan.tasks.length;
  // Rough on-disk size including indexes (bytes per row, generous); ownership rows ~140 bytes each.
  const bytes =
    plan.employees.length * (900 + 400) + plan.attendance.length * 260 + (plan.leave.length + plan.wfh.length) * 320 + plan.tasks.length * 380 + plan.memberRows.length * 120 + ownedRows * 140;
  return { byRole, ownedRows, estimatedMb: Math.ceil(bytes / 1024 / 1024) };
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

async function write(target: Target, plan: Plan, pre: Awaited<ReturnType<typeof preflightReadOnly>>, passwordHash: string | null) {
  const leaveType = pre.leaveTypes[0];
  for (const k of ["super_admin", "hr", "finance", "manager", "employee"]) if (!pre.roles[k]) throw new GuardError(`Role "${k}" is missing in this database. Run the seed first.`);
  if (!leaveType) throw new GuardError("No active leave type in this database. Run the seed first.");

  const pool = openPool(target);
  const client = await pool.connect();
  const own = (table: string, ids: string[]) => insertRows(client, "loadtest.owned_rows", ["run_id", "table_name", "row_id"], ids.map((id) => [plan.runId, table, id]));
  try {
    /**
     * One transaction per step; the sentinel and hidden-behaviour checks run again inside each.
     * Rows and their ownership commit together. Except for the registration step, each step
     * locks the run row (FOR UPDATE) and requires status "generating", so a cleanup that ran
     * in between (status "cleaned") or a concurrent one (holding the lock) stops generation.
     */
    // Data steps (after registration) committed so far, for accurate recovery messages.
    let committedDataSteps = 0;
    const step = async (label: string, fn: () => Promise<void>, opts: { registering?: boolean } = {}) => {
      const t = Date.now();
      let committing = false;
      // The run's status as read (under FOR UPDATE) by this step; undefined if the step failed before reading it
      // (including a failed BEGIN, e.g. a dropped connection: then nothing from this step was sent for commit).
      let runStatus: string | undefined;
      try {
        await client.query("BEGIN");
        // First: ROW EXCLUSIVE on every table generate writes (+ loadtest.owned_rows/runs), sorted, lock_timeout 30 s per lock wait.
        // This conflicts with cleanup's SHARE ROW EXCLUSIVE locks, so a step and a cleanup never overlap: a step
        // waits until a running cleanup has finished (and then stops, as the run is no longer "generating"), and a
        // cleanup waits until a running step has committed (so its snapshot includes that step's rows). Same order
        // as cleanup's lock list → no lock-order deadlock between them. Released at COMMIT/ROLLBACK.
        await lockTables(client, [...WRITTEN_TABLES, "loadtest.owned_rows", "loadtest.runs"], "ROW EXCLUSIVE", 30_000);
        await assertSentinel(client, target);
        await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
        if (!opts.registering) {
          const run = await client.query<{ status: string }>(`select status from loadtest.runs where run_id = $1 for update`, [plan.runId]);
          runStatus = run.rows[0]?.status ?? "missing";
          if (runStatus !== "generating") throw new GuardError(`Run ${plan.runId} is no longer "generating" (${runStatus}). Stopping.`);
          // The FOR UPDATE above is this transaction's first row lock, so it has just been assigned its transaction
          // ID. Check again NOW, before any synthetic row is written: a logical slot that could decode this
          // transaction (one that reached FULL_SNAPSHOT before the ID existed) is visible from here on
          // (pg_replication_slots reads live state; READ COMMITTED sees committed publications) and is refused.
          await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
        }
        await fn();
        // Before COMMIT, on a separate READ COMMITTED connection: no publication or logical slot (or other hidden
        // behaviour) appeared while this step ran. Table locks don't block those. Refusing here rolls the step back.
        // Not a guarantee (see README "What PostgreSQL's logical decoding does…"): changes are normally sent at commit,
        // and a slot never decodes a transaction whose transaction ID (assigned here at the run row's FOR UPDATE, or
        // the registration insert) existed before the slot reached FULL_SNAPSHOT. But a slot that reached FULL_SNAPSHOT
        // before that point, with a consumer that streams in-progress transactions (PostgreSQL 14+; e.g. subscription
        // streaming = on / parallel, the default for new subscriptions since PostgreSQL 18), could receive some rows
        // before the rollback.
        await recheckOnFreshConnection(pool, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
        committing = true;
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        if (committing)
          throw new Error(
            `${label}: COMMIT failed and its outcome is UNKNOWN (the server may or may not have committed). Check with: npm run loadtest:cleanup -- --run-id=${plan.runId} --confirm-db=<name> (dry run), which lists what the run owns. ${e instanceof Error ? e.message : e}`,
          );
        // Recovery guidance matching the run's state as this step saw it (registration: nothing earlier exists).
        const cleanupHint = `npm run loadtest:cleanup -- --run-id=${plan.runId} --confirm-db=<name> (dry run first; --execute only with approval)`;
        // What earlier steps committed, as far as this process knows (a cleanup by someone else may have removed it).
        const earlier =
          committedDataSteps === 0
            ? `Only the run's registration (its loadtest.runs row) was committed so far; no synthetic rows exist yet for run ${plan.runId}`
            : `${committedDataSteps} earlier step(s) of run ${plan.runId} were committed (recorded as the run's rows)`;
        const recovery = opts.registering
          ? ""
          : runStatus === "cleaned"
            ? `\n  This step ("${label}") was rolled back and generation stopped: run ${plan.runId} is already "cleaned", so a cleanup has removed whatever its earlier steps committed. Nothing remains to clean up for this run; start a new generate (new run ID) if needed.`
            : runStatus === "missing"
              ? `\n  This step ("${label}") was rolled back and generation stopped: run ${plan.runId} no longer exists in loadtest.runs. Its earlier steps' rows can't be attributed to it automatically; check the test database before doing anything else.`
              : runStatus === "generating"
                ? `\n  This step ("${label}") was rolled back. ${earlier}; that remains in the test database. The run's status is still "generating", so new generates refuse until it is cleaned. Clean it up only through the approved cleanup procedure: ${cleanupHint}.`
                : runStatus !== undefined
                  ? `\n  This step ("${label}") was rolled back and generation stopped: run ${plan.runId} has the unexpected status "${runStatus}" (only "generating", "ready" and "cleaned" are set by these scripts, and "ready" only after the last step — so this suggests a manual change or another process). ${earlier}. Don't generate further; inspect it with the approved cleanup procedure's dry run: ${cleanupHint}.`
                  : `\n  This step ("${label}") did not complete (it failed before it could read the run's status, e.g. at BEGIN, a lock or a check; nothing from this step was committed). As far as this process knows: ${earlier} (a cleanup by someone else may have changed that since). Check with the approved cleanup procedure's dry run, which reports the run's status and what it still owns: ${cleanupHint}.`;
        if (e instanceof GuardError) throw new GuardError(`${e.message}${recovery}`);
        throw new Error(`${label} failed and was rolled back: ${e instanceof Error ? e.message : e}${recovery}`);
      }
      if (!opts.registering) committedDataSteps++;
      console.log(`  ✓ ${label} (${((Date.now() - t) / 1000).toFixed(1)}s)`);
    };
    const e = plan.employees;
    await step(`register run ${plan.runId}`, async () => {
      // Serialise registration: two generates started at once can't both see "no open run".
      await client.query(`select pg_advisory_xact_lock(hashtext('midis-loadtest-register-run'))`);
      const open = await client.query<{ n: number }>(`select count(*)::int as n from loadtest.runs where status <> 'cleaned'`);
      if (open.rows[0]!.n) throw new GuardError("Another load-test run hasn't been cleaned up. Run loadtest:cleanup for it first.");
      await client.query(`insert into loadtest.runs (run_id, status, employees) values ($1, 'generating', $2)`, [plan.runId, e.length]);
      // That insert is this transaction's first write, so it now has its transaction ID: check again before COMMIT.
      // (Registration writes no synthetic CRM rows, only the run's own loadtest.runs row.)
      await assertNoHiddenBehaviour(client, [...WRITTEN_TABLES, ...LOADTEST_TABLES]);
    }, { registering: true });
    await step(`${plan.departments.length} departments`, async () => {
      await insertRows(client, "public.departments", ["id", "name", "code"], plan.departments.map((d) => [d.id, d.name, d.code]));
      await own("departments", plan.departments.map((d) => d.id));
    });
    await step(`${e.length} accounts`, async () => {
      await insertRows(client, "public.users", ["id", "email", "password_hash", "role_id", "status"], e.map((x) => [x.userId, x.email, passwordHash, pre.roles[x.role], "active"]), { status: "user_status" });
      await own("users", e.map((x) => x.userId));
    });
    await step(`${e.length} employees`, async () => {
      await insertRows(
        client,
        "public.employees",
        ["id", "user_id", "employee_code", "first_name", "last_name", "official_email", "department_id", "manager_id", "joining_date", "employment_status", "work_location"],
        e.map((x) => [x.id, x.userId, x.code, x.firstName, x.lastName, x.email, x.departmentId, x.managerId, x.joiningDate, x.status, `${plan.markers.titlePrefix}Synthetic office`]),
        { employment_status: "employment_status", joining_date: "date" },
      );
      await own("employees", e.map((x) => x.id));
    });
    await step(`${plan.attendance.length} attendance records`, async () => {
      await insertRows(
        client,
        "public.attendance_records",
        ["id", "employee_id", "work_date", "check_in_at", "check_out_at", "work_mode", "status", "late_minutes", "early_leave_minutes", "break_minutes", "worked_minutes"],
        plan.attendance,
        { work_date: "date", work_mode: "work_mode", status: "attendance_status" },
      );
      await own("attendance_records", plan.attendance.map((a) => a[0]));
    });
    await step(`${plan.leave.length} leave requests`, async () => {
      await insertRows(
        client,
        "public.leave_requests",
        ["id", "employee_id", "leave_type_id", "start_date", "end_date", "days", "reason", "status", "decided_at"],
        plan.leave.map((l) => [l.id, l.employeeId, leaveType.id, l.start, l.end, String(l.days), `${plan.markers.titlePrefix}Synthetic leave`, l.status, l.status === "approved" ? new Date() : null]),
        { start_date: "date", end_date: "date", status: "request_status" },
      );
      await own("leave_requests", plan.leave.map((l) => l.id));
    });
    await step(`${plan.wfh.length} WFH requests`, async () => {
      await insertRows(
        client,
        "public.wfh_requests",
        ["id", "employee_id", "start_date", "end_date", "reason", "status", "decided_at"],
        plan.wfh.map((w) => [w.id, w.employeeId, w.start, w.end, `${plan.markers.titlePrefix}Synthetic WFH`, w.status, w.status === "approved" ? new Date() : null]),
        { start_date: "date", end_date: "date", status: "request_status" },
      );
      await own("wfh_requests", plan.wfh.map((w) => w.id));
    });
    await step(`${plan.projects.length} projects`, async () => {
      await insertRows(client, "public.projects", ["id", "name", "code", "status", "owner_id", "department_id"], plan.projects.map((p) => [p.id, p.name, p.code, p.status, p.ownerId, p.departmentId]), { status: "project_status" });
      await own("projects", plan.projects.map((p) => p.id));
    });
    await step(`${plan.memberRows.length} project memberships`, async () => {
      await insertRows(client, "public.project_members", ["project_id", "employee_id"], plan.memberRows);
      await own("project_members", plan.memberRows.map(([p, emp]) => `${p}|${emp}`));
    });
    await step(`${plan.tasks.length} tasks`, async () => {
      await insertRows(
        client,
        "public.tasks",
        ["id", "project_id", "title", "status", "priority", "assignee_id", "created_by_id", "due_date", "progress", "completed_at"],
        plan.tasks.map((t) => [t.id, t.projectId, t.title, t.status, t.priority, t.assigneeId, t.createdById, t.dueDate, t.progress, t.status === "completed" ? new Date() : null]),
        { status: "task_status", priority: "task_priority", due_date: "date" },
      );
      await own("tasks", plan.tasks.map((t) => t.id));
    });
    await step("mark run ready", async () => {
      await client.query(`update loadtest.runs set status = 'ready' where run_id = $1 and status = 'generating'`, [plan.runId]);
    });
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

  const runId = randomBytes(5).toString("hex");
  const plan = buildPlan(n, attendanceDays, runId);
  const s = summarise(plan);
  const execute = flag("execute");
  console.log(`\nSynthetic data plan (${execute ? "EXECUTE" : "dry run — nothing is written, no connection is made"})`);
  console.log(`  run ID               : ${runId}${execute ? "" : " (a new one is drawn for the real run)"}`);
  console.log(`  employees + accounts : ${plan.employees.length}  ${JSON.stringify(s.byRole)}`);
  console.log(`  departments          : ${plan.departments.length}`);
  console.log(`  attendance records   : ${plan.attendance.length} (${plan.days} working days, today excluded)`);
  console.log(`  leave / WFH requests : ${plan.leave.length} / ${plan.wfh.length}`);
  console.log(`  projects / members   : ${plan.projects.length} / ${plan.memberRows.length}`);
  console.log(`  tasks                : ${plan.tasks.length}`);
  console.log(`  ownership records    : ${s.ownedRows}`);
  console.log(`  estimated size       : ~${s.estimatedMb} MB (limit for this script: ${MAX_ESTIMATED_MB} MB)`);
  if (s.estimatedMb > MAX_ESTIMATED_MB) throw new GuardError(`Estimated size ~${s.estimatedMb} MB is too large for Neon's free storage. Use fewer --employees or --attendance-days.`);
  if (!execute) {
    console.log("\nDry run complete. To write, add: --execute --confirm-db=<database name> (all checks in scripts/loadtest/guard.ts must pass, including the sentinel).\n");
    return;
  }

  const target = checkTarget();
  console.log(`\nTarget: host fingerprint ${target.hostFingerprint.slice(0, 12)}…, database "${target.database}", pooled: ${target.pooled}`);
  const pool = openPool(target);
  const pre = await preflightReadOnly(pool, target, { maxRealEmployees: Number(arg("max-real-employees") ?? 50) }).finally(() => pool.end());
  console.log(`Sentinel verified. Preflight (read-only): ${pre.realEmployees} non-synthetic employees, ${pre.syntheticEmployees} synthetic, ${pre.openRuns.length} uncleaned runs.`);
  if (pre.openRuns.length) throw new GuardError(`Run ${pre.openRuns.map((r) => r.run_id).join(", ")} hasn't been cleaned up. Run loadtest:cleanup for it first.`);
  if (pre.syntheticEmployees > 0) throw new GuardError("Employees with @example.test addresses already exist in this database. Remove them (or their run) before generating new data.");

  let passwordHash: string | null = null;
  const pw = process.env.LOADTEST_PASSWORD;
  if (pw) {
    if (pw.length < 12) throw new GuardError("LOADTEST_PASSWORD must be at least 12 characters.");
    const { hashPassword } = await import("@/crm/auth/crypto");
    passwordHash = await hashPassword(pw);
  }
  console.log(`Writing run ${runId}…`);
  await write(target, plan, pre, passwordHash);
  console.log(`\nDone. Run ID: ${runId}. Next: npm run loadtest:sessions -- --run-id=${runId} … (see loadtest/README.md).\n`);
});
