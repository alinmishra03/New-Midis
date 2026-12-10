import { EmailManagementNav } from "@/components/crm/EmailManagementNav";
import { SettingsNav } from "@/components/crm/SettingsNav";
import { Notice, PageHeader } from "@/components/crm/ui";
import { can, type Viewer } from "@/crm/auth/dal";

/**
 * Shown instead of an Email Management page when this database doesn't have
 * the email tables or columns yet (migrations 0005/0006 not applied). The rest
 * of Settings stays reachable, and the fix is stated instead of a crash.
 */
export function EmailSchemaMissing({ viewer, active }: { viewer: Viewer; active: "activity" | "notifications" }) {
  return (
    <>
      <PageHeader title="Settings" description="Company-wide configuration. Every change is recorded in the audit log." />
      <SettingsNav active="email-management" perms={{ settings: can(viewer, "settings.manage"), users: can(viewer, "users.invite"), roles: can(viewer, "roles.manage"), audit: can(viewer, "audit.view"), email: true }} />
      <EmailManagementNav active={active} />
      <Notice tone="warning">
        <strong className="font-medium">Email Management isn&rsquo;t set up in this database yet.</strong> Its tables or columns are missing because the database migrations haven&rsquo;t been applied. Stop the server, run <code className="font-mono text-xs">npm run db:migrate</code>, then start it again. No email data is shown until then; sending email is not affected.
      </Notice>
    </>
  );
}
