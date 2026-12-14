import Link from "next/link";
import { buttonClass } from "./ui";

/** The sections of Settings → Email management (Super Admin only). */
export function EmailManagementNav({ active }: { active: "activity" | "notifications" }) {
  const items = [
    { key: "activity", label: "Resend Activity", href: "/crm/settings/email-management" },
    { key: "notifications", label: "Admin Notification Settings", href: "/crm/settings/email-management/notifications" },
    { key: "sender", label: "Sender & test email", href: "/crm/settings/email" },
  ];
  return (
    <nav aria-label="Email management" className="mb-5 flex flex-wrap gap-2">
      {items.map((i) => (
        <Link key={i.key} href={i.href} aria-current={i.key === active ? "page" : undefined} className={buttonClass(i.key === active ? "subtle" : "ghost", "sm")}>
          {i.label}
        </Link>
      ))}
    </nav>
  );
}
