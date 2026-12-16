import { ArrowRight, Cake, CalendarDays, CircleCheck, Clock, Inbox, Megaphone, PartyPopper, Timer, Users } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import type { personalSummary, teamOverview, celebrations, recentAnnouncements } from "@/crm/services/dashboard";
import { formatDate, formatDateShort, formatDateTime, formatMinutes, formatRelative, formatWeekday } from "@/crm/lib/time";
import { cn } from "@/lib/utils";
import { SegmentedBar } from "./charts";
import { Avatar, Badge, ButtonLink, Card, CardHeader, EmptyState, ProgressBar, StatusBadge, humanize } from "./ui";

type Personal = NonNullable<Awaited<ReturnType<typeof personalSummary>>>;
type Team = NonNullable<Awaited<ReturnType<typeof teamOverview>>>;

export function ViewAll({ href, children = "View all" }: { href: string; children?: ReactNode }) {
  return (
    <Link href={href} className="inline-flex items-center gap-1 rounded-md text-ui font-medium text-c-accent-text underline-offset-4 hover:underline">
      {children} <ArrowRight className="size-3.5" />
    </Link>
  );
}

export function ListCard({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={cn("flex flex-col overflow-hidden", className)}>
      <CardHeader title={title} action={action} />
      <div className="flex-1">{children}</div>
    </Card>
  );
}

/**
 * Heading for a dashboard section (company, team, payroll). A short rule
 * after the title separates the sections without another card around them.
 */
export function DashboardSection({ id, title, description, children }: { id: string; title: string; description?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-4">
      <div className="flex items-end gap-4 pt-2">
        <div className="min-w-0">
          <h2 id={id} className="flex items-center gap-2.5 text-lg font-semibold tracking-[-0.02em] text-c-fg">
            <span aria-hidden className="c-grad h-4 w-1 rounded-full" />
            {title}
          </h2>
          {description && <p className="mt-0.5 text-ui text-c-muted">{description}</p>}
        </div>
        <span aria-hidden className="mb-2 h-px flex-1 bg-c-border" />
      </div>
      {children}
    </section>
  );
}

const MINI_TONE: Record<string, string> = {
  success: "bg-c-success",
  warning: "bg-c-warning",
  danger: "bg-c-danger",
  info: "bg-c-info",
  accent: "bg-c-accent",
  neutral: "bg-c-subtle",
};

/** A small count tile (value over label), with an optional colour cue that matches the status colours used elsewhere. */
export function MiniStat({ label, value, tone }: { label: string; value: ReactNode; tone?: keyof typeof MINI_TONE }) {
  return (
    <div className="rounded-xl border border-white/80 bg-c-surface-2 bg-[linear-gradient(180deg,rgb(255_255_255/0.7),rgb(255_255_255/0.25))] px-2 py-3 text-center shadow-[0_1px_0_rgb(255_255_255/0.9)_inset,0_4px_12px_-6px_rgb(30_25_15/0.12)] transition-[border-color,box-shadow] duration-200 hover:border-c-accent/25 crm-dark:border-c-border crm-dark:bg-none crm-dark:shadow-none">
      <p className="tabular text-xl leading-tight font-semibold tracking-[-0.02em] text-c-fg">{value}</p>
      {/* Inline dot + balanced wrapping: a label that must wrap in a narrow tile ("Half days") breaks evenly and stays centred. */}
      <p className="mt-1 text-2xs leading-tight text-balance text-c-muted">
        {tone && <span aria-hidden className={cn("mr-1 inline-block size-1.5 rounded-full align-middle", MINI_TONE[tone])} />}
        {label}
      </p>
    </div>
  );
}

