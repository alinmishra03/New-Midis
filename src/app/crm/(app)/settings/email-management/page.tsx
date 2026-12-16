import { CircleAlert, Clock, Filter, Hourglass, Inbox, Mail, MailCheck, MailOpen, MailX, MousePointerClick, Percent, Send, ShieldAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, unstable_rethrow } from "next/navigation";
import { SyncResendButton } from "@/components/crm/email-management-forms";
import { EmailManagementNav } from "@/components/crm/EmailManagementNav";
import { EmailStatusBadge } from "@/components/crm/email-status";
import { SearchInput } from "@/components/crm/forms";
// From ui.tsx, not forms.tsx: forms.tsx is a client module, so a server page importing a value from it gets a stub, not the class string.
import { inputClass } from "@/components/crm/ui";
import { SettingsNav } from "@/components/crm/SettingsNav";
import { Badge, Card, EmptyState, FilterBar, Notice, PageHeader, Pagination, ResultCount, StatCard, Table, TBody, THead, buttonClass, withParams } from "@/components/crm/ui";
import { can, requireViewer } from "@/crm/auth/dal";
import { EMAIL_CATEGORIES, EMAIL_STATUSES, EMAIL_STATUS_LABEL, EXTERNAL_SOURCE, categoryLabel, isEmailCategory, isEmailStatus } from "@/crm/lib/email-categories";
import { isIsoDate } from "@/crm/lib/params";
import { webhookConfigured } from "@/crm/lib/resend-webhook";
import { formatDateTime } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { EmailSchemaMissing } from "@/components/crm/EmailSchemaMissing";
import { emailStats, isEmailSchemaMissing, isSuperAdmin, listEmails } from "@/crm/services/email-management";
import { getSyncState } from "@/crm/services/email-sync";

export const metadata: Metadata = { title: "Email management" };
// "Refresh from Resend" reads the account's emails page by page; give it room.
export const maxDuration = 60;

const BASE = "/crm/settings/email-management";
const s = (v: string | string[] | undefined) => (typeof v === "string" && v ? v.slice(0, 100) : undefined);
const NOT_TRACKED = "Not tracked";

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
/**
 * Loads one section of the page on its own, so a failure in one (say, the
 * statistics query) leaves the others on screen. Next.js's own control-flow
 * errors (redirect, notFound, dynamic rendering) are passed on untouched.
 */
const settle = <T,>(p: Promise<T>): Promise<Settled<T>> =>
  p.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => {
      unstable_rethrow(error);
      return { ok: false, error };
    },
  );

type Filters = { q?: string; category?: string; status?: string; from?: string; to?: string };

