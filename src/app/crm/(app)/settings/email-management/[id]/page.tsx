import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EmailStatusBadge } from "@/components/crm/email-status";
import { Badge, Card, CardBody, CardHeader, DescriptionList, Notice, PageHeader } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import { ADMIN_EVENTS, EXTERNAL_SOURCE, RETIRED_EVENT_LABELS, WORKFLOW_EMAILS, categoryLabel } from "@/crm/lib/email-categories";
import { formatDateTime } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { EmailSchemaMissing } from "@/components/crm/EmailSchemaMissing";
import { getEmail, isEmailSchemaMissing, isSuperAdmin } from "@/crm/services/email-management";

export const metadata: Metadata = { title: "Email detail" };

const EVENT_LABEL: Record<string, string> = {
  "crm.queued": "Recorded by the CRM, about to be sent to Resend",
  "crm.accepted": "Accepted by Resend's API (not yet proof of delivery)",
  "crm.failed": "Send failed",
  "crm.suppressed": "Not sent: reserved or test address",
  "crm.retry": "The CRM tried again after an earlier failure",
  "crm.duplicate_suppressed": "Repeat of an already-accepted email was blocked (not sent again)",
  "email.sent": "Resend sent the message to the recipient's mail server",
  "email.scheduled": "Scheduled at Resend to be sent later",
  "resend.status": "Status read from Resend during synchronisation",
  "email.delivered": "Delivered to the recipient's mail server",
  "email.delivery_delayed": "Delivery delayed (Resend is still trying)",
  "email.bounced": "Bounced: the recipient's mail server rejected it",
  "email.complained": "The recipient marked it as spam",
  "email.failed": "Resend could not send the message",
  "email.suppressed": "Resend suppressed this address",
  "email.opened": "Opened",
  "email.clicked": "A link was clicked",
};

const actionLabel = (action: string) => (ADMIN_EVENTS as Record<string, { label: string }>)[action]?.label ?? WORKFLOW_EMAILS.find((w) => w.action === action)?.label ?? RETIRED_EVENT_LABELS[action] ?? (action === "email.test" ? "Test email" : action);