export function MonthSummary({ month }: { month: Personal["month"] }) {
  const items = [
    { label: "Present", value: month.present, tone: "success" },
    { label: "Half days", value: month.halfDays, tone: "warning" },
    { label: "Late", value: month.late, tone: "warning" },
    { label: "Leave", value: month.leaveDays, tone: "info" },
    { label: "Absent", value: month.absent, tone: "danger" },
  ] as const;
  return (
    <div>
      <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-3 xl:grid-cols-5">
        {items.map((i) => (
          <MiniStat key={i.label} label={i.label} value={i.value} tone={i.tone} />
        ))}
      </div>
      <p className="mt-3 flex items-center gap-1.5 text-xs text-c-subtle">
        <Clock aria-hidden className="size-3.5" />
        {formatMinutes(month.workedMinutes)} worked over {month.workingDays} working day{month.workingDays === 1 ? "" : "s"} so far this month.
      </p>
    </div>
  );
}

/**
 * The greeting at the top of the dashboard, with links to everyday tasks.
 * The links only point to pages every employee can already open.
 */
export function WelcomeCard({ date, greeting, subtitle, role, actions }: { date: string; greeting: ReactNode; subtitle?: ReactNode; role: string; actions?: { label: string; href: string; icon: ReactNode }[] }) {
  return (
    <Card className="relative overflow-hidden">
      <div aria-hidden className="c-grad h-1 bg-c-accent shadow-[0_2px_10px_rgb(242_140_0/0.45)]" />
      {/* A faint orange glow in the corner; decorative only. */}
      <div aria-hidden className="pointer-events-none absolute -top-28 -right-20 size-96 rounded-full bg-[radial-gradient(circle,rgb(255_166_51/0.22),transparent_62%)]" />
      <div aria-hidden className="pointer-events-none absolute -bottom-32 left-1/3 size-80 rounded-full bg-[radial-gradient(circle,rgb(255_179_71/0.1),transparent_65%)]" />
      <div className="relative flex flex-col gap-5 p-5 sm:p-7 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-ui text-c-muted">
            <CalendarDays aria-hidden className="size-3.5" /> {date}
          </p>
          <h1 className="mt-1.5 text-2xl font-semibold tracking-[-0.03em] wrap-break-word text-c-fg sm:text-[2rem] sm:leading-tight">{greeting}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-c-muted">
            {subtitle && <span className="min-w-0 wrap-anywhere">{subtitle}</span>}
            <Badge tone="accent">{role}</Badge>
          </div>
        </div>
        {actions && actions.length > 0 && (
          <nav aria-label="Quick actions" className="flex flex-wrap gap-2 lg:justify-end">
            {actions.map((a) => (
              <ButtonLink key={a.href} href={a.href} size="sm" variant="secondary">
                {a.icon}
                {a.label}
              </ButtonLink>
            ))}
          </nav>
        )}
      </div>
    </Card>
  );
}

export function LeaveBalances({ balances }: { balances: Personal["balances"] }) {
  const shown = balances.filter((b) => !b.unlimited);
  if (!shown.length) return <EmptyState title="No leave types configured" />;
  return (
    <ul className="space-y-4">
      {shown.map((b) => {
        const total = b.allocated + b.carriedForward + b.adjustment;
        return (
          <li key={b.leaveTypeId}>
            <div className="mb-1.5 flex items-baseline justify-between gap-2 text-ui">
              <span className="flex min-w-0 items-center gap-2 wrap-anywhere">
                <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: b.color }} />
                {b.name}
              </span>
              <span className="tabular text-c-muted">
                <span className="font-semibold text-c-fg">{b.available}</span> of {total} left
                {b.pending > 0 && ` · ${b.pending} pending`}
              </span>
            </div>
            <ProgressBar value={total ? ((b.used + b.pending) / total) * 100 : 0} tone="accent" label={`${b.name} used`} className="h-2" />
          </li>
        );
      })}
    </ul>
  );
}

