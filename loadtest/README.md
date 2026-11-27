# MIDIS CRM load testing (free resources only)

This folder and `scripts/loadtest/` prepare performance tests for the employee portal using only free resources: Vercel Hobby, Neon Free (`midis-crm-test`), a local computer and open-source k6.

**Nothing here has been run against any database or deployment yet.** Each step that writes data, changes a setting or sends traffic needs explicit approval first.

## Contents

| File | Purpose |
|---|---|
| `scripts/loadtest/guard.ts` | Safety checks shared by every database script. See "Safeguards" below. |
| `scripts/loadtest/fingerprint.ts` | Prints a database host's SHA-256 fingerprint (never connects), so the safety variables can be set without copying hosts or passwords anywhere. |
| `scripts/loadtest/local-preflight.ts` | Checks the shell before starting the CRM locally: test database, no email key, no Blob token, not on Vercel. |
| `scripts/loadtest/generate.ts` | Synthetic data generator: departments, accounts, employees in a reporting tree, attendance, leave, WFH, projects, tasks. Dry run by default. |
| `scripts/loadtest/sessions.ts` | Creates test sign-in sessions for synthetic accounts and writes them to a file outside the repository. Dry run by default. |
| `scripts/loadtest/cleanup.ts` | Removes all synthetic data and sessions. Read-only counts by default. |
| `loadtest/k6/lib/config.js` | k6 target guard (rejects Production addresses), stage profiles, safety thresholds. |
| `loadtest/k6/lib/session.js` | Loads the sessions file; the setup identity check. |
| `loadtest/k6/crm.js` | Role-based browsing load test: dashboard, attendance, leave, WFH, tasks, employees, reports, payroll, settings. |
| `loadtest/k6/auth.js` | Authentication and role-permission checks (1 VU, functional). |

npm scripts: `loadtest:fingerprint`, `loadtest:preflight`, `loadtest:generate`, `loadtest:sessions`, `loadtest:cleanup`.

## Safeguards

**Database scripts (generate, sessions, cleanup).** A script connects only when **all** of these hold:

1. The connection string comes from `LOADTEST_DATABASE_URL`. `DATABASE_URL` and the other variables the app reads are ignored.
2. It is not running on Vercel.
3. The host's fingerprint equals `LOADTEST_DB_HOST_SHA256`, the `midis-crm-test` host, confirmed by a person in the Neon console.
4. The host is **not** in `LOADTEST_DENY_HOST_SHA256`, which must contain the production host's fingerprint. If the deny list is empty, the script refuses to run.
5. `--confirm-db=<database name>` matches the URL.
6. Writes also need `--execute`, and a read-only preflight first. It refuses if the database lacks the CRM schema, holds more than 50 non-synthetic employees (`--max-real-employees`), or already holds synthetic data.

Every refusal was exercised with a fake `.invalid` host: each stopped before any connection.