function EmailStats({ stats, filters, ranged }: { stats: Awaited<ReturnType<typeof emailStats>>; filters: Filters; ranged: boolean }) {
  // Delivery figures exist only once Resend has reported them (a verified webhook event or a synchronisation).
  const tracked = (n: number) => (stats.tracking ? n : NOT_TRACKED);
  const untracked = stats.tracking ? undefined : "Resend hasn't reported delivery yet";
  return (
    <>
      {!stats.tracking && (
        <Notice tone="info" className="mb-5">
          <strong className="font-medium">Accepted is not delivered.</strong> &ldquo;Accepted by Resend&rdquo; means Resend&rsquo;s API took the message. Delivery, delays, bounces, complaints, opens and clicks are shown as &ldquo;{NOT_TRACKED}&rdquo;, not zero, until Resend has reported them: press Refresh from Resend, or wait for the first verified webhook event.
        </Notice>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
        <StatCard label={ranged ? "Total emails in range" : "Total emails"} value={stats.total} hint={stats.external ? `${stats.external} found in Resend, not sent by a CRM event` : "Every email recorded for the account"} icon={<Mail />} />
        <StatCard label="Accepted by Resend" value={stats.accepted} hint="API acceptance only, not delivery" icon={<Send />} tone="info" />
        <StatCard label="Delivered" value={tracked(stats.delivered)} hint={untracked ?? "Currently delivered (not bounced or reported)"} icon={<MailCheck />} tone="success" href={stats.tracking ? withParams(BASE, filters, { status: "delivered", page: undefined }) : undefined} />
        <StatCard label="Pending delivery" value={stats.pending} hint="Queued, scheduled or accepted; no delivery report yet" icon={<Clock />} tone="warning" href={withParams(BASE, filters, { status: "accepted", page: undefined })} />
        <StatCard label="Delayed" value={tracked(stats.delayed)} hint={untracked ?? "Resend is still trying; not delivered"} icon={<Hourglass />} tone="warning" href={stats.tracking ? withParams(BASE, filters, { status: "delivery_delayed", page: undefined }) : undefined} />
        <StatCard label="Failed" value={stats.failed} hint="Rejected, suppressed, canceled or not sent" icon={<CircleAlert />} tone="danger" href={withParams(BASE, filters, { status: "failed", page: undefined })} />
        <StatCard label="Bounced" value={tracked(stats.bounced)} hint={untracked ?? "Rejected by the recipient's server"} icon={<MailX />} tone="danger" href={stats.tracking ? withParams(BASE, filters, { status: "bounced", page: undefined }) : undefined} />
        <StatCard label="Complaints" value={tracked(stats.complained)} hint={untracked ?? "Marked as spam by the recipient"} icon={<ShieldAlert />} tone="danger" />
        <StatCard label="Opens" value={stats.opensTracked ? stats.opened : NOT_TRACKED} hint={stats.opensTracked ? "Emails opened at least once" : "No open reported (needs open tracking in Resend)"} icon={<MailOpen />} />
        <StatCard label="Clicks" value={stats.clicksTracked ? stats.clicked : NOT_TRACKED} hint={stats.clicksTracked ? "Emails with a link clicked" : "No click reported (needs click tracking in Resend)"} icon={<MousePointerClick />} />
        <StatCard label="Delivery rate" value={stats.deliveryRate === null ? NOT_TRACKED : `${stats.deliveryRate}%`} hint={untracked ?? "Delivered ÷ accepted by Resend"} icon={<Percent />} tone="success" />
        <StatCard label="Failure rate" value={stats.failureRate === null ? NOT_TRACKED : `${stats.failureRate}%`} hint={stats.tracking ? "(Failed + suppressed + bounced) ÷ all emails" : "Failed sends only; bounces not reported yet"} icon={<Percent />} tone="danger" />
      </div>
    </>
  );
}

/**
 * Super Admin only: every email in the Resend account that the CRM knows of —
 * its own, with what triggered them, and those found by synchronising with
 * Resend — and how each ended. Other roles get the CRM's 404, and the data
 * functions refuse them independently.
 */
export default async function EmailManagementPage({ searchParams }: PageProps<"/crm/settings/email-management">) {
  const viewer = await requireViewer();
  if (!isSuperAdmin(viewer)) notFound();
  const sp = await searchParams;
  const category = s(sp.category);
  const status = s(sp.status);
  const from = s(sp.from);
  const to = s(sp.to);
  const filters = { q: s(sp.q), category: isEmailCategory(category) ? category : undefined, status: isEmailStatus(status) ? status : undefined, from: isIsoDate(from) ? from : undefined, to: isIsoDate(to) ? to : undefined };
  const [listR, statsR, syncR, company] = await Promise.all([settle(listEmails(viewer, { ...filters, page: Number(sp.page) || 1 })), settle(emailStats(viewer, filters)), settle(getSyncState(viewer)), getCompany()]);
  const failed = [
    ["email list", listR],
    ["statistics", statsR],
    ["sync state", syncR],
  ] as const;
  // A database without the email migrations has its own explanation; anything else is reported per section.
  if (failed.some(([, r]) => !r.ok && isEmailSchemaMissing(r.error))) return <EmailSchemaMissing viewer={viewer} active="activity" />;
  // Error type only: a database error's message can carry addresses and subjects.
  for (const [section, r] of failed) if (!r.ok) console.error(`[crm email management] ${section} failed to load: ${r.error instanceof Error ? r.error.name : "error"}`);
  const list = listR.ok ? listR.value : null;
  const stats = statsR.ok ? statsR.value : null;
  const sync = syncR.ok ? syncR.value : null;
  const ranged = !!(filters.from || filters.to);
  const secretSet = webhookConfigured();
  const when = (d: Date) => formatDateTime(d, company.timezone);

  return (
    <>
      <PageHeader title="Settings" description="Company-wide configuration. Every change is recorded in the audit log." />
      <SettingsNav active="email-management" perms={{ settings: can(viewer, "settings.manage"), users: can(viewer, "users.invite"), roles: can(viewer, "roles.manage"), audit: can(viewer, "audit.view"), email: true }} />
      <EmailManagementNav active="activity" />

      <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-c-divider px-4 py-3">
        <div className="min-w-0 text-ui">
          <p className="font-medium text-c-fg">
            Last synchronised with Resend: <span className="tabular">{sync ? (sync.lastSuccessAt ? when(sync.lastSuccessAt) : "never") : "unavailable"}</span>
          </p>
          <p className="text-xs text-c-muted">
            {!sync
              ? "The synchronisation status couldn't be loaded. You can still press Refresh."
              : sync.lastSuccessAt
                ? sync.historyComplete
                  ? "The whole account history has been read. Refresh picks up new emails and status changes."
                  : "Older emails are still to be read; press Refresh again to continue."
                : "Refresh reads the emails already sent from the connected Resend account, newest first. It never sends anything."}
            {" "}
            {secretSet ? "Webhook signing secret: set." : "Webhook signing secret (RESEND_WEBHOOK_SECRET): not set, so live events are refused."}
          </p>
          {sync?.lastError && sync.lastAttemptAt && (
            <p role="alert" className="mt-1 text-xs text-c-danger">
              Resend couldn&rsquo;t be read on the last attempt ({when(sync.lastAttemptAt)}): {sync.lastError} The emails already recorded are shown below.
            </p>
          )}
        </div>
        <SyncResendButton />
      </div>

      {stats ? (
        <EmailStats stats={stats} filters={filters} ranged={ranged} />
      ) : (
        <Notice tone="danger" className="mb-6">
          <strong className="font-medium">The email statistics couldn&rsquo;t be loaded.</strong> The rest of this page is unaffected. Reload to try again.
        </Notice>
      )}

      <Card>
        <FilterBar role="search">
          <SearchInput name="q" defaultValue={filters.q} placeholder="Search recipient, sender or subject" aria-label="Search recipient, sender or subject" />
          <select name="category" defaultValue={filters.category ?? ""} aria-label="Category" className={`${inputClass} sm:w-52`}>
            <option value="">All categories</option>
            {EMAIL_CATEGORIES.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <select name="status" defaultValue={filters.status ?? ""} aria-label="Status" className={`${inputClass} sm:w-44`}>
            <option value="">All statuses</option>
            {EMAIL_STATUSES.map((st) => (
              <option key={st} value={st}>
                {EMAIL_STATUS_LABEL[st]}
              </option>
            ))}
          </select>
          <input type="date" name="from" defaultValue={filters.from} aria-label="From date" className={`${inputClass} sm:w-40`} />
          <input type="date" name="to" defaultValue={filters.to} aria-label="To date" className={`${inputClass} sm:w-40`} />
          <button type="submit" className={buttonClass("secondary")}>
            <Filter /> Filter
          </button>
          {list && (
            <ResultCount>
              {list.total} email{list.total === 1 ? "" : "s"}
            </ResultCount>
          )}
        </FilterBar>
        {!list ? (
          <Notice tone="danger" className="m-4">
            <strong className="font-medium">The email list couldn&rsquo;t be loaded.</strong> The rest of this page is unaffected. Reload to try again, or clear the filters.
          </Notice>
        ) : list.rows.length ? (
          <>
            <Table>
              <THead>
                <tr>
                  <th>Sent</th>
                  <th>Category</th>
                  <th className="hidden lg:table-cell">Source</th>
                  <th>Recipient</th>
                  <th className="hidden xl:table-cell">Sender</th>
                  <th>Subject</th>
                  <th>Status</th>
                  <th className="hidden xl:table-cell">Last event</th>
                  <th className="hidden xl:table-cell">Resend ID</th>
                </tr>
              </THead>
              <TBody>
                {list.rows.map((r) => {
                  const external = r.audience === "external";
                  return (
                    <tr key={r.id}>
                      <td className="tabular text-xs whitespace-nowrap text-c-muted">{when(r.createdAt)}</td>
                      <td className="text-ui">
                        {categoryLabel(r.category)}
                        {(r.audience === "admin" || r.audience === "test") && (
                          <Badge tone={r.audience === "admin" ? "accent" : "neutral"} className="ml-1.5">
                            {r.audience === "admin" ? "Admin" : "Test"}
                          </Badge>
                        )}
                      </td>
                      <td className="hidden text-ui lg:table-cell">
                        {external ? EXTERNAL_SOURCE : r.module}
                        {!external && <span className="block font-mono text-xs text-c-subtle">{r.action}</span>}
                      </td>
                      <td className="max-w-56 text-ui wrap-anywhere">
                        {r.recipient}
                        {r.intendedRecipient && <span className="block text-xs text-c-subtle">redirected from {r.intendedRecipient}</span>}
                      </td>
                      <td className="hidden max-w-48 text-xs wrap-anywhere text-c-muted xl:table-cell">{r.sender ?? "—"}</td>
                      <td className="max-w-72 text-ui">
                        <Link href={`${BASE}/${r.id}`} className="font-medium text-c-fg underline-offset-2 hover:underline">
                          {r.subject}
                        </Link>
                      </td>
                      <td>
                        <EmailStatusBadge status={r.status} />
                        {(r.opened || r.clicked) && (
                          <span className="mt-1 flex flex-wrap gap-1">
                            {r.opened && <Badge tone="neutral">Opened{r.openCount > 1 ? ` ×${r.openCount}` : ""}</Badge>}
                            {r.clicked && <Badge tone="neutral">Clicked{r.clickCount > 1 ? ` ×${r.clickCount}` : ""}</Badge>}
                          </span>
                        )}
                        {r.errorMessage && <span className="mt-1 block max-w-56 text-xs text-c-danger">{r.errorMessage}</span>}
                      </td>
                      <td className="hidden text-xs text-c-muted xl:table-cell">
                        {r.lastEvent ? <span className="font-mono">{r.lastEvent}</span> : NOT_TRACKED}
                        {r.lastEventAt && <span className="tabular block whitespace-nowrap text-c-subtle">{when(r.lastEventAt)}</span>}
                      </td>
                      <td className="hidden font-mono text-xs text-c-subtle xl:table-cell">
                        <span title={r.providerMessageId ? `Resend email ID ${r.providerMessageId}` : undefined}>{r.providerMessageId ? `${r.providerMessageId.slice(0, 8)}…` : "none (not accepted)"}</span>
                      </td>
                    </tr>
                  );
                })}
              </TBody>
            </Table>
            <Pagination page={list.page} pageSize={list.pageSize} total={list.total} hrefFor={(p) => withParams(BASE, filters, { page: String(p) })} />
          </>
        ) : (
          <EmptyState
            icon={<Inbox />}
            title={list.total === 0 && !Object.values(filters).some(Boolean) ? "No emails recorded yet" : "No matching emails"}
            description={sync?.lastSuccessAt ? "Nothing matches. Clear the filters, or press Refresh from Resend to read the latest emails." : "Press Refresh from Resend to read the emails already sent from the connected account. New CRM emails appear here as they are sent."}
          />
        )}
      </Card>
    </>
  );
}
