/**
 * Read-only migration status for a Neon database. Changes nothing.
 *
 *   npm run crm:migration-status
 *
 * Run it in your own PowerShell window: it asks for the connection string
 * with hidden input (or reads DATABASE_URL), opens a READ ONLY transaction,
 * and prints only non-secret facts: the Neon endpoint ID and database name
 * (compare them with the Neon console to be sure of the target), which
 * migrations in ./drizzle are applied or pending, whether the Birthday
 * objects (0007) exist, and whether the Break Timings objects that 0007
 * created and 0008_remove_break_timings drops are still there, with their row
 * count (0008 refuses to run while that table holds rows).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Pool } from "pg";

function promptHidden(label: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return resolve("");
    process.stdout.write(`${label}: `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function main() {
  const url = process.env.DATABASE_URL?.trim() || (await promptHidden("Neon direct connection string (hidden)"));
  if (!url) {
    console.log("No connection string given. Run this in your own PowerShell window.");
    process.exitCode = 1;
    return;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    console.log("That is not a valid connection URL.");
    process.exitCode = 1;
    return;
  }
  const target = u.hostname.endsWith(".neon.tech")
    ? `Neon endpoint ${u.hostname.split(".")[0].replace(/-pooler$/, "")}`
    : `host ${u.hostname} (NOT a Neon host)`;
  console.log(`\nTarget: ${target}, database "${u.pathname.slice(1)}", ${u.hostname.includes("-pooler") ? "POOLED (use the direct one to migrate)" : "direct"} connection`);

  const journal = JSON.parse(fs.readFileSync(path.join(process.cwd(), "drizzle/meta/_journal.json"), "utf8")) as {
    entries: { tag: string; when: number }[];
  };
  const pool = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 15000 });
  pool.on("error", () => undefined);
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    const hasDrizzle = (await client.query("select to_regclass('drizzle.__drizzle_migrations') as t")).rows[0].t;
    const applied: { hash: string; created_at: string }[] = hasDrizzle
      ? (await client.query("select hash, created_at from drizzle.__drizzle_migrations order by created_at")).rows
      : [];
    const appliedHashes = new Set(applied.map((r) => r.hash));
    const lastAt = applied.length ? Number(applied[applied.length - 1].created_at) : 0;
    console.log(`\nMigrations recorded in the database: ${applied.length}`);
    for (const e of journal.entries) {
      const sql = fs.readFileSync(path.join(process.cwd(), "drizzle", `${e.tag}.sql`), "utf8");
      const hash = crypto.createHash("sha256").update(sql).digest("hex");
      const state = appliedHashes.has(hash) ? "applied" : e.when <= lastAt ? "recorded as older than the last applied one, but hash differs" : "PENDING";
      console.log(`  ${state.padEnd(8)} ${e.tag}`);
    }
    const objs = (
      await client.query(`select
        to_regclass('public.employee_break_schedules') is not null as breaks,
        to_regclass('public.employee_birthday_greetings') is not null as greetings,
        exists(select 1 from pg_type where typname = 'break_type') as break_type,
        exists(select 1 from pg_type where typname = 'birthday_email_status') as email_status`)
    ).rows[0];
    const breakRows: number | null = objs.breaks
      ? (await client.query("select count(*)::int as n from public.employee_break_schedules")).rows[0].n
      : null;
    console.log("\nBirthday objects (created by 0007, kept):");
    console.log(`  table employee_birthday_greetings  ${objs.greetings ? "exists" : "missing"}`);
    console.log(`  enum  birthday_email_status        ${objs.email_status ? "exists" : "missing"}`);
    console.log("Break Timings objects (created by 0007, dropped by 0008):");
    console.log(`  table employee_break_schedules     ${objs.breaks ? `exists, ${breakRows} row(s)${breakRows ? " (0008 will refuse to run)" : ""}` : "missing"}`);
    console.log(`  enum  break_type                   ${objs.break_type ? "exists" : "missing"}`);
    const counts = (await client.query("select (select count(*) from employees)::int as employees, (select count(*) from users)::int as users")).rows[0];
    console.log(`\nExisting rows (unchanged by these migrations): employees=${counts.employees}, users=${counts.users}`);
    await client.query("ROLLBACK");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Status check failed:", err instanceof Error ? err.message.replace(/postgres(ql)?:\/\/\S+/g, "[connection string]") : "unknown error");
  process.exitCode = 1;
});
