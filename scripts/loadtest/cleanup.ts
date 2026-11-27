/**
 * Removes everything the load-test scripts created, and anything the app
 * created for synthetic accounts during a test (their attendance, leave,
 * sessions, notifications… cascade with them).
 *
 *   npm run loadtest:cleanup                                        # dry run: counts only (connects read-only)
 *   npm run loadtest:cleanup -- --execute --confirm-db=<name>       # deletes, in one transaction
 *
 * Only rows marked as synthetic are touched: emails @example.test, codes
 * starting "LT-", task titles starting "[LT] ". Real records are never matched.
 */
import { CODE_PREFIX, TEST_EMAIL_DOMAIN, TITLE_PREFIX, checkTarget, flag, main, openPool } from "./guard";

const email = `%@${TEST_EMAIL_DOMAIN}`;
const code = `${CODE_PREFIX}%`;
const title = `${TITLE_PREFIX}%`;

const COUNTS: [string, string, unknown[]][] = [
  ["sessions of synthetic accounts", `select count(*)::int as n from sessions s join users u on u.id = s.user_id where u.email like $1`, [email]],
  ["synthetic tasks", `select count(*)::int as n from tasks where title like $1`, [title]],
  ["synthetic projects", `select count(*)::int as n from projects where code like $1`, [code]],
  ["synthetic employees", `select count(*)::int as n from employees where official_email like $1`, [email]],
  ["synthetic accounts", `select count(*)::int as n from users where email like $1`, [email]],
  ["synthetic departments", `select count(*)::int as n from departments where code like $1`, [code]],
];

const DELETES: [string, string, unknown[]][] = [
  ["tasks", `delete from tasks where title like $1`, [title]],
  ["projects (and their members/tasks)", `delete from projects where code like $1`, [code]],
  ["employees (and their attendance, leave, WFH, balances…)", `delete from employees where official_email like $1`, [email]],
  ["accounts (and their sessions, notifications…)", `delete from users where email like $1`, [email]],
  ["departments", `delete from departments where code like $1`, [code]],
];

main(async () => {
  const target = checkTarget();
  const pool = openPool(target);
  try {
    console.log(`\nCleanup on host ${target.hostFingerprint.slice(0, 12)}…, database "${target.database}" (${flag("execute") ? "EXECUTE" : "dry run — read-only counts"})`);
    for (const [label, sql, params] of COUNTS) console.log(`  ${label.padEnd(34)} ${(await pool.query<{ n: number }>(sql, params)).rows[0]!.n}`);
    if (!flag("execute")) {
      console.log("\nDry run complete. To delete, add: --execute --confirm-db=<database name>\n");
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const [label, sql, params] of DELETES) console.log(`  ✓ ${label}: ${(await client.query(sql, params)).rowCount}`);
      await client.query("COMMIT");
      console.log("\nCleanup committed.\n");
    } catch (e) {
      await client.query("ROLLBACK");
      throw new Error(`Cleanup rolled back, nothing was deleted: ${e instanceof Error ? e.message : e}`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
});