**Synthetic data** is always marked so cleanup can find it, and real records never match:
- emails `lt-NNNNN@example.test` (a reserved domain that can't receive mail);
- codes `LT-…`;
- task, leave and WFH texts start `[LT] `.

**Sessions file.** It holds raw session tokens, valid only against the test database. It must be written **outside the repository** (enforced), and should be deleted after testing.

**k6.** The target guard runs before any request:
- **Always refused:** `new-midis-ten.vercel.app`, `new-midis-alins-projects-358542a0.vercel.app`, `new-midis-git-main-…`, `midis.in` and any `*.midis.in` host, and anything that isn't localhost or a new-midis Preview URL.
- **Preview targets** need `ALLOW_REMOTE_HOST=<exact host>`, must use https, and are limited to the **smoke** stage.
- **Stages above smoke** need `CONFIRM_STAGE=<stage>`.
- **`setup()` identity check:** each role's session must open the dashboard as an `@example.test` account. These sessions exist only in the test database, so a mistaken target (including a Production deployment URL) stops here.
- **Automatic abort** if more than 5% of requests fail.

**Email.** No email is sent:
- the local preflight requires `RESEND_API_KEY` to be unset (the app then skips email: `src/crm/lib/email.ts`, "not_configured");
- synthetic addresses use `@example.test`, which the app also suppresses.

Do not run tests on a deployment that has a Resend key.

## Free-tier limits (verified 27 Nov 2026)

| Resource | Limit | Source / evidence |
|---|---|---|
| Vercel plan | **Hobby** (`vercel billing overview`) | CLI |
| Vercel included usage | 4 h Active CPU, 1 M function invocations, 360 GB-hrs memory per month | [Fluid compute pricing](https://vercel.com/docs/functions/usage-and-pricing), [Pricing](https://vercel.com/pricing) |
| Vercel overage on Hobby | **The whole Hobby team is paused, Production included (503)**, for up to 30 days, and doesn't resume on its own | [Hobby plan](https://vercel.com/docs/plans/hobby), [Limits](https://vercel.com/docs/limits) |
| Current Vercel usage this month | **Unknown**: the CLI returns no billing data on Hobby. Check Dashboard → Usage. | `vercel billing usage` |
| Vercel function | Region `iad1` (US East), no failover; up to 2 GB / 1 vCPU, 300 s max | `vercel project inspect`; [Functions limits](https://vercel.com/docs/functions/limitations) |
| Preview protection | Vercel Authentication on (302 to vercel.com/sso-api) | One request to a Preview URL |
| Neon plan | `midis-crm-test` and `midis-crm-production` are **separate** resources, both on **Free** | `vercel integration list`, `vercel integration resource inspect` |
| Neon compute | 100 CU-hours per project per month; autoscaling up to **2 CU** (~8 GB RAM); suspends after 5 min idle (can't be disabled on Free); when CU-hours run out the compute is suspended until next month | [Neon plans](https://neon.com/docs/introduction/plans), [Free plan FAQ](https://neon.com/faqs/free-plan-limits-and-quotas) |
| Neon connections | 104–112 direct `max_connections` at 0.25 CU (more at larger sizes); **up to 10,000 through the pooled (PgBouncer) endpoint** | [Manage computes](https://neon.com/docs/manage/computes) |
| Neon storage | About 0.5–1 GB per project (Neon's own pages differ) | Neon FAQs above |
| Neon region and current usage | **Not verified**: no Neon CLI or console access from here. Check in the Neon console. | — |
| App connection pool | `pg.Pool` with `max = DATABASE_POOL_MAX` (default 5) per server process | `src/crm/db/index.ts` |

### What this means

- **Never load-test on Vercel beyond a smoke test.**
  - Preview shares the Hobby allowance with Production, and going over pauses Production for up to 30 days.
  - Estimate: one SSR page costs roughly 50–150 ms of active CPU (not measured). 100 VUs for 20 minutes is about 20,000 page views, roughly 0.3–0.8 h of CPU. That is 8–20% of the month's 4 h, before counting Production's own use.
  - 1,000 VUs for 30 minutes would very likely exceed the monthly allowance.
- **Run the CRM locally** (`npm run build && npm start`) against `midis-crm-test`, and point k6 at `localhost`. That uses no Vercel allowance, needs no protection bypass, and sends no email.
- **Neon Free is affordable for short tests.** A full staged run (25 → 100, about 40 minutes at up to 2 CU) uses roughly 1–2 CU-hours of the test project's 100. The test project's allowance is separate from Production's (separate Neon projects); confirm this in the Neon console.
- **The local computer becomes the limit.** One `next start` process is one Node.js thread. Estimated (not measured) at about 10–30 SSR pages per second. With 3–8 s think time, that is roughly 60–150 concurrent VUs before the laptop, not the CRM, is measured. k6 on the same machine competes for CPU.
- **Latency.** If `midis-crm-test` is in a US region and the laptop is in India, every query adds a long round trip, and pages run several queries in sequence. Absolute timings then overstate production latency. Compare stages against each other rather than reading absolute numbers.

## Recommended safe stages

| Stage | Where | VUs | Duration | Purpose | Status |
|---|---|---|---|---|---|
| 0. Smoke | Local | 1–5 | ~2 min | Scripts, sessions and pages work; warm the database | **Start here** |
| 0b. Permissions | Local | 1 | < 1 min | `auth.js`: access rules intact | Before every stage |
| 1 | Local | 25 | ~13 min | Baseline at 1,000 employees | Safe |
| 2 | Local | 100 | ~22 min | Main free-tier test; repeat with 5,000 employees | **Recommended maximum** on one computer |
| 3 | Local, k6 on a second computer | 250 | ~22 min | Only if stage 2 leaves CPU headroom (server under ~70% CPU). Raise `DATABASE_POOL_MAX` to 10, using the pooled URL | Conditional |
| 4–5 | — | 500 / 1,000 | — | **Not meaningful on ₹0 resources.** A single local Node process can't serve this, so the result measures the laptop. Hobby can't host it without risking Production. | Not recommended |
| Preview smoke (optional) | Vercel Preview | ≤ 5 | ~2 min | Confirms behaviour on real hosting. **Needs approval** for a protection bypass (a security setting) and a deployment without a Resend key. | Needs approval |

**Recommended maximum safe level at ₹0: 100 concurrent virtual users, against a local server.** A second computer for k6 could take this to 250. **A 1,000-user result can't be produced safely or meaningfully with free resources.** Stages 1–3 do show how response times and database load grow with users and data size (1k → 5k → 10k employees), which is the useful input for deciding on paid infrastructure later.

## Running it (after approval)

Install k6 from https://k6.io (open source). All commands are run from the repository root. Set secrets only in the shell; never in files inside the repository.

**1. Fingerprints.** Never connects.
```powershell
$env:LOADTEST_DATABASE_URL = "<midis-crm-test pooled connection string from the Neon console>"
npm run loadtest:fingerprint
npm run loadtest:fingerprint -- --host=<production host from the Neon console>
$env:LOADTEST_DB_HOST_SHA256 = "<test fingerprint>"
$env:LOADTEST_DENY_HOST_SHA256 = "<production fingerprint>"
```

**2. Generate data.** Dry run first; the `--execute` line writes to the test database and needs approval.
```powershell
npm run loadtest:generate -- --employees=1000 --attendance-days=22
npm run loadtest:generate -- --employees=1000 --attendance-days=22 --execute --confirm-db=<database name>
```

**3. Sessions.** The file goes outside the repository.
```powershell
npm run loadtest:sessions -- --out=C:\loadtest\sessions.json --execute --confirm-db=<database name>
```

**4. Start the CRM locally** against the test database. Use a second PowerShell window, and first set the three `LOADTEST_*` variables from step 1 there too.
```powershell
$env:DATABASE_URL = $env:LOADTEST_DATABASE_URL
Remove-Item Env:RESEND_API_KEY, Env:BLOB_READ_WRITE_TOKEN -ErrorAction SilentlyContinue
npm run loadtest:preflight   # must pass
npm run build; npm start     # http://localhost:3000
```

**5. k6, in order.** Read the results after each stage before going on.
```powershell
k6 run -e SESSIONS_FILE=C:\loadtest\sessions.json loadtest/k6/auth.js
k6 run -e SESSIONS_FILE=C:\loadtest\sessions.json loadtest/k6/crm.js                                  # smoke
k6 run -e SESSIONS_FILE=C:\loadtest\sessions.json -e STAGE=25 -e CONFIRM_STAGE=25 loadtest/k6/crm.js
k6 run -e SESSIONS_FILE=C:\loadtest\sessions.json -e STAGE=100 -e CONFIRM_STAGE=100 loadtest/k6/crm.js
```

**6. Clean up** (approval needed) and delete the sessions file:
```powershell
npm run loadtest:cleanup                                          # counts only
npm run loadtest:cleanup -- --execute --confirm-db=<database name>
Remove-Item C:\loadtest\sessions.json
```

**What to record per stage:**
- k6's p50, p95 and p99 per page (`crm_page_duration` by `name`), error rate and checks;
- the server machine's CPU and memory;
- Neon's CPU and connections, and its slowest queries (Monitoring tab).

### Limits of these scripts

- **Page loads and report reads only.** Check-in, applying for leave or WFH, approvals and task updates are Next.js Server Actions. They need build-specific action IDs or k6's browser module, so they're a later phase to plan and approve separately.
- **The app writes during browsing:** session "last seen" updates, in-app reminder notifications and similar. These writes go to the test database only, and cleanup removes them along with the synthetic accounts.
- **Password sign-in isn't load-tested.** Sessions are pre-created. Sign-in is deliberately slow (scrypt) and would need its own small, separate test.
