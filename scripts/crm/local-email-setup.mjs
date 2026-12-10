/**
 * Local Resend setup for the employee portal. Run it in your own terminal
 * window (not through a chat or CI log):
 *
 *   node scripts/crm/local-email-setup.mjs set     # type/paste the two secrets (hidden) into .env.local
 *   node scripts/crm/local-email-setup.mjs check   # are they set? does Resend accept the API key?
 *   node scripts/crm/local-email-setup.mjs proxy   # webhook-only proxy on :3100 for a dev tunnel
 *
 * Guarantees
 * - No secret value is ever printed, logged or passed on a command line.
 * - `set` changes only RESEND_API_KEY / RESEND_WEBHOOK_SECRET (and adds the two
 *   non-secret sender settings if they are missing). Every other line of
 *   .env.local is kept exactly as it is; no variable is duplicated.
 * - `check` makes one read-only request to Resend (GET /domains). It sends no
 *   email and changes nothing.
 * - `proxy` forwards ONLY `POST /api/webhooks/resend` to the local CRM and
 *   answers 404 to everything else, so a tunnel never exposes the rest of the
 *   app. Signature verification stays in the CRM and is never bypassed.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const ENV_FILE = path.join(process.cwd(), ".env.local");
const SENDER = { EMAIL_FROM: '"MIDIS CRM <connect@midis.in>"', EMAIL_REPLY_TO: "connect@midis.in" };

function readEnv() {
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) values[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return { text, values };
}

/** Replaces the first assignment of each key, drops later duplicates, appends missing keys. Other lines untouched. */
function writeEnv(text, updates) {
  const done = new Set();
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    if (key && key in updates) {
      if (!done.has(key)) out.push(`${key}=${updates[key]}`);
      done.add(key);
    } else out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  for (const [k, v] of Object.entries(updates)) if (!done.has(k)) out.push(`${k}=${v}`);
  fs.writeFileSync(ENV_FILE, `${out.join("\n")}\n`, { mode: 0o600 });
}

function askHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) return reject(new Error("Run this in an interactive terminal window so the input can be hidden."));
    process.stdout.write(question);
    let value = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const looksLikeKey = (v) => /^re_[A-Za-z0-9_-]{16,}$/.test(v);
const looksLikeSecret = (v) => /^whsec_[A-Za-z0-9+/=]{20,}$/.test(v);

async function set() {
  const { text, values } = readEnv();
  console.log(`Updating ${ENV_FILE}\nInput is hidden. Press Enter on an empty line to keep what is already there.\n`);
  const updates = {};
  const key = await askHidden(`RESEND_API_KEY (${values.RESEND_API_KEY ? "currently set" : "not set"}): `);
  if (key) {
    if (!looksLikeKey(key)) throw new Error("That doesn't look like a Resend API key (expected re_…). Nothing was changed.");
    updates.RESEND_API_KEY = key;
  }
  const secret = await askHidden(`RESEND_WEBHOOK_SECRET (${values.RESEND_WEBHOOK_SECRET ? "currently set" : "not set"}): `);
  if (secret) {
    if (!looksLikeSecret(secret)) throw new Error("That doesn't look like a webhook signing secret (expected whsec_…). Nothing was changed.");
    updates.RESEND_WEBHOOK_SECRET = secret;
  }
  for (const [k, v] of Object.entries(SENDER)) if (!values[k]) updates[k] = v;
  if (!Object.keys(updates).length) return console.log("Nothing to change.");
  writeEnv(text, updates);
  console.log(`Saved: ${Object.keys(updates).join(", ")} (values not shown). Restart \`npm run dev\` to load them.`);
}

