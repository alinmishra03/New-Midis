"use client";

import {
  Bell,
  Check,
  ClipboardList,
  Briefcase,
  Cake,
  Calendar,
  PartyPopper,
  CalendarOff,
  ChartColumn,
  ChevronDown,
  CircleCheck,
  Clock,
  FileText,
  House,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Megaphone,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Sun,
  TrendingUp,
  UserCog,
  Users,
  Wallet,
  X,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { logout } from "@/app/crm/(auth)/actions";
import { loadNotifications, markNotificationsRead, setTheme } from "@/app/crm/(app)/shell-actions";
import type { NavKey } from "@/crm/nav";
import { formatRelative } from "@/crm/lib/time";
import { cn } from "@/lib/utils";
import { Brand } from "./Brand";
import { Avatar, Skeleton } from "./ui";

const ICONS: Record<NavKey, typeof Users> = {
  dashboard: LayoutDashboard,
  employees: Users,
  birthdays: Cake,
  attendance: Clock,
  leave: CalendarOff,
  wfh: House,
  "my-work": ClipboardList,
  tasks: ListChecks,
  payroll: Wallet,
  performance: TrendingUp,
  recruitment: Briefcase,
  documents: FileText,
  calendar: Calendar,
  holidays: PartyPopper,
  announcements: Megaphone,
  reports: ChartColumn,
  settings: Settings,
};

export type ShellUser = {
  name: string;
  email: string;
  roleName: string;
  photoFileId: string | null;
  theme: "light" | "dark" | "system";
};

function isActive(pathname: string, href: string) {
  return href === "/crm" ? pathname === "/crm" : pathname === href || pathname.startsWith(`${href}/`);
}

/*
 * Visual sections for the sidebar. They only add headings: the items keep
 * exactly the order, labels and links of NAV (crm/nav.ts), and only the
 * items the server already allowed for this user are passed in, so a
 * section with nothing visible is simply not shown. Any module not listed
 * here still appears, in a final section.
 */
const SECTIONS: { label: string | null; keys: NavKey[] }[] = [
  { label: null, keys: ["dashboard"] },
  { label: "People", keys: ["employees", "birthdays", "attendance", "leave", "wfh"] },
  { label: "Work", keys: ["my-work", "tasks"] },
  { label: "HR & Finance", keys: ["payroll", "performance", "recruitment"] },
  { label: "Company", keys: ["documents", "calendar", "holidays", "announcements"] },
  { label: "Insights & Admin", keys: ["reports", "settings"] },
];

type NavItem = { key: NavKey; label: string; href: string };

function groupNav(items: NavItem[]) {
  const listed = new Set(SECTIONS.flatMap((s) => s.keys));
  const groups = SECTIONS.map((s) => ({ label: s.label, items: items.filter((i) => s.keys.includes(i.key)) }));
  const rest = items.filter((i) => !listed.has(i.key));
  if (rest.length) groups.push({ label: "More", items: rest });
  return groups.filter((g) => g.items.length);
}

function NavList({ items, onNavigate, collapsed = false }: { items: NavItem[]; onNavigate?: () => void; collapsed?: boolean }) {
  const pathname = usePathname();
  return (
    <div className="space-y-5">
      {groupNav(items).map((group, gi) => (
        <div key={group.label ?? gi}>
          {group.label &&
            (collapsed ? (
              <div aria-hidden className="mx-auto mb-2 h-px w-6 bg-c-border" />
            ) : (
              <p className="mb-1.5 px-3 text-2xs font-semibold tracking-[0.08em] text-c-subtle uppercase">{group.label}</p>
            ))}
          <ul className="space-y-1">
            {group.items.map((item) => {
              const Icon = ICONS[item.key] ?? LayoutDashboard;
              const active = isActive(pathname, item.href);
              return (
                <li key={item.key}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    title={collapsed ? item.label : undefined}
                    className={cn(
                      "group relative flex items-center gap-3 rounded-xl py-1.5 text-sm font-medium transition-[background-color,color,box-shadow] duration-150",
                      collapsed ? "justify-center px-0" : "px-2",
                      active ? "c-nav-active bg-c-accent-soft font-semibold text-c-fg" : "text-c-muted hover:bg-c-hover hover:text-c-fg",
                    )}
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors duration-150",
                        active ? "c-grad c-on-grad shadow-[var(--c-glow)]" : "text-c-subtle group-hover:bg-c-surface group-hover:text-c-accent-text",
                      )}
                    >
                      <Icon className="size-4" />
                    </span>
                    <span className={cn("min-w-0 truncate", collapsed && "sr-only")}>{item.label}</span>
                    {active && <span aria-hidden className={cn("c-grad absolute top-2 bottom-2 w-[3px] rounded-r-full", collapsed ? "-left-2" : "-left-3")} />}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

const SIDEBAR_COOKIE = "crm_sidebar";

/* ------------------------------------------------------------- dropdowns */

function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

const panel = "c-glass-dialog crm-enter absolute right-0 top-full z-50 mt-2 rounded-xl border border-c-border bg-c-surface shadow-c-md";

/** Header icon button; `open` keeps it highlighted while its menu is showing. */
const iconButton = (open: boolean) =>
  cn("c-icon-btn relative flex size-10 items-center justify-center rounded-full text-c-muted transition-[background-color,border-color,color] duration-150 hover:bg-c-hover hover:text-c-fg", open && "border-c-accent/40 bg-c-accent-soft text-c-accent-text");

type Notice = Awaited<ReturnType<typeof loadNotifications>>["items"][number];

function NotificationBell({ initialUnread }: { initialUnread: number }) {
  const [open, setOpen] = useState(false);
  const [unread, setUnread] = useState(initialUnread);
  const [items, setItems] = useState<Notice[] | null>(null);
  const [, start] = useTransition();
  const router = useRouter();
  const ref = useDismiss(open, () => setOpen(false));

  // Follow the server's count when the layout re-renders (e.g. after router.refresh()).
  const [seenInitial, setSeenInitial] = useState(initialUnread);
  if (seenInitial !== initialUnread) {
    setSeenInitial(initialUnread);
    setUnread(initialUnread);
  }

  const refresh = () =>
    start(async () => {
      const res = await loadNotifications();
      setItems(res.items);
      setUnread(res.unread);
    });

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((o) => !o);
          if (!open) refresh();
        }}
        className={iconButton(open)}
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-expanded={open}
      >
        <Bell className="size-[1.1rem]" />
        {unread > 0 && (
          <span className="c-grad tabular absolute -top-1 -right-1 flex min-w-[1.125rem] items-center justify-center rounded-full bg-c-accent px-1 text-2xs leading-[1.125rem] font-semibold c-on-grad ring-2 ring-c-surface">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        // Phones: spans the screen with a 0.75rem margin, just under the 4.5rem header (the bell's position varies
        // with the header contents, so offsetting from it ran off the left edge). sm and up: unchanged.
        <div className={cn(panel, "max-sm:fixed max-sm:inset-x-3 max-sm:top-[4.5rem] sm:w-[22rem]")}>
          <div className="flex items-center justify-between border-b border-c-divider px-4 py-3">
            <p className="flex items-center gap-2 text-sm font-semibold">
              Notifications
              {unread > 0 && <span className="tabular rounded-full bg-c-accent-soft px-1.5 text-xs font-medium text-c-accent-text">{unread}</span>}
            </p>
            {unread > 0 && (
              <button
                type="button"
                className="text-xs font-medium text-c-accent-text hover:underline"
                onClick={() =>
                  start(async () => {
                    await markNotificationsRead("all");
                    setItems((list) => list?.map((n) => ({ ...n, read: true })) ?? null);
                    setUnread(0);
                    router.refresh();
                  })
                }
              >
                Mark all as read
              </button>
            )}
          </div>
          <ul className="max-h-[22rem] overflow-y-auto">
            {items === null ? (
              <li role="status" aria-busy="true" className="space-y-4 px-4 py-4">
                <span className="sr-only">Loading…</span>
                {[0, 1, 2].map((i) => (
                  <div key={i} className="flex gap-3">
                    <Skeleton className="mt-1 size-2 rounded-full" />
                    <div className="flex-1 space-y-1.5">
                      <Skeleton className="h-3.5" style={{ width: `${80 - i * 15}%` }} />
                      <Skeleton className="h-3 w-16" />
                    </div>
                  </div>
                ))}
              </li>
            ) : items.length === 0 ? (
              <li className="flex flex-col items-center gap-2 px-4 py-8 text-center text-ui text-c-subtle">
                <CircleCheck aria-hidden className="size-5 text-c-success" />
                You&apos;re all caught up.
              </li>
            ) : (
              items.map((n) => (
                <li key={n.id} className="border-b border-c-divider last:border-0">
                  <button
                    type="button"
                    className="flex w-full gap-3 px-4 py-3 text-left transition-colors hover:bg-c-hover"
                    onClick={() =>
                      start(async () => {
                        if (!n.read) {
                          await markNotificationsRead([n.id]);
                          setUnread((u) => Math.max(0, u - 1));
                        }
                        setOpen(false);
                        if (n.link) router.push(n.link);
                        else router.refresh();
                      })
                    }
                  >
                    <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", n.read ? "bg-transparent" : "c-grad bg-c-accent")} />
                    <span className="min-w-0">
                      <span className={cn("block text-ui", n.read ? "text-c-muted" : "font-medium text-c-fg")}>{n.title}</span>
                      {n.body && <span className="mt-0.5 line-clamp-2 block text-xs text-c-muted">{n.body}</span>}
                      <span className="mt-1 block text-2xs text-c-subtle">{formatRelative(new Date(n.createdAt))}</span>
                    </span>
                  </button>
                </li>
              ))
            )}
          </ul>
          <Link href="/crm/notifications" onClick={() => setOpen(false)} className="block border-t border-c-divider px-4 py-2.5 text-center text-ui font-medium text-c-accent-text transition-colors hover:bg-c-hover">
            View all notifications
          </Link>
        </div>
      )}
    </div>
  );
}

const THEMES = [
  { key: "light", label: "Light", icon: Sun },
  { key: "dark", label: "Dark", icon: Moon },
  { key: "system", label: "System", icon: Monitor },
] as const;

function ThemeSwitcher({ initial }: { initial: ShellUser["theme"] }) {
  const [theme, setLocal] = useState(initial);
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  const Current = THEMES.find((t) => t.key === theme)!.icon;
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={iconButton(open)}
        aria-label="Theme"
        aria-expanded={open}
      >
        <Current className="size-[1.1rem]" />
      </button>
      {open && (
        <div className={cn(panel, "w-40 p-1")} role="menu">
          {THEMES.map((t) => (
            <button
              key={t.key}
              type="button"
              role="menuitemradio"
              aria-checked={theme === t.key}
              onClick={() => {
                setLocal(t.key);
                document.getElementById("crm-root")?.setAttribute("data-theme", t.key);
                setOpen(false);
                void setTheme(t.key);
              }}
              className={cn("flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors hover:bg-c-hover", theme === t.key ? "font-medium text-c-fg" : "text-c-muted hover:text-c-fg")}
            >
              <t.icon className="size-4" />
              {t.label}
              {theme === t.key && <Check aria-hidden className="ml-auto size-4 text-c-accent-text" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function UserMenu({ user }: { user: ShellUser }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn("c-icon-btn flex items-center gap-2.5 rounded-full p-1 pr-1 transition-[background-color,border-color] duration-150 hover:bg-c-hover md:pr-3", open && "border-c-accent/40 bg-c-hover")}
        aria-expanded={open}
        aria-label="Account menu"
      >
        <Avatar name={user.name} photoFileId={user.photoFileId} size={32} className="ring-2 ring-c-accent/30" />
        <span className="hidden text-left md:block">
          <span className="block max-w-[10rem] truncate text-ui leading-tight font-medium">{user.name}</span>
          <span className="block text-2xs leading-tight text-c-subtle">{user.roleName}</span>
        </span>
        <ChevronDown className={cn("hidden size-4 text-c-subtle transition-transform duration-150 md:block", open && "rotate-180")} />
      </button>
      {open && (
        <div className={cn(panel, "w-64 p-1")} role="menu">
          <div className="flex items-center gap-3 border-b border-c-divider px-3 py-3">
            <Avatar name={user.name} photoFileId={user.photoFileId} size={36} />
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{user.name}</p>
              <p className="truncate text-xs text-c-muted">{user.email}</p>
              <span className="mt-1 inline-flex rounded-full bg-c-accent-soft px-2 py-0.5 text-2xs font-semibold text-c-accent-text ring-1 ring-c-accent/20 ring-inset">{user.roleName}</span>
            </div>
          </div>
          <Link href="/crm/profile" onClick={() => setOpen(false)} className="mt-1 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-c-muted transition-colors hover:bg-c-hover hover:text-c-fg" role="menuitem">
            <UserCog className="size-4" /> My profile & settings
          </Link>
          <form action={logout} className="mt-1 border-t border-c-divider pt-1">
            <button type="submit" className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm text-c-muted transition-colors hover:bg-c-danger-soft hover:text-c-danger" role="menuitem">
              <LogOut className="size-4" /> Sign out
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- shell */

export function AppShell({
  nav,
  user,
  unread,
  sidebarCollapsed = false,
  children,
}: {
  nav: NavItem[];
  user: ShellUser;
  unread: number;
  /** Desktop sidebar shown as icons only; remembered in a cookie so the first paint is already right. */
  sidebarCollapsed?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(sidebarCollapsed);
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    document.cookie = `${SIDEBAR_COOKIE}=${next ? "collapsed" : "expanded"}; path=/crm; max-age=31536000; samesite=lax`;
  };
  // The drawer is open only for the page it was opened on, so navigating closes it.
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const drawer = drawerPath === pathname;
  const setDrawer = (open: boolean) => setDrawerPath(open ? pathname : null);
  useEffect(() => {
    document.body.style.overflow = drawer ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [drawer]);

  // `rail` = the collapsed desktop sidebar (icons only). The mobile drawer is always full width.
  const sidebar = (onNavigate?: () => void, rail = false) => (
    <div className="flex h-full flex-col">
      <div className={cn("flex h-[4.5rem] shrink-0 items-center", rail ? "justify-center px-2" : "px-5")}>
        <Link href="/crm" onClick={onNavigate} aria-label="Dashboard" className="rounded-lg">
          <Brand compact={rail} />
        </Link>
      </div>
      <nav aria-label="Modules" className={cn("flex-1 overflow-x-hidden overflow-y-auto pt-2 pb-6", rail ? "px-2" : "px-3")}>
        <NavList items={nav} onNavigate={onNavigate} collapsed={rail} />
      </nav>
      {onNavigate ? (
        <div className="mx-3 mb-3 rounded-xl border border-c-border bg-c-surface-2 px-3 py-2.5 text-2xs font-medium text-c-subtle">MIDIS Employee Portal</div>
      ) : (
        <div className={cn("mx-2 mb-2 flex items-center rounded-xl border border-c-border bg-c-surface-2 py-1.5", rail ? "justify-center px-1" : "justify-between pr-1.5 pl-3")}>
          {!rail && <span className="truncate text-2xs text-c-subtle">MIDIS Employee Portal</span>}
          <button
            type="button"
            onClick={toggleCollapsed}
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-c-subtle transition-colors hover:bg-c-surface hover:text-c-accent-text"
            aria-label={rail ? "Expand sidebar" : "Collapse sidebar"}
            title={rail ? "Expand sidebar" : "Collapse sidebar"}
          >
            {rail ? <PanelLeftOpen className="size-4" /> : <PanelLeftClose className="size-4" />}
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex min-h-dvh flex-1">
      <a href="#crm-main" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[90] focus:rounded-lg focus:bg-c-surface focus:px-4 focus:py-2 focus:shadow-c-lg">
        Skip to content
      </a>

      <aside className={cn("c-sidebar sticky top-0 hidden h-dvh shrink-0 py-3 pl-3 lg:block", collapsed ? "w-[5rem]" : "w-[17rem]")}>
        <div className="c-glass-nav h-full overflow-hidden rounded-2xl border border-c-border bg-c-surface shadow-c">{sidebar(undefined, collapsed)}</div>
      </aside>

      {drawer && (
        <div className="fixed inset-0 z-[70] lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation">
          <button type="button" aria-label="Close navigation" className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={() => setDrawer(false)} />
          <div className="crm-enter absolute inset-y-0 left-0 w-[min(18rem,85vw)] rounded-r-2xl border-r border-c-border bg-c-surface shadow-c-lg">
            <button type="button" onClick={() => setDrawer(false)} aria-label="Close navigation" className="absolute top-4 right-3 rounded-lg p-1.5 text-c-subtle hover:bg-c-hover hover:text-c-fg">
              <X className="size-5" />
            </button>
            {sidebar(() => setDrawer(false))}
          </div>
        </div>
      )}

      {/* overflow-x-clip: one over-wide element (a long email, URL or name) must not widen the page. On phones
          that makes the browser zoom the whole layout out, leaving the portal in a strip with blank space beside it.
          `clip` (not `hidden`) creates no scroll container, so the sticky header still sticks. */}
      <div className="flex min-w-0 flex-1 flex-col overflow-x-clip">
        {/* Horizontal padding matches <main>, so the header's edges line up with the page content. */}
        <header className="sticky top-0 z-40 flex h-[4.5rem] shrink-0 items-center gap-2 c-glass-bar border-b border-c-border/60 px-4 sm:gap-3 sm:px-6 lg:px-8">
          <button type="button" onClick={() => setDrawer(true)} className={cn(iconButton(drawer), "-ml-1.5 lg:hidden")} aria-label="Open navigation" aria-expanded={drawer}>
            <Menu className="size-5" />
          </button>
          {/* On phones and tablets the sidebar is hidden, so the header carries the MIDIS mark. */}
          <Link href="/crm" aria-label="Dashboard" className="hidden shrink-0 rounded-lg min-[400px]:block lg:hidden">
            <Brand compact />
          </Link>
          <form action="/crm/search" role="search" className="relative min-w-0 flex-1 sm:max-w-md">
            <span aria-hidden className="pointer-events-none absolute top-1/2 left-1.5 flex size-7 -translate-y-1/2 items-center justify-center rounded-full bg-c-ink text-white crm-dark:bg-c-hover">
              <Search className="size-3.5" />
            </span>
            <input
              type="search"
              name="q"
              placeholder="Search people, projects, tasks…"
              aria-label="Search"
              className="h-10 w-full rounded-full border border-c-border bg-c-surface pr-4 pl-11 text-sm text-c-fg shadow-c transition-[border-color,background-color,box-shadow] duration-150 placeholder:text-c-subtle hover:border-c-border-strong focus:border-c-accent focus:ring-3 focus:ring-c-accent/20 focus:outline-none"
            />
          </form>
          <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
            <NotificationBell initialUnread={unread} />
            <ThemeSwitcher initial={user.theme} />
            <span aria-hidden className="mx-0.5 hidden h-6 w-px bg-c-border sm:block" />
            <UserMenu user={user} />
          </div>
        </header>
        <main id="crm-main" className="crm-enter w-full min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <div className="mx-auto w-full max-w-[90rem]">{children}</div>
        </main>
      </div>
    </div>
  );
}
