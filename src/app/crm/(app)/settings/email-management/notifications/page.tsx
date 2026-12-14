import { BellOff } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { EmailManagementNav } from "@/components/crm/EmailManagementNav";
import { CategoryToggle, RecipientDialog, RemoveRecipientButton } from "@/components/crm/email-management-forms";
import { SettingsNav } from "@/components/crm/SettingsNav";
import { Badge, Card, CardBody, CardHeader, EmptyState, Notice, PageHeader, Table, TBody, THead } from "@/components/crm/ui";
import { can, requireViewer } from "@/crm/auth/dal";
import { emailStatus } from "@/crm/lib/email";
import { ADMIN_CATEGORIES, WORKFLOW_EMAILS, categoryLabel, eventsForCategory } from "@/crm/lib/email-categories";
import { EmailSchemaMissing } from "@/components/crm/EmailSchemaMissing";
import { getNotificationSettings, isEmailSchemaMissing, isSuperAdmin } from "@/crm/services/email-management";

export const metadata: Metadata = { title: "Admin notifications" };

/**
 * Super Admin only: which addresses receive administrative notifications, per
 * category. Stored in the database; nothing here needs a code change or a deploy.
 */
export default async function AdminNotificationsPage() {
  const viewer = await requireViewer();
  if (!isSuperAdmin(viewer)) notFound();
  const settings = await getNotificationSettings(viewer).catch((e: unknown) => {
    if (isEmailSchemaMissing(e)) return null;
    throw e;
  });
  if (!settings) return <EmailSchemaMissing viewer={viewer} active="notifications" />;
  const { categories, recipients } = settings;
  const options = ADMIN_CATEGORIES.map(({ key, label }) => ({ key, label }));
  const status = emailStatus();

  return (
    <>
      <PageHeader title="Settings" description="Company-wide configuration. Every change is recorded in the audit log." />
      <SettingsNav active="email-management" perms={{ settings: can(viewer, "settings.manage"), users: can(viewer, "users.invite"), roles: can(viewer, "roles.manage"), audit: can(viewer, "audit.view"), email: true }} />
      <EmailManagementNav active="notifications" />

      <Notice tone="info" className="mb-5">
        Admin notifications are <strong className="font-medium">extra</strong> emails to the addresses below. They don&rsquo;t replace or change the emails employees and approvers already receive, and a category sends nothing until it is enabled and has at least one active address.
        {status.environment !== "production" && <> This is not production: every email, including these, is redirected to the test mailbox.</>}
      </Notice>

      <div className="space-y-5">
        <Card>
          <CardHeader title="Notification addresses" description="Add as many as you need and choose the categories each one receives." action={<RecipientDialog categories={options} />} />
          {recipients.length ? (
            <Table>
              <THead>
                <tr>
                  <th>Address</th>
                  <th>Status</th>
                  <th>Categories</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </THead>
              <TBody>
                {recipients.map((r) => (
                  <tr key={r.id}>
                    <td className="text-ui wrap-anywhere">
                      <span className="font-medium text-c-fg">{r.email}</span>
                      {r.name && <span className="block text-xs text-c-subtle">{r.name}</span>}
                    </td>
                    <td>{r.isActive ? <Badge tone="success" dot>Active</Badge> : <Badge tone="neutral" dot>Paused</Badge>}</td>
                    <td className="text-ui">
                      {r.categories.length ? (
                        <span className="flex flex-wrap gap-1.5">
                          {r.categories.map((c) => (
                            <Badge key={c} className="whitespace-normal">
                              {categoryLabel(c)}
                            </Badge>
                          ))}
                        </span>
                      ) : (
                        <span className="text-c-subtle">No categories: receives nothing</span>
                      )}
                    </td>
                    <td>
                      <span className="flex justify-end gap-1">
                        <RecipientDialog categories={options} values={r} />
                        <RemoveRecipientButton id={r.id} email={r.email} />
                      </span>
                    </td>
                  </tr>
                ))}
              </TBody>
            </Table>
          ) : (
            <EmptyState icon={<BellOff />} title="No notification addresses yet" description="Until you add one, the CRM sends no admin notifications. Employee and approver emails are unaffected." />
          )}
        </Card>

        <Card>
          <CardHeader title="Categories" description="Each category lists the CRM actions that raise a notification. Disable a category to stop its notifications without removing anyone." />
          <Table>
            <THead>
              <tr>
                <th>Category</th>
                <th>Status</th>
                <th>Recipients</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </THead>
            <TBody>
              {categories.map((c) => (
                <tr key={c.key}>
                  <td className="max-w-md text-ui">
                    <span className="font-medium text-c-fg">{c.label}</span>
                    <span className="block text-xs text-c-muted">{c.description}</span>
                    <span className="mt-1 block text-xs text-c-subtle">
                      Sent for:{" "}
                      {eventsForCategory(c.key)
                        .map((e) => e.label)
                        .join(" · ")}
                    </span>
                  </td>
                  <td>
                    {!c.enabled ? (
                      <Badge tone="neutral" dot>Disabled</Badge>
                    ) : c.sending ? (
                      <Badge tone="success" dot>Active</Badge>
                    ) : (
                      <Badge tone="warning" dot>No active address</Badge>
                    )}
                  </td>
                  <td className="text-ui">
                    {c.recipients.length ? (
                      <span className="flex flex-col gap-0.5">
                        {c.recipients.map((r) => (
                          <span key={r.id} className={r.isActive ? "wrap-anywhere" : "text-c-subtle wrap-anywhere"}>
                            {r.email}
                            {!r.isActive && " (paused)"}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="text-c-subtle">None</span>
                    )}
                  </td>
                  <td>
                    <span className="flex justify-end">
                      <CategoryToggle categoryKey={c.key} label={c.label} enabled={c.enabled} />
                    </span>
                  </td>
                </tr>
              ))}
            </TBody>
          </Table>
        </Card>

        <Card>
          <CardHeader title="Employee and approver emails" description="Sent to the person concerned, as before. They aren't configured here and aren't affected by the settings above." />
          <CardBody>
            <ul className="grid grid-cols-1 gap-x-6 gap-y-2 text-ui sm:grid-cols-2">
              {WORKFLOW_EMAILS.map((w) => (
                <li key={w.action}>
                  <span className="font-medium text-c-fg">{w.label}</span>
                  <span className="block text-xs text-c-muted">To: {w.to}</span>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      </div>
    </>
  );
}
