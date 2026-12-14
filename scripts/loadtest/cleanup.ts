/**
 * Removes exactly one load-test run: the rows recorded under its run ID in
 * loadtest.owned_rows, and what the database cascades from them (the app's own
 * rows for those synthetic people: their attendance, leave, sessions,
 * notifications…).
 *
 *   npm run loadtest:cleanup -- --run-id=<id> --confirm-db=<name>                                   # dry run (default): read-only checks and counts
 *   npm run loadtest:cleanup -- --run-id=<id> --confirm-db=<name> --execute --confirm-run=<id>      # deletes, in one serializable transaction
 *
 * With --execute, the FIRST statements of the transaction lock every table
 * cleanup can touch (SHARE ROW EXCLUSIVE, fixed order, 15 s lock_timeout per lock wait) before
 * the snapshot is taken, so concurrent DDL and concurrent generate/sessions/
 * server writes on those tables are excluded until COMMIT (see STATIC_TOUCHED
 * and the lock-strategy comment below for what this does and doesn't cover).
 *
 * Before deleting, in the same transaction, it:
 *  1. runs every guard check, the sentinel check and the read-only preflight;
 *  2. checks every owned row still carries the run's marker (email, code, title);
 *  3. walks the foreign-key constraints in the live catalog TRANSITIVELY: every
 *     constraint that points at an owned table, then every constraint that points
 *     at a table reached by ON DELETE CASCADE from those, and so on. Each
 *     constraint is identified by its OID and compared with the reviewed list
 *     (name, columns, referenced table and column, ON DELETE action, match type,
 *     deferrability); anything new, duplicated, missing or different refuses
 *     (schema drift). The OUTBOUND constraints from closure tables to other
 *     tables are compared the same way, and a doomed row that points at a file
 *     refuses. Then it refuses if any table cleanup can touch (the closure, every
 *     referencing table of a reviewed constraint including the SET NULL ones,
 *     and loadtest.*) has a trigger, rewrite rule, row-level security, policy,
 *     publication, logical replication slot or inheritance child. After the
 *     deletes, before COMMIT, the constraint and behaviour checks are repeated
 *     on a SEPARATE READ COMMITTED connection, which (unlike this transaction's
 *     snapshot) sees changes other sessions committed in the meantime;
 *  4. works out the "doomed" rows of every table in that cascade closure (the
 *     owned rows, plus every row a cascade would delete, at any depth), and for
 *     each reviewed key refuses if deleting would CASCADE-delete or SET NULL on a
 *     row that isn't this run's data. NULL references are handled explicitly;
 *  5. deletes, checks each count matches what it owns, and checks nothing owned
 *     remains. Any mismatch rolls the whole transaction back.
 *
 * It deletes only rows recorded for the given run ID (explicitly: tasks,
 * projects, employees, users, departments; everything else by cascade from
 * them), never by pattern alone, and never touches another run.
 *
 * Audit log entries written by synthetic accounts (e.g. CSV exports) would have
 * their actor set to NULL. That is refused unless --accept-audit-actor-null is
 * given; the entries themselves are kept.
 */
import type { Pool, PoolClient } from "pg";
import {
  GuardError,
  LOADTEST_TABLES,
  OWNED,
  RUN_ID_RE,
  type Target,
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
} from "./guard";

/** Tables the run owns rows in. */
const OWNED_TABLES = ["departments", "users", "employees", "attendance_records", "leave_requests", "wfh_requests", "projects", "project_members", "tasks", "sessions"] as const;
type OwnedTable = (typeof OWNED_TABLES)[number];
const isOwnedTable = (t: string): t is OwnedTable => (OWNED_TABLES as readonly string[]).includes(t);

const E = OWNED("employees");
const U = OWNED("users");
const P = OWNED("projects");
const T = OWNED("tasks");

/**
 * Reviewed foreign keys (drizzle/*.sql) into every table of the cascade closure
 * of the owned tables: 65 keys, 64 into owned tables and 1 second-level
 * (sheet_sync_records.comment_id → task_comments). `r` is the referencing row.
 *
 * Each entry is one constraint, named by drizzle's convention
 * <table>_<column>_<parent>_<referenced column>_fk. All 84 constraints in
 * drizzle/*.sql follow it; 83 reference "id" (the exception,
 * role_permissions_permission_key_permissions_key_fk, is outside the closure and
 * would be refused as unreviewed if it ever entered it).
 *
 * Policies:
 *  - "child" (CASCADE only): allowed ONLY where the referencing table has no
 *    other reference to any person, file or shared record, so each row describes
 *    nothing but the synthetic parent: notifications and sessions (user_id only),
 *    attendance_records and leave_balances (employee_id; leave_type_id points at
 *    a lookup table that isn't deleted), attendance_breaks (attendance_id only).
 *    Enforced at load: a "child" table may have no other entry in REFS.
 *  - "never": refuse if ANY row references a doomed parent row.
 *  - "nullIfDoomed" (SET NULL only): refuse if a referencing row would SURVIVE the
 *    cleanup (isn't itself doomed) and so be modified. Rows whose own owner column
 *    is NULL (e.g. a company-wide document) are never doomed, so they always count.
 *  - { refuseCascadeWhere } (CASCADE only): refuse cascade-deleted rows matching the condition.
 *  - "audit": audit_logs; refused unless --accept-audit-actor-null.
 */