/** Super Admin only: one email's trigger, sending history and Resend response. Never the body, links or any secret. */
export default async function EmailDetailPage({ params }: PageProps<"/crm/settings/email-management/[id]">) {
  const viewer = await requireViewer();
  if (!isSuperAdmin(viewer)) notFound();
  const { id } = await params;
  const data = await Promise.all([getEmail(viewer, id), getCompany()]).catch((e: unknown) => {
    if (isEmailSchemaMissing(e)) return null;
    throw e;
  });
  if (!data) return <EmailSchemaMissing viewer={viewer} active="activity" />;
  const [email, company] = data;
  if (!email) notFound();
  const when = (d: Date | null) => (d ? formatDateTime(d, company.timezone) : "—");
  const hasWebhookEvents = email.events.some((e) => e.source === "resend_webhook");
  const external = email.audience === "external";
  const opened = !!email.firstOpenedAt || email.lastEvent === "opened" || email.lastEvent === "clicked";
  const clicked = !!email.firstClickedAt || email.lastEvent === "clicked";
  const SOURCE_BADGE: Record<string, string> = { crm: "CRM", resend_webhook: "Resend webhook", resend_api: "Resend sync" };

  return (
    <>
      <PageHeader
        title={email.subject}
        breadcrumb={[
          { label: "Settings", href: "/crm/settings" },
          { label: "Email management", href: "/crm/settings/email-management" },
        ]}
        actions={<EmailStatusBadge status={email.status} />}
      />
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title="Message" description="Metadata only. The CRM doesn't store email bodies, links or attachments." />
          <CardBody>
            <DescriptionList
              items={[
                { label: "Recipient", value: <span className="wrap-anywhere">{email.recipient}</span> },
                { label: "Sender", value: email.sender ? <span className="wrap-anywhere">{email.sender}</span> : "Not reported by Resend yet" },
                ...(email.intendedRecipient ? [{ label: "Intended for (redirected outside production)", value: <span className="wrap-anywhere">{email.intendedRecipient}</span> }] : []),
                { label: "Category", value: categoryLabel(email.category) },
                { label: "Type", value: external ? "Found in the Resend account; not sent by a CRM event in this log" : email.audience === "admin" ? "Admin notification" : email.audience === "test" ? "Test email" : "Employee / approver email" },
                { label: "Environment", value: email.environment },
                { label: "Sent", value: when(email.createdAt) },
                ...(email.scheduledAt ? [{ label: "Scheduled for", value: when(email.scheduledAt) }] : []),
                { label: "Last updated", value: when(email.updatedAt) },
                { label: "CRM email ID", value: <span className="font-mono text-xs wrap-anywhere">{email.id}</span> },
              ]}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Triggered by" description={external ? "No CRM event is recorded for this email." : "The CRM action that caused this email."} />
          <CardBody>
            <DescriptionList
              items={[
                { label: "Module", value: external ? EXTERNAL_SOURCE : email.module },
                { label: "Action", value: external ? "—" : actionLabel(email.action) },
                { label: "Action key", value: <span className="font-mono text-xs">{email.action}</span> },
                { label: "CRM record", value: email.entityType ? <span className="font-mono text-xs wrap-anywhere">{`${email.entityType}${email.entityId ? ` · ${email.entityId}` : ""}`}</span> : "—" },
                { label: "Performed by", value: email.actorEmail ?? "System / not signed in" },
                { label: "Send attempts", value: String(email.attempts) },
              ]}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Resend response" description="What Resend's API answered when the CRM submitted the message." />
          <CardBody>
            <DescriptionList
              items={[
                { label: "Resend email ID", value: email.providerMessageId ? <span className="font-mono text-xs wrap-anywhere">{email.providerMessageId}</span> : "None (not accepted)" },
                { label: "Resend's latest event", value: email.lastEvent ? <span className="font-mono text-xs">{email.lastEvent}</span> : "Not tracked" },
                { label: "Last synchronised", value: email.syncedAt ? when(email.syncedAt) : "Never" },
                { label: "HTTP status", value: email.httpStatus ? String(email.httpStatus) : "—" },
                { label: "Accepted at", value: when(email.acceptedAt) },
                { label: "Error", value: email.errorMessage ? <span className="text-c-danger">{`${email.errorMessage}${email.errorReason ? ` (${email.errorReason})` : ""}`}</span> : "None" },
              ]}
            />
          </CardBody>
        </Card>
        <Card>
          <CardHeader title="Delivery" description="Times come from verified webhook events. A synchronisation tells the CRM the latest status, not when it happened." />
          <CardBody>
            {hasWebhookEvents || email.lastEvent ? (
              <DescriptionList
                items={[
                  { label: "Delivered", value: email.deliveredAt ? when(email.deliveredAt) : email.status === "delivered" ? "Yes (time not tracked)" : "—" },
                  { label: "Bounced", value: email.bouncedAt ? when(email.bouncedAt) : email.status === "bounced" ? "Yes (time not tracked)" : "—" },
                  { label: "Marked as spam", value: email.complainedAt ? when(email.complainedAt) : email.status === "complained" ? "Yes (time not tracked)" : "—" },
                  { label: "Opened", value: email.firstOpenedAt ? `First at ${when(email.firstOpenedAt)} (${email.openCount} open${email.openCount === 1 ? "" : "s"})` : opened ? "Yes (time not tracked)" : "Not tracked" },
                  { label: "Clicked", value: email.firstClickedAt ? `First at ${when(email.firstClickedAt)} (${email.clickCount} click${email.clickCount === 1 ? "" : "s"})` : clicked ? "Yes (time not tracked)" : "Not tracked" },
                ]}
              />
            ) : (
              <Notice tone="info">Resend hasn&rsquo;t reported anything about this email&rsquo;s delivery yet. Until a webhook event or a synchronisation does, the CRM only knows whether Resend accepted the message.</Notice>
            )}
          </CardBody>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader title="History" description="Every step recorded for this email, oldest first." />
          <CardBody>
            <ol className="space-y-3">
              {email.events.map((e) => (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-c-divider pb-3 last:border-0 last:pb-0">
                  <span className="tabular w-44 shrink-0 text-xs text-c-muted">{formatDateTime(e.occurredAt, company.timezone)}</span>
                  <span className="min-w-0 flex-1 text-sm">
                    {EVENT_LABEL[e.type] ?? e.type}
                    {e.detail && Object.keys(e.detail).length > 0 && (
                      <span className="block font-mono text-xs text-c-subtle wrap-anywhere">
                        {Object.entries(e.detail)
                          .map(([k, v]) => `${k}: ${String(v)}`)
                          .join(" · ")}
                      </span>
                    )}
                  </span>
                  <Badge tone={e.source === "crm" ? "neutral" : "accent"}>{SOURCE_BADGE[e.source] ?? e.source}</Badge>
                </li>
              ))}
              {email.events.length === 0 && <li className="text-ui text-c-muted">No history recorded.</li>}
            </ol>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
