import { cookies } from "next/headers";
import { after } from "next/server";
import { AppShell } from "@/components/crm/AppShell";
import { BirthdayPopup } from "@/components/crm/BirthdayPopup";
import { DirectUploadProvider } from "@/components/crm/direct-upload";
import { requireViewer } from "@/crm/auth/dal";
import { blobEnabled } from "@/crm/lib/storage";
import { visibleNav } from "@/crm/nav";
import { getBirthdayGreeting } from "@/crm/services/birthdays";
import { hasMyWork } from "@/crm/services/my-work";
import { unreadCount } from "@/crm/services/notifications";
import { runReminders } from "@/crm/services/reminders";

/**
 * The signed-in portal frame. Note that layouts do not re-run on client
 * navigation, so this is not where access is enforced — every page and
 * action calls the Data Access Layer itself.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const viewer = await requireViewer();
  // The viewer's own birthday greeting, if today is their birthday and they haven't dismissed it.
  // Never fails the page: on any error there is simply no greeting.
  const [unread, birthday, myWork] = await Promise.all([
    unreadCount(viewer.userId),
    getBirthdayGreeting(viewer).catch((e) => {
      console.error("[birthday popup]", e instanceof Error ? e.name : "error");
      return null;
    }),
    hasMyWork(viewer),
  ]);
  // Display preference only (desktop sidebar collapsed or not); has no effect on access.
  const sidebarCollapsed = (await cookies()).get("crm_sidebar")?.value === "collapsed";
  // Meeting / due-task / birthday reminders, generated after the response is sent.
  after(() => runReminders(viewer).catch((e) => console.error("[crm reminders]", e)));

  return (
    // Uploads go browser → private Blob when Blob is configured (production), so files up to
    // 10 MB aren't cut off by the ~4.5 MB Vercel Function request-body limit.
    <DirectUploadProvider enabled={blobEnabled()} userId={viewer.userId}>
      <AppShell
        nav={visibleNav(viewer.permissions, viewer.role.key, myWork)}
        unread={unread}
        sidebarCollapsed={sidebarCollapsed}
        user={{
          name: viewer.employee?.fullName ?? viewer.email,
          email: viewer.email,
          roleName: viewer.role.name,
          photoFileId: viewer.employee?.photoFileId ?? null,
          theme: viewer.theme,
        }}
      >
        {children}
      </AppShell>
      <BirthdayPopup greeting={birthday} userId={viewer.userId} />
    </DirectUploadProvider>
  );
}