type Policy = "child" | "never" | "nullIfDoomed" | "audit" | { refuseCascadeWhere: string };
type Ref = { table: string; column: string; parent: string; action: "c" | "n"; policy: Policy };
const REFS: Ref[] = [
  // → departments
  { table: "announcements", column: "department_id", parent: "departments", action: "c", policy: "never" },
  { table: "designations", column: "department_id", parent: "departments", action: "n", policy: "never" },
  { table: "employees", column: "department_id", parent: "departments", action: "n", policy: "nullIfDoomed" },
  { table: "job_openings", column: "department_id", parent: "departments", action: "n", policy: "never" },
  { table: "projects", column: "department_id", parent: "departments", action: "n", policy: "nullIfDoomed" },
  // → users
  { table: "announcements", column: "author_id", parent: "users", action: "n", policy: "never" },
  { table: "attendance_corrections", column: "reviewer_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "audit_logs", column: "actor_user_id", parent: "users", action: "n", policy: "audit" },
  { table: "auth_tokens", column: "created_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  // Tokens of a synthetic account; refused if a real admin created one (it would be their record too).
  { table: "auth_tokens", column: "user_id", parent: "users", action: "c", policy: { refuseCascadeWhere: `r.created_by_id is not null and r.created_by_id not in ${U}` } },
  // documents.employee_id is NULLABLE (company-wide documents): nullIfDoomed treats those as surviving → refused (audit N1).
  { table: "documents", column: "uploaded_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "employees", column: "user_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "files", column: "uploaded_by_id", parent: "users", action: "n", policy: "never" },
  { table: "goals", column: "created_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "leave_requests", column: "approver_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "notifications", column: "user_id", parent: "users", action: "c", policy: "child" },
  { table: "onboarding_tasks", column: "completed_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "password_reset_requests", column: "handled_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "password_reset_requests", column: "user_id", parent: "users", action: "c", policy: { refuseCascadeWhere: `r.handled_by_id is not null and r.handled_by_id not in ${U}` } },
  { table: "payroll_adjustments", column: "approved_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "payroll_adjustments", column: "created_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "payroll_runs", column: "approved_by_id", parent: "users", action: "n", policy: "never" },
  { table: "payroll_runs", column: "created_by_id", parent: "users", action: "n", policy: "never" },
  { table: "salary_structures", column: "created_by_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  { table: "sessions", column: "user_id", parent: "users", action: "c", policy: "child" },
  { table: "sheet_sync_aliases", column: "created_by_id", parent: "users", action: "n", policy: "never" },
  { table: "sheet_sync_records", column: "resolved_by_id", parent: "users", action: "n", policy: "never" },
  { table: "sheet_sync_runs", column: "actor_user_id", parent: "users", action: "n", policy: "never" },
  { table: "sheet_sync_settings", column: "updated_by_id", parent: "users", action: "n", policy: "never" },
  { table: "sheet_sync_uploads", column: "uploaded_by_id", parent: "users", action: "n", policy: "never" },
  { table: "wfh_requests", column: "approver_id", parent: "users", action: "n", policy: "nullIfDoomed" },
  // → employees
  { table: "attendance_corrections", column: "employee_id", parent: "employees", action: "c", policy: { refuseCascadeWhere: `r.reviewer_id is not null and r.reviewer_id not in ${U}` } },
  { table: "attendance_records", column: "employee_id", parent: "employees", action: "c", policy: "child" },
  { table: "candidates", column: "employee_id", parent: "employees", action: "n", policy: "never" },
  // Documents are HR records with files/Blob objects that cleanup would orphan: never deleted implicitly.
  { table: "documents", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "employees", column: "manager_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  // Goals can sit in shared review cycles and be set by real managers: never deleted implicitly.
  { table: "goals", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "interviews", column: "interviewer_id", parent: "employees", action: "n", policy: "never" },
  { table: "job_openings", column: "hiring_manager_id", parent: "employees", action: "n", policy: "never" },
  { table: "leave_balances", column: "employee_id", parent: "employees", action: "c", policy: "child" },
  // Refused if a real approver decided it, or it has an attached file (which would be orphaned).
  { table: "leave_requests", column: "employee_id", parent: "employees", action: "c", policy: { refuseCascadeWhere: `(r.approver_id is not null and r.approver_id not in ${U}) or r.document_file_id is not null` } },
  // Participation changes a meeting this run never owns (meetings are never generated): never deleted implicitly.
  { table: "meeting_participants", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "meetings", column: "organizer_id", parent: "employees", action: "n", policy: "never" },
  { table: "onboarding_tasks", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "payroll_adjustments", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  // Payslips sit inside payroll runs, which are shared: never delete them implicitly.
  { table: "payslips", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  // Reviews belong to shared review cycles (cycle_id NOT NULL): never deleted implicitly.
  { table: "performance_reviews", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "performance_reviews", column: "reviewer_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  // A synthetic employee's membership of a project that isn't this run's would change that project.
  { table: "project_members", column: "employee_id", parent: "employees", action: "c", policy: { refuseCascadeWhere: `r.project_id not in ${P}` } },
  { table: "projects", column: "owner_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  { table: "salary_structures", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "sheet_sync_aliases", column: "employee_id", parent: "employees", action: "c", policy: "never" },
  { table: "task_comments", column: "author_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  { table: "tasks", column: "assignee_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  { table: "tasks", column: "created_by_id", parent: "employees", action: "n", policy: "nullIfDoomed" },
  { table: "wfh_requests", column: "employee_id", parent: "employees", action: "c", policy: { refuseCascadeWhere: `r.approver_id is not null and r.approver_id not in ${U}` } },
  // → attendance_records
  { table: "attendance_breaks", column: "attendance_id", parent: "attendance_records", action: "c", policy: "child" },
  // → projects
  // A REAL employee's membership of a synthetic project is their record: refused.
  { table: "project_members", column: "project_id", parent: "projects", action: "c", policy: { refuseCascadeWhere: `r.employee_id not in ${E}` } },
  { table: "sheet_sync_aliases", column: "project_id", parent: "projects", action: "c", policy: "never" },
  { table: "sheet_sync_records", column: "project_id", parent: "projects", action: "n", policy: "never" },
  // A task in a synthetic project is deleted with it: allowed only if this run created it, or a synthetic person did during the test.
  { table: "tasks", column: "project_id", parent: "projects", action: "c", policy: { refuseCascadeWhere: `r.id not in ${T} and (r.created_by_id is null or r.created_by_id not in ${E} or (r.assignee_id is not null and r.assignee_id not in ${E}))` } },
  // → tasks (owned tasks AND tasks cascade-deleted with synthetic projects: the doomed set, not just owned)
  { table: "sheet_sync_records", column: "task_id", parent: "tasks", action: "n", policy: "never" },
  // Attachments point at files/Blob objects that cleanup would orphan: never deleted implicitly.
  { table: "task_attachments", column: "task_id", parent: "tasks", action: "c", policy: "never" },
  // Only comments written by this run's synthetic employees; a real (or unknown, NULL) author → refused.
  { table: "task_comments", column: "task_id", parent: "tasks", action: "c", policy: { refuseCascadeWhere: `r.author_id is null or r.author_id not in ${E}` } },
  // → task_comments (second level: comments are cascade-deleted with doomed tasks)
  { table: "sheet_sync_records", column: "comment_id", parent: "task_comments", action: "n", policy: "never" },
];

/** The constraint name drizzle gives this reference. */
const constraintName = (r: Ref) => `${r.table}_${r.column}_${r.parent}_id_fk`;

// Consistency of the reviewed list itself; a mistake here is a bug, so fail loudly at load.
for (const r of REFS) {
  const ok = r.policy === "child" || typeof r.policy === "object" ? r.action === "c" : r.policy === "nullIfDoomed" || r.policy === "audit" ? r.action === "n" : true;
  if (!ok) throw new Error(`cleanup.ts: policy of ${r.table}.${r.column} doesn't fit ON DELETE "${r.action}"`);
  if (REFS.filter((x) => constraintName(x) === constraintName(r)).length !== 1) throw new Error(`cleanup.ts: ${constraintName(r)} is listed twice`);
  if (r.policy === "child" && REFS.some((x) => x !== r && x.table === r.table)) throw new Error(`cleanup.ts: "child" table ${r.table} has other references; it needs a conditional policy`);
}

/**
 * Reviewed OUTBOUND foreign keys: constraints FROM a table in the cascade
 * closure TO a table outside it (drizzle/*.sql: 13). Deleting the closure row
 * never changes the parent, but a row that points at a FILE would leave that
 * files row and its stored object unreferenced. So:
 *  - kind "file": cleanup refuses if any doomed row of `table` has `column` set;
 *  - kind "lookup": a shared lookup/parent row that cleanup never deletes and
 *    that isn't harmed by losing one referencing row (roles, leave types,
 *    designations, work schedules), or whose referencing table has policy
 *    "never" anyway (meetings, review cycles, payroll runs).
 * Like REFS, the live catalog must match this list exactly (checkForeignKeys),
 * so a new outbound key (e.g. a file column on a child table) refuses.
 * `action` is pg_constraint.confdeltype: c cascade, n set null, a no action.
 */
type Outbound = { table: string; column: string; parent: string; action: "c" | "n" | "a"; kind: "file" | "lookup" };
const OUTBOUND: Outbound[] = [
  { table: "documents", column: "file_id", parent: "files", action: "c", kind: "file" },
  { table: "employees", column: "designation_id", parent: "designations", action: "n", kind: "lookup" },
  { table: "employees", column: "photo_file_id", parent: "files", action: "n", kind: "file" },
  { table: "employees", column: "work_schedule_id", parent: "work_schedules", action: "n", kind: "lookup" },
  { table: "goals", column: "cycle_id", parent: "review_cycles", action: "n", kind: "lookup" },
  { table: "leave_balances", column: "leave_type_id", parent: "leave_types", action: "c", kind: "lookup" },
  { table: "leave_requests", column: "document_file_id", parent: "files", action: "n", kind: "file" },
  { table: "leave_requests", column: "leave_type_id", parent: "leave_types", action: "a", kind: "lookup" },
  { table: "meeting_participants", column: "meeting_id", parent: "meetings", action: "c", kind: "lookup" },
  { table: "payslips", column: "run_id", parent: "payroll_runs", action: "c", kind: "lookup" },
  { table: "performance_reviews", column: "cycle_id", parent: "review_cycles", action: "c", kind: "lookup" },
  { table: "task_attachments", column: "file_id", parent: "files", action: "c", kind: "file" },
  { table: "users", column: "role_id", parent: "roles", action: "a", kind: "lookup" },
];
const outboundName = (o: Outbound) => `${o.table}_${o.column}_${o.parent}_id_fk`;
for (const o of OUTBOUND) {
  if (OUTBOUND.filter((x) => outboundName(x) === outboundName(o)).length !== 1) throw new Error(`cleanup.ts: ${outboundName(o)} is listed twice`);
  // A "child" table may only point outward at lookups, never at files.
  if (o.kind === "file" && REFS.some((r) => r.table === o.table && r.policy === "child")) throw new Error(`cleanup.ts: "child" table ${o.table} references files; it needs a conditional policy`);
}

/** Owned row id as text, for a row aliased `a`. */
function keyOf(t: OwnedTable, a: string) {
  if (t === "project_members") return `${a}.project_id::text || '|' || ${a}.employee_id::text`;
  if (t === "sessions") return `${a}.id`;
  return `${a}.id::text`;
}
const ownedKeys = (t: OwnedTable) => `(select row_id from loadtest.owned_rows where run_id = $1 and table_name = '${t}')`;

/**
 * SQL boolean: the row aliased `a` of `table` will be deleted by this cleanup —
 * it is owned by the run, or a CASCADE key (from REFS) points at a doomed parent
 * row, at any depth. Never NULL: each term guards against NULL references.
 * Parents are always referenced by "id" (checked against the catalog).
 */
let aliasSeq = 0;
function doomedWhere(table: string, a: string, path: string[] = []): string {
  if (path.includes(table)) throw new Error(`cleanup.ts: cascade cycle through ${[...path, table].join(" → ")}`);
  const terms: string[] = [];
  if (isOwnedTable(table)) terms.push(`(${keyOf(table, a)}) in ${ownedKeys(table)}`);
  for (const ref of REFS) {
    if (ref.table !== table || ref.action !== "c") continue;
    const p = `d${++aliasSeq}`;
    terms.push(`(${a}.${ref.column} is not null and ${a}.${ref.column} in (select ${p}.id from public.${ref.parent} ${p} where ${doomedWhere(ref.parent, p, [...path, table])}))`);
  }
  return terms.length ? `coalesce((${terms.join(" or ")}), false)` : "false";
}
/** Ids of the doomed rows of `table`. */
function doomedIds(table: string) {
  const p = `d${++aliasSeq}`;
  return `(select ${p}.id from public.${table} ${p} where ${doomedWhere(table, p)})`;
}

const n = async (client: PoolClient, sql: string, params: unknown[]) => (await client.query<{ n: number }>(sql, params)).rows[0]!.n;

/**
 * Step 3: every FOREIGN-KEY CONSTRAINT into the cascade closure of the owned
 * tables, read from the live catalog transitively, is identified individually
 * (by its OID, so two constraints on one column are two findings) and compared
 * with the reviewed list: constraint name, source schema/table/column(s),
 * referenced schema/table/column(s), ON DELETE action, column count, match type
 * and deferrability. Any constraint that is new, matches the same reviewed entry
 * twice, or differs in any of these refuses; so does a reviewed entry with no
 * constraint. Returns problems and the closure.
 */
async function checkForeignKeys(client: PoolClient) {
  const problems: string[] = [];
  const closure = new Set<string>(OWNED_TABLES);
  const seenOids = new Set<string>();
  const matched = new Map<Ref, string[]>();
  for (let grew = true; grew; ) {
    grew = false;
    const fks = await client.query<{
      oid: string;
      name: string;
      ns: string;
      tbl: string;
      cols: string[];
      refns: string;
      parent: string;
      refcols: string[];
      action: string;
      matchtype: string;
      deferrable: boolean;
    }>(
      `select c.oid::text as oid, c.conname as name, srcns.nspname as ns, src.relname as tbl,
              array(select a.attname::text from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.i) as cols,
              dstns.nspname as refns, dst.relname as parent,
              array(select a.attname::text from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.i) as refcols,
              c.confdeltype::text as action, c.confmatchtype::text as matchtype, (c.condeferrable or c.condeferred) as deferrable
         from pg_constraint c
         join pg_class src on src.oid = c.conrelid join pg_namespace srcns on srcns.oid = src.relnamespace
         join pg_class dst on dst.oid = c.confrelid join pg_namespace dstns on dstns.oid = dst.relnamespace
        where c.contype = 'f' and dstns.nspname = 'public' and dst.relname = any($1)
        order by c.oid`,
      [[...closure]],
    );
    for (const fk of fks.rows) {
      if (seenOids.has(fk.oid)) continue;
      seenOids.add(fk.oid);
      const label = `constraint ${fk.name} (oid ${fk.oid}): ${fk.ns}.${fk.tbl}(${fk.cols.join(", ")}) → ${fk.refns}.${fk.parent}(${fk.refcols.join(", ")}), ON DELETE "${fk.action}"`;
      const ref = fk.cols.length === 1 ? REFS.find((r) => r.table === fk.tbl && r.column === fk.cols[0] && r.parent === fk.parent) : undefined;
      if (!ref) problems.push(`unreviewed ${label}`);
      else {
        matched.set(ref, [...(matched.get(ref) ?? []), fk.oid]);
        const diffs: string[] = [];
        if (fk.ns !== "public") diffs.push("source schema isn't public");
        if (fk.name !== constraintName(ref)) diffs.push(`name isn't ${constraintName(ref)}`);
        if (fk.cols.length !== 1 || fk.refcols.length !== 1 || fk.refcols[0] !== "id") diffs.push("not a single column referencing id");
        if (fk.action !== ref.action) diffs.push(`ON DELETE reviewed as "${ref.action}"`);
        if (fk.matchtype !== "s") diffs.push(`match type "${fk.matchtype}" (expected simple)`);
        if (fk.deferrable) diffs.push("deferrable");
        if (diffs.length) problems.push(`${label} differs from the reviewed policy: ${diffs.join("; ")}`);
      }
      // Follow every cascade (reviewed or not), so constraints into indirectly deleted tables are checked too.
      if (fk.action === "c" && !closure.has(fk.tbl)) {
        closure.add(fk.tbl);
        grew = true;
      }
    }
  }
  for (const ref of REFS) {
    const oids = matched.get(ref) ?? [];
    if (oids.length === 0) problems.push(`reviewed constraint ${constraintName(ref)} wasn't found (schema changed)`);
    if (oids.length > 1) problems.push(`${oids.length} constraints (oids ${oids.join(", ")}) match the single reviewed entry ${constraintName(ref)}`);
  }

  // OUTBOUND: every constraint FROM a closure table TO a table outside it, also per OID.
  const out = await client.query<{ oid: string; name: string; ns: string; tbl: string; cols: string[]; refns: string; parent: string; refcols: string[]; action: string; matchtype: string; deferrable: boolean }>(
    `select c.oid::text as oid, c.conname as name, srcns.nspname as ns, src.relname as tbl,
            array(select a.attname::text from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.i) as cols,
            dstns.nspname as refns, dst.relname as parent,
            array(select a.attname::text from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.i) as refcols,
            c.confdeltype::text as action, c.confmatchtype::text as matchtype, (c.condeferrable or c.condeferred) as deferrable
       from pg_constraint c
       join pg_class src on src.oid = c.conrelid join pg_namespace srcns on srcns.oid = src.relnamespace
       join pg_class dst on dst.oid = c.confrelid join pg_namespace dstns on dstns.oid = dst.relnamespace
      where c.contype = 'f' and srcns.nspname = 'public' and src.relname = any($1)
        and not (dstns.nspname = 'public' and dst.relname = any($1))
      order by c.oid`,
    [[...closure]],
  );
  const outMatched = new Map<Outbound, string[]>();
  for (const fk of out.rows) {
    const label = `outbound constraint ${fk.name} (oid ${fk.oid}): ${fk.ns}.${fk.tbl}(${fk.cols.join(", ")}) → ${fk.refns}.${fk.parent}(${fk.refcols.join(", ")}), ON DELETE "${fk.action}"`;
    const o = fk.cols.length === 1 ? OUTBOUND.find((x) => x.table === fk.tbl && x.column === fk.cols[0] && x.parent === fk.parent) : undefined;
    if (!o) {
      problems.push(`unreviewed ${label}`);
      continue;
    }
    outMatched.set(o, [...(outMatched.get(o) ?? []), fk.oid]);
    const diffs: string[] = [];
    if (fk.refns !== "public") diffs.push("referenced schema isn't public");
    if (fk.name !== outboundName(o)) diffs.push(`name isn't ${outboundName(o)}`);
    if (fk.refcols.length !== 1 || fk.refcols[0] !== "id") diffs.push("not a single column referencing id");
    if (fk.action !== o.action) diffs.push(`ON DELETE reviewed as "${o.action}"`);
    if (fk.matchtype !== "s") diffs.push(`match type "${fk.matchtype}" (expected simple)`);
    if (fk.deferrable) diffs.push("deferrable");
    if (diffs.length) problems.push(`${label} differs from the reviewed policy: ${diffs.join("; ")}`);
  }
  for (const o of OUTBOUND) {
    const oids = outMatched.get(o) ?? [];
    if (oids.length === 0) problems.push(`reviewed outbound constraint ${outboundName(o)} wasn't found (schema changed)`);
    if (oids.length > 1) problems.push(`${oids.length} constraints (oids ${oids.join(", ")}) match the single reviewed outbound entry ${outboundName(o)}`);
  }
  return { problems, closure };
}

/**
 * Every table a cleanup DELETE can touch, for the hidden-behaviour check:
 *  - the cascade closure (rows deleted, at any depth);
 *  - every referencing table of a reviewed constraint (REFS), including the
 *    ON DELETE SET NULL ones outside the closure (audit_logs, files, meetings,
 *    payroll_runs, designations, job_openings, candidates, interviews,
 *    sheet_sync_records/runs/settings/uploads): PostgreSQL runs the referential
 *    action as an UPDATE/DELETE statement on that table for every deleted
 *    parent row, so its statement-level triggers and rules fire even when no
 *    row matches. (announcements is IN the closure: CASCADE from departments.)
 *  - loadtest.* (cleanup deletes owned_rows and updates runs).
 */
function touchedTables(closure: Set<string>) {
  return [...new Set([...closure, ...REFS.map((r) => r.table)])].sort().map((t) => `public.${t}`).concat(LOADTEST_TABLES);
}

/**
 * The same set, computed WITHOUT the catalog from the reviewed lists (owned
 * tables plus every CASCADE child in REFS, transitively, plus every REFS
 * referencing table), so it can be locked before the transaction's snapshot
 * exists. checkRun then refuses if the live catalog reaches any table outside it.
 */
const STATIC_TOUCHED: string[] = (() => {
  const closure = new Set<string>(OWNED_TABLES);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of REFS) {
      if (r.action === "c" && closure.has(r.parent) && !closure.has(r.table)) {
        closure.add(r.table);
        grew = true;
      }
    }
  }
  return [...new Set(touchedTables(closure))].sort();
})();

/**
 * Lock strategy for --execute (audit N-1/N-2). FIRST statements after
 * BEGIN ISOLATION LEVEL SERIALIZABLE, before any query takes the snapshot:
 * every table in STATIC_TOUCHED is locked IN SHARE ROW EXCLUSIVE MODE, in one
 * statement, sorted by name, with lock_timeout = 15 s, which PostgreSQL applies to EACH lock wait (43 tables → worst case several minutes, never indefinite; on
 * timeout the transaction rolls back and nothing is deleted). Held until
 * COMMIT/ROLLBACK, released automatically (transaction-scoped; can't leak).
 * While held, these are blocked on every locked table:
 *  - CREATE TRIGGER, ADD/ALTER/DROP CONSTRAINT and any new FOREIGN KEY into or
 *    out of it, CREATE RULE, ENABLE ROW LEVEL SECURITY / CREATE POLICY, ATTACH
 *    PARTITION, ALTER PUBLICATION … ADD TABLE, and every other ALTER TABLE;
 *  - INSERT/UPDATE/DELETE from other sessions (generate, sessions, the CRM
 *    server): they wait for cleanup, or cleanup waits for them (then times out).
 * Because the locks are granted before the snapshot, the snapshot (and so every
 * check and delete) includes everything committed before them, and nothing
 * affecting these tables can commit until cleanup ends.
 * NOT blocked by table locks: CREATE PUBLICATION … FOR ALL TABLES / FOR TABLES
 * IN SCHEMA, and creating a logical replication slot. Those are re-checked on a
 * SEPARATE connection at READ COMMITTED (which sees other sessions' commits)
 * just before COMMIT, and refusing then rolls the cleanup back. What that does
 * and doesn't guarantee (PostgreSQL logical decoding, snapbuild.c; details in
 * the README section "What PostgreSQL's logical decoding does…"): what matters
 * is when this transaction gets its transaction ID (here at the run row's
 * SELECT … FOR UPDATE, before any delete; LOCK TABLE assigns none). A slot
 * passes START → BUILDING_SNAPSHOT → FULL_SNAPSHOT → CONSISTENT; a transaction
 * whose ID existed before the slot reached FULL_SNAPSHOT is never decoded by
 * it, and the slot only becomes CONSISTENT after such transactions finish.
 * Changes are normally sent at commit. BUT with streaming of in-progress
 * transactions (PostgreSQL 14+; plugin must support it and the client request
 * it, e.g. a subscription with streaming = on or parallel — parallel is the
 * default for new subscriptions since PostgreSQL 18), once decoded changes
 * exceed logical_decoding_work_mem, parts of a still-running transaction can be
 * sent before commit, followed by an abort if it rolls back. So this is not a
 * guarantee: a slot that reached FULL_SNAPSHOT before this transaction's ID was
 * assigned, with a streaming consumer, could receive some of these changes
 * before the rollback (and a custom consumer could keep them). A change
 * committed in the moment between the re-check and COMMIT isn't detected.
 * Dry runs take no locks: their checks reflect the snapshot only.
 */
const LOCK_TIMEOUT_MS = 15_000;

/** Every column used on the left of `NOT IN` below without its own `is null` test (all NOT NULL in drizzle/*.sql). */
const NOT_IN_LEFT_COLUMNS: [string, string][] = [
  ["project_members", "project_id"],
  ["project_members", "employee_id"],
  ["tasks", "id"],
  ["attendance_records", "employee_id"],
  ["leave_requests", "employee_id"],
  ["wfh_requests", "employee_id"],
  ["sessions", "user_id"],
];

/**
 * Every column on the left of a `NOT LIKE` in the integrity checks below (all NOT NULL in drizzle/0000_init.sql).
 * `NULL NOT LIKE '…'` is NULL, so a NULL value would make the integrity check silently pass.
 */
const NOT_LIKE_COLUMNS: [string, string][] = [
  ["employees", "official_email"],
  ["employees", "employee_code"],
  ["users", "email"],
  ["departments", "code"],
  ["projects", "code"],
  ["tasks", "title"],
];

/** All columns that must be NOT NULL in the live schema before cleanup's checks run. */
const NULL_SENSITIVE_COLUMNS: [string, string][] = [...NOT_IN_LEFT_COLUMNS, ...NOT_LIKE_COLUMNS];

/** Steps 2–4. Throws GuardError on any problem. Returns counts of existing owned rows. */
async function checkRun(client: PoolClient, runId: string, execute: boolean) {
  const m = markers(runId);
  // When deleting, the table locks taken before the snapshot already exclude concurrent generate/sessions
  // writes; the run row is locked as well.
  const run = await client.query<{ status: string }>(`select status from loadtest.runs where run_id = $1${execute ? " for update" : ""}`, [runId]);
  if (!run.rows.length) throw new GuardError(`Run ${runId} doesn't exist in loadtest.runs.`);
  if (run.rows[0]!.status === "cleaned") throw new GuardError(`Run ${runId} has already been cleaned up.`);

  // Columns used on the LEFT of a `NOT IN` without an explicit NULL test (the right sides, loadtest.owned_rows,
  // are proven NOT NULL by assertSentinel), and every column on the left of a `NOT LIKE` in the integrity checks.
  // A NULL there would make the comparison NULL and silently skip a refusal or integrity finding, so they must
  // be NOT NULL in the live schema (as in drizzle/*.sql). Runs before any of those queries. Fail closed.
  const leftCols = await client.query<{ rel: string; col: string; notnull: boolean }>(
    `select c.relname as rel, a.attname as col, a.attnotnull as notnull
       from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace ns on ns.oid = c.relnamespace
      where ns.nspname = 'public' and a.attnum > 0 and not a.attisdropped and (c.relname, a.attname) in (${NULL_SENSITIVE_COLUMNS.map((x) => `('${x[0]}', '${x[1]}')`).join(", ")})`,
  );
  const leftOk = new Set(leftCols.rows.filter((x) => x.notnull).map((x) => `${x.rel}.${x.col}`));
  const leftBad = NULL_SENSITIVE_COLUMNS.map(([t, c]) => `${t}.${c}`).filter((k) => !leftOk.has(k));
  if (leftBad.length) throw new GuardError(`These columns must exist and be NOT NULL for cleanup's checks to be sound: ${leftBad.join(", ")}. Refusing to continue.`);

  const unknownTables = await n(client, `select count(*)::int as n from loadtest.owned_rows where run_id = $1 and table_name <> all($2)`, [runId, [...OWNED_TABLES]]);
  if (unknownTables) throw new GuardError(`Run ${runId} records rows in tables this script doesn't know. Refusing to continue.`);

  // 2. Owned rows still carry the run's marker, and children belong to owned parents.
  const integrity: [string, string, unknown[]][] = [
    ["owned employees without the run's email/code", `select count(*)::int as n from public.employees where id in ${E} and (official_email not like $2 or employee_code not like $3)`, [runId, m.emailLike, `${m.codePrefix}%`]],
    ["owned accounts without the run's email", `select count(*)::int as n from public.users where id in ${U} and email not like $2`, [runId, m.emailLike]],
    ["owned departments without the run's code", `select count(*)::int as n from public.departments where id in ${OWNED("departments")} and code not like $2`, [runId, `${m.codePrefix}%`]],
    ["owned projects without the run's code", `select count(*)::int as n from public.projects where id in ${P} and code not like $2`, [runId, `${m.codePrefix}%`]],
    ["owned tasks without the run's title", `select count(*)::int as n from public.tasks where id in ${T} and title not like $2`, [runId, `${m.titlePrefix}%`]],
    ["owned attendance of non-owned employees", `select count(*)::int as n from public.attendance_records where id in ${OWNED("attendance_records")} and employee_id not in ${E}`, [runId]],
    ["owned leave of non-owned employees", `select count(*)::int as n from public.leave_requests where id in ${OWNED("leave_requests")} and employee_id not in ${E}`, [runId]],
    ["owned WFH of non-owned employees", `select count(*)::int as n from public.wfh_requests where id in ${OWNED("wfh_requests")} and employee_id not in ${E}`, [runId]],
    ["owned memberships outside owned projects/employees", `select count(*)::int as n from public.project_members pm where (${keyOf("project_members", "pm")}) in ${ownedKeys("project_members")} and (pm.project_id not in ${P} or pm.employee_id not in ${E})`, [runId]],
    ["owned sessions of non-owned accounts", `select count(*)::int as n from public.sessions where id in ${ownedKeys("sessions")} and user_id not in ${U}`, [runId]],
  ];
  const problems: string[] = [];
  for (const [label, sql, params] of integrity) {
    const c = await n(client, sql, params);
    if (c) problems.push(`${label}: ${c}`);
  }

  // 3. Every FK into the cascade closure is reviewed, with the expected ON DELETE action.
  const fk = await checkForeignKeys(client);
  problems.push(...fk.problems);
  if (problems.length) throw new GuardError(`Cleanup of run ${runId} refused:\n  - ${problems.join("\n  - ")}`);
  // No trigger, rule, RLS policy, publication, logical slot or inheritance child on any table a delete, cascade or SET NULL can reach.
  await assertNoHiddenBehaviour(client, touchedTables(fk.closure));
  // When deleting, every table the live catalog says cleanup can touch must be among the tables locked before the snapshot.
  if (execute) {
    const unlocked = touchedTables(fk.closure).filter((t) => !STATIC_TOUCHED.includes(t));
    if (unlocked.length) throw new GuardError(`Cleanup could touch tables that weren't locked first (${unlocked.join(", ")}). Refusing to continue.`);
  }

  // No doomed row may point at a file (the files row and its stored object would be left unreferenced).
  for (const o of OUTBOUND) {
    if (o.kind !== "file") continue;
    const c = await n(client, `select count(*)::int as n from public.${o.table} x where ${doomedWhere(o.table, "x")} and x.${o.column} is not null`, [runId]);
    if (c) problems.push(`${c} row(s) of ${o.table} that would be deleted reference a file via ${o.column}; the file would be left unreferenced`);
  }

  // 4. No cascade or SET NULL may reach a row outside this run's data (doomed sets include indirect cascades).
  let auditRows = 0;
  for (const ref of REFS) {
    if (ref.policy === "child") continue;
    let where: string;
    if (ref.policy === "never" || ref.policy === "audit") where = "true";
    else if (ref.policy === "nullIfDoomed") where = `not ${doomedWhere(ref.table, "r")}`;
    else where = ref.policy.refuseCascadeWhere;
    const c = await n(client, `select count(*)::int as n from public.${ref.table} r where r.${ref.column} is not null and r.${ref.column} in ${doomedIds(ref.parent)} and (${where})`, [runId]);
    if (!c) continue;
    if (ref.policy === "audit") auditRows = c;
    else problems.push(`${c} row(s) in ${ref.table} outside this run reference doomed ${ref.parent} rows via ${ref.column} (deleting would ${ref.action === "c" ? "delete" : "modify"} them)`);
  }
  if (auditRows && !flag("accept-audit-actor-null")) problems.push(`${auditRows} audit log entries were written by this run's accounts; their actor would become NULL. Re-run with --accept-audit-actor-null to accept that (the entries are kept).`);

  if (problems.length) throw new GuardError(`Cleanup of run ${runId} refused:\n  - ${problems.join("\n  - ")}`);

  const counts = {} as Record<OwnedTable, { owned: number; existing: number }>;
  for (const t of OWNED_TABLES) {
    counts[t] = {
      owned: await n(client, `select count(*)::int as n from loadtest.owned_rows where run_id = $1 and table_name = $2`, [runId, t]),
      existing: await n(client, `select count(*)::int as n from public.${t} x where (${keyOf(t, "x")}) in ${ownedKeys(t)}`, [runId]),
    };
  }
  // Every table the cascade reaches, with how many rows will go (owned + cascaded).
  const cascade: Record<string, number> = {};
  for (const t of [...fk.closure].sort()) cascade[t] = await n(client, `select count(*)::int as n from public.${t} x where ${doomedWhere(t, "x")}`, [runId]);
  return { counts, cascade, auditRows };
}

async function deleteRun(client: PoolClient, pool: Pool, runId: string, counts: Record<OwnedTable, { owned: number; existing: number }>) {
  const del = async (label: string, sql: string, expected: number) => {
    const res = await client.query(sql, [runId]);
    if (res.rowCount !== expected) throw new Error(`${label}: deleted ${res.rowCount}, expected ${expected}`);
    console.log(`  ✓ ${label}: ${res.rowCount}`);
  };
  // Order: tasks, projects, employees (cascades their own rows), users (sessions, notifications), departments.
  await del("tasks", `delete from public.tasks where id in ${T}`, counts.tasks.existing);
  await del("projects (with their memberships)", `delete from public.projects where id in ${P}`, counts.projects.existing);
  await del("employees (with their attendance, leave, WFH…)", `delete from public.employees where id in ${E}`, counts.employees.existing);
  await del("accounts (with their sessions, notifications…)", `delete from public.users where id in ${U}`, counts.users.existing);
  await del("departments", `delete from public.departments where id in ${OWNED("departments")}`, counts.departments.existing);

  for (const t of OWNED_TABLES) {
    const left = await n(client, `select count(*)::int as n from public.${t} x where (${keyOf(t, "x")}) in ${ownedKeys(t)}`, [runId]);
    if (left) throw new Error(`${left} owned row(s) remain in ${t}`);
  }
  // Final re-check on a SEPARATE connection at READ COMMITTED. This transaction's own catalog reads use
  // its SERIALIZABLE snapshot and can't see other sessions' commits; a fresh connection can. The table
  // locks already block DDL on the locked tables; this catches what they can't (CREATE PUBLICATION FOR ALL
  // TABLES / FOR TABLES IN SCHEMA, new logical replication slots) and re-verifies every constraint and
  // behaviour. Catalog reads take no table locks, so this can't wait on our own locks.
  const fresh = await pool.connect();
  try {
    await fresh.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    const again = await checkForeignKeys(fresh);
    if (again.problems.length) throw new GuardError(`The schema changed during cleanup; rolled back:\n  - ${again.problems.join("\n  - ")}`);
    await assertNoHiddenBehaviour(fresh, touchedTables(again.closure));
    await fresh.query("COMMIT");
  } catch (e) {
    await fresh.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    fresh.release();
  }
  await client.query(`delete from loadtest.owned_rows where run_id = $1`, [runId]);
  await client.query(`update loadtest.runs set status = 'cleaned', cleaned_at = now() where run_id = $1`, [runId]);
}

function report(runId: string, r: Awaited<ReturnType<typeof checkRun>>) {
  console.log(`\nRun ${runId}: owned rows (recorded / still present)`);
  for (const [t, c] of Object.entries(r.counts)) console.log(`  ${t.padEnd(24)} ${String(c.owned).padStart(8)} / ${c.existing}`);
  console.log("Rows that will be deleted, per table (owned + cascaded, at any depth):");
  for (const [t, c] of Object.entries(r.cascade)) if (c) console.log(`  ${t.padEnd(24)} ${String(c).padStart(8)}`);
  if (r.auditRows) console.log(`Audit entries kept with actor set to NULL: ${r.auditRows}`);
}

main(async () => {
  const runId = arg("run-id") ?? "";
  if (!RUN_ID_RE.test(runId)) throw new GuardError("--run-id=<10 hex characters> is required.");
  const execute = flag("execute");
  if (execute && arg("confirm-run") !== runId) throw new GuardError("--execute needs --confirm-run=<run ID>, typed again.");

  const target: Target = checkTarget();
  const pool = openPool(target);
  try {
    console.log(`\nCleanup of run ${runId} on host ${target.hostFingerprint.slice(0, 12)}…, database "${target.database}" (${execute ? "EXECUTE" : "dry run — read-only"})`);
    await preflightReadOnly(pool, target, { maxRealEmployees: Number(arg("max-real-employees") ?? 50) });
    const client = await pool.connect();
    let committing = false;
    try {
      await client.query(execute ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY");
      // --execute: lock every touchable table BEFORE the first query fixes the snapshot (see STATIC_TOUCHED).
      if (execute) await lockTables(client, STATIC_TOUCHED, "SHARE ROW EXCLUSIVE", LOCK_TIMEOUT_MS);
      await assertSentinel(client, target);
      const r = await checkRun(client, runId, execute);
      report(runId, r);
      if (!execute) {
        await client.query("ROLLBACK");
        console.log(`\nDry run complete; all checks passed. To delete, add: --execute --confirm-run=${runId}\n`);
        return;
      }
      console.log("\nDeleting…");
      await deleteRun(client, pool, runId, r.counts);
      committing = true;
      await client.query("COMMIT");
      console.log(`\nRun ${runId} cleaned up and committed.\n`);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      // If COMMIT itself failed (e.g. the connection dropped), the server may already have committed.
      if (committing)
        throw new Error(
          `COMMIT failed and the outcome is UNKNOWN: the run may or may not have been deleted. Don't assume either. Check with a dry run: npm run loadtest:cleanup -- --run-id=${runId} --confirm-db=${target.database} (it reports "already been cleaned up" if the commit succeeded). ${e instanceof Error ? e.message : e}`,
        );
      if (e instanceof GuardError) throw e;
      throw new Error(`Cleanup rolled back before COMMIT, nothing was deleted: ${e instanceof Error ? e.message : e}`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
});