async function check() {
  const { values } = readEnv();
  const state = (ok, label, note) => console.log(`${ok ? "  ok  " : " MISSING"} ${label}${note ? ` — ${note}` : ""}`);
  console.log(fs.existsSync(ENV_FILE) ? ".env.local found" : ".env.local not found");
  const key = values.RESEND_API_KEY ?? "";
  const secret = values.RESEND_WEBHOOK_SECRET ?? "";
  state(looksLikeKey(key), "RESEND_API_KEY", key ? (looksLikeKey(key) ? "set (hidden)" : "set but not in the re_… format") : "not set");
  state(looksLikeSecret(secret), "RESEND_WEBHOOK_SECRET", secret ? (looksLikeSecret(secret) ? "set (hidden)" : "set but not in the whsec_… format") : "not set");
  state(values.EMAIL_FROM === "MIDIS CRM <connect@midis.in>", "EMAIL_FROM", values.EMAIL_FROM ? "sender is connect@midis.in" : "not set");
  state((values.EMAIL_REPLY_TO ?? "").toLowerCase() === "connect@midis.in", "EMAIL_REPLY_TO", values.EMAIL_REPLY_TO ? "test mailbox is connect@midis.in" : "not set");
  const exposed = Object.keys(values).filter((k) => k.startsWith("NEXT_PUBLIC_") && /RESEND|WEBHOOK|SECRET|API_KEY/i.test(k));
  state(exposed.length === 0, "no credential in a NEXT_PUBLIC_ variable", exposed.join(", "));
  if (!looksLikeKey(key)) return void (process.exitCode = 1);

  // Read-only: lists sending domains. Sends nothing. A "sending only" key is refused here but is still a valid key.
  try {
    const res = await fetch("https://api.resend.com/domains", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    const body = await res.json().catch(() => ({}));
    const name = typeof body.name === "string" ? body.name : "";
    if (res.ok) {
      const domains = Array.isArray(body.data) ? body.data : [];
      const midis = domains.find((d) => d.name === "midis.in");
      console.log(`  ok   Resend accepted the API key (HTTP ${res.status}); ${domains.length} domain(s) on the account`);
      console.log(midis ? `  ok   midis.in is on the account, status: ${midis.status}` : " WARN  midis.in is not among the account's domains");
    } else if (res.status === 401 && name === "restricted_api_key") {
      console.log("  ok   Resend recognised the API key (it is a sending-only key, which is enough for the CRM)");
    } else {
      console.log(` FAIL  Resend refused the API key: HTTP ${res.status} ${name || "unknown_error"}`);
      process.exitCode = 1;
    }
  } catch (e) {
    console.log(` FAIL  Couldn't reach Resend: ${e instanceof Error ? e.name : "error"}`);
    process.exitCode = 1;
  }
}

function proxy() {
  const listen = Number(process.env.WEBHOOK_PROXY_PORT ?? 3100);
  const target = Number(process.env.CRM_PORT ?? 3000);
  const PATH = "/api/webhooks/resend";
  http
    .createServer((req, res) => {
      const allowed = req.method === "POST" && req.url === PATH;
      console.log(`${new Date().toISOString()} ${req.method} ${req.url?.slice(0, 80)} → ${allowed ? "forwarded" : "404"}`);
      if (!allowed) {
        req.resume();
        res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      // Pass the body and the svix-* headers through untouched: the CRM verifies the signature over the exact bytes.
      const headers = { ...req.headers, host: `localhost:${target}` };
      const upstream = http.request({ host: "127.0.0.1", port: target, path: PATH, method: "POST", headers }, (up) => {
        console.log(`  CRM answered ${up.statusCode}`);
        res.writeHead(up.statusCode ?? 502, { "Content-Type": up.headers["content-type"] ?? "application/json" });
        up.pipe(res);
      });
      upstream.on("error", () => res.writeHead(502).end());
      req.pipe(upstream);
    })
    .listen(listen, "127.0.0.1", () => console.log(`Webhook-only proxy: http://127.0.0.1:${listen}${PATH} → http://localhost:${target}${PATH}\nPoint your HTTPS tunnel at port ${listen} (not ${target}).`));
}

const command = process.argv[2];
const run = { set, check, proxy }[command];
if (!run) {
  console.log("Usage: node scripts/crm/local-email-setup.mjs <set|check|proxy>");
  process.exit(2);
}
Promise.resolve(run()).catch((e) => {
  console.error(e instanceof Error ? e.message : "Failed.");
  process.exit(1);
});