export function TaskList({ tasks, empty = "No open tasks assigned to you." }: { tasks: Personal["myTasks"]; empty?: string }) {
  if (!tasks.length) return <EmptyState icon={<CircleCheck />} title="Nothing on your plate" description={empty} />;
  return (
    <ul className="divide-y divide-c-divider">
      {tasks.map((t) => (
        <li key={t.id}>
          <Link href={`/crm/tasks/${t.id}`} className="group flex items-center gap-3 px-5 py-3 transition-colors hover:bg-c-surface-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium group-hover:text-c-accent-text">{t.title}</span>
              <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-c-muted">
                <StatusBadge status={t.status} />
                {t.priority === "urgent" || t.priority === "high" ? <Badge tone={t.priority === "urgent" ? "danger" : "warning"}>{humanize(t.priority)}</Badge> : null}
                {t.dueDate && (
                  <span className="flex items-center gap-1">
                    <CalendarDays aria-hidden className="size-3" /> Due {formatDateShort(t.dueDate)}
                  </span>
                )}
              </span>
            </span>
            <span className="flex w-20 shrink-0 flex-col items-end gap-1">
              <span className="tabular text-xs text-c-muted">{t.progress}%</span>
              <ProgressBar value={t.progress} label={`${t.title} progress`} className="h-1" />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function MeetingList({ meetings, timezone }: { meetings: Personal["upcomingMeetings"]; timezone: string }) {
  if (!meetings.length) return <EmptyState icon={<CalendarDays />} title="No upcoming meetings" />;
  return (
    <ul className="divide-y divide-c-divider">
      {meetings.map((m) => (
        <li key={m.id} className="flex items-start gap-3 px-5 py-3">
          <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-c-info-soft text-c-info">
            <Clock className="size-4" />
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium">{m.title}</span>
            <span className="block text-xs text-c-muted">
              {formatDateTime(m.startAt, timezone)}
              {m.location ? ` · ${m.location}` : ""}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function HolidayList({ holidays }: { holidays: Personal["holidays"] }) {
  if (!holidays.length) return <EmptyState icon={<PartyPopper />} title="No holidays in the next 90 days" />;
  return (
    <ul className="divide-y divide-c-divider">
      {holidays.map((h) => (
        <li key={h.id} className="flex items-center justify-between gap-3 px-5 py-3">
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex w-10 shrink-0 flex-col items-center rounded-lg border border-c-border bg-c-surface-2 py-1 leading-none">
              <span className="text-2xs text-c-subtle uppercase">{formatWeekday(h.date)}</span>
              <span className="tabular mt-0.5 text-sm font-semibold">{Number(h.date.slice(8))}</span>
            </span>
            <span className="truncate text-sm">{h.name}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2 text-xs text-c-muted">
            {h.type === "optional" && <Badge>Optional</Badge>}
            {formatDate(h.date)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function CelebrationList({ items }: { items: Awaited<ReturnType<typeof celebrations>> }) {
  if (!items.length) return <EmptyState icon={<Cake />} title="No birthdays or work anniversaries in the next 30 days" />;
  return (
    <ul className="divide-y divide-c-divider">
      {items.map((c) => (
        <li key={`${c.employeeId}-${c.kind}`} className="flex items-center gap-3 px-5 py-2.5">
          <Avatar name={c.name} photoFileId={c.photoFileId} size={30} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{c.name}</span>
            <span className="block text-xs text-c-muted">{c.kind === "birthday" ? "Birthday" : `${c.years} year${c.years === 1 ? "" : "s"} at MIDIS`}</span>
          </span>
          <span className="flex items-center gap-1.5 text-xs text-c-muted">
            {c.kind === "birthday" ? <Cake className="size-3.5 text-c-accent-text" /> : <PartyPopper className="size-3.5 text-c-accent-text" />}
            {formatDateShort(c.date)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function AnnouncementList({ items }: { items: Awaited<ReturnType<typeof recentAnnouncements>> }) {
  if (!items.length) return <EmptyState icon={<Megaphone />} title="No announcements yet" />;
  return (
    <ul className="divide-y divide-c-divider">
      {items.map((a) => (
        <li key={a.id}>
          <Link href={`/crm/announcements/${a.id}`} className="block px-5 py-3 transition-colors hover:bg-c-surface-2">
            <span className="flex items-center gap-2">
              {a.isImportant && <Badge tone="danger">Important</Badge>}
              <Badge>{humanize(a.category)}</Badge>
              <span className="text-xs text-c-subtle">{a.publishedAt ? formatRelative(a.publishedAt) : ""}</span>
            </span>
            <span className="mt-1.5 block text-sm font-medium wrap-break-word">{a.title}</span>
            <span className="mt-0.5 line-clamp-2 block text-ui text-c-muted">{a.body}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function ActivityList({ items }: { items: { id: number; summary: string; createdAt: Date; actorEmail?: string | null }[] }) {
  if (!items.length) return <EmptyState icon={<Inbox />} title="No activity yet" />;
  return (
    // A thin timeline line joins the entries, in their existing order (newest first).
    <ul className="px-5 py-4">
      {items.map((a, i) => (
        <li key={a.id} className="relative flex gap-3 pb-4 text-ui last:pb-0">
          {i < items.length - 1 && <span aria-hidden className="absolute top-3.5 bottom-0 left-[3px] w-px bg-c-border" />}
          <span aria-hidden className="relative mt-1.5 size-[7px] shrink-0 rounded-full border border-c-border-strong bg-c-surface" />
          <span className="min-w-0 wrap-anywhere">
            <span className="block text-c-fg">{a.summary}</span>
            <span className="text-xs text-c-subtle">
              {a.actorEmail ? `${a.actorEmail} · ` : ""}
              {formatRelative(a.createdAt)}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

const ROSTER_STATE: Record<string, { label: string; tone: "success" | "info" | "neutral" | "warning" }> = {
  in_office: { label: "In office", tone: "success" },
  remote: { label: "Remote", tone: "info" },
  checked_out: { label: "Checked out", tone: "neutral" },
  on_leave: { label: "On leave", tone: "warning" },
  wfh_not_in: { label: "WFH · not in yet", tone: "neutral" },
  not_in: { label: "Not checked in", tone: "neutral" },
  not_required: { label: "Attendance not required", tone: "neutral" },
};

export function TeamRoster({ roster }: { roster: Team["roster"] }) {
  if (!roster.length) return <EmptyState icon={<Users />} title="No one reports to you yet" description="Team members appear here once HR sets you as their reporting manager." />;
  return (
    <ul className="divide-y divide-c-divider">
      {roster.map((m) => {
        const s = ROSTER_STATE[m.state]!;
        return (
          <li key={m.id}>
            <Link href={`/crm/employees/${m.id}`} className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-c-surface-2">
              <Avatar name={m.name} photoFileId={m.photoFileId} size={30} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{m.name}</span>
                <span className="block truncate text-xs text-c-muted">
                  {m.designation ?? "—"}
                  {!m.direct && " · indirect report"}
                </span>
              </span>
              {m.late && <Badge tone="warning">Late</Badge>}
              <Badge tone={s.tone} dot>
                {s.label}
              </Badge>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

export function TeamTasks({ tasks }: { tasks: Team["tasks"] }) {
  const total = tasks.reduce((s, t) => s + t.value, 0);
  if (!total) return <EmptyState icon={<CircleCheck />} title="No tasks assigned to your team yet" />;
  return (
    <div className="p-5">
      <p className="mb-3 text-ui text-c-muted">
        <span className="tabular font-semibold text-c-fg">{Math.round(((tasks[3]?.value ?? 0) / total) * 100)}%</span> of {total} team tasks completed
      </p>
      <SegmentedBar segments={tasks} label="Team tasks by status" />
    </div>
  );
}

export function PendingApprovals({ approvals }: { approvals: Team["approvals"] }) {
  const empty = !approvals.leave.length && !approvals.wfh.length && !approvals.corrections;
  if (empty) return <EmptyState icon={<CircleCheck />} title="No pending approvals" description="Leave, WFH and attendance corrections from your team will appear here." />;
  return (
    <ul className="divide-y divide-c-divider">
      {approvals.leave.map((l) => (
        <li key={l.id}>
          <Link href="/crm/leave?tab=approvals" className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-c-surface-2">
            <Avatar name={`${l.firstName} ${l.lastName}`} photoFileId={l.photoFileId} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">
                {l.firstName} {l.lastName}
              </span>
              <span className="block text-xs text-c-muted">
                {l.type} · {formatDateShort(l.startDate)}
                {l.endDate !== l.startDate && ` – ${formatDateShort(l.endDate)}`} · {Number(l.days)} day{Number(l.days) === 1 ? "" : "s"}
              </span>
            </span>
            <Badge tone="warning">Leave</Badge>
          </Link>
        </li>
      ))}
      {approvals.wfh.map((w) => (
        <li key={w.id}>
          <Link href="/crm/wfh?tab=approvals" className="flex items-center gap-3 px-5 py-2.5 transition-colors hover:bg-c-surface-2">
            <Avatar name={`${w.firstName} ${w.lastName}`} photoFileId={w.photoFileId} size={28} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">
                {w.firstName} {w.lastName}
              </span>
              <span className="block text-xs text-c-muted">
                {formatDateShort(w.startDate)}
                {w.endDate !== w.startDate && ` – ${formatDateShort(w.endDate)}`}
              </span>
            </span>
            <Badge tone="info">WFH</Badge>
          </Link>
        </li>
      ))}
      {approvals.corrections > 0 && (
        <li>
          <Link href="/crm/attendance?tab=corrections" className="flex items-center gap-3 px-5 py-3 text-sm transition-colors hover:bg-c-surface-2">
            <Timer className="size-4 text-c-subtle" />
            <span className="flex-1">
              {approvals.corrections} attendance correction{approvals.corrections === 1 ? "" : "s"} to review
            </span>
            <ArrowRight className="size-4 text-c-subtle" />
          </Link>
        </li>
      )}
    </ul>
  );
}

export function ActionItems({ items }: { items: { key: string; label: string; count: number; href: string }[] }) {
  const open = items.filter((i) => i.count > 0);
  if (!open.length) return <EmptyState icon={<CircleCheck />} title="All clear" description="Nothing needs HR's attention right now." />;
  return (
    <ul className="divide-y divide-c-divider">
      {open.map((i) => (
        <li key={i.key}>
          <Link href={i.href} className="flex items-center gap-3 px-5 py-3 text-sm transition-colors hover:bg-c-surface-2">
            <span className="c-grad tabular flex h-6 min-w-6 items-center justify-center rounded-full bg-c-accent px-1.5 text-xs font-semibold c-on-grad shadow-[var(--c-glow)]">{i.count}</span>
            <span className="flex-1">{i.label}</span>
            <ArrowRight className="size-4 text-c-subtle" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function QuickLinks({ links }: { links: { label: string; href: string; icon: ReactNode }[] }) {
  return (
    <div className="grid grid-cols-1 gap-2 p-4 min-[420px]:grid-cols-2 sm:grid-cols-3">
      {links.map((l) => (
        <Link
          key={l.href}
          href={l.href}
          className="c-glass group flex items-center gap-3 rounded-xl border border-c-border bg-c-surface px-3 py-2.5 text-sm font-medium text-c-fg transition-[border-color,background-color,box-shadow] duration-150 hover:border-c-accent/40 hover:bg-c-accent-soft/40 hover:shadow-c"
        >
          <span className="c-grad-soft flex size-8 shrink-0 items-center justify-center rounded-full bg-c-accent-soft text-c-accent-text ring-1 ring-c-accent/15 ring-inset [&_svg]:size-4">{l.icon}</span>
          <span className="min-w-0 flex-1 leading-snug">{l.label}</span>
          <ArrowRight aria-hidden className="size-4 shrink-0 text-c-subtle transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-c-accent-text motion-reduce:group-hover:translate-x-0" />
        </Link>
      ))}
    </div>
  );
}

