import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import Link from "next/link";
import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ buttons */

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "subtle";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

export function buttonClass(variant: ButtonVariant = "secondary", size: ButtonSize = "md", className?: string) {
  return cn(
    "inline-flex shrink-0 items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap select-none transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:translate-y-px disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
    size === "sm" && "h-8 px-3.5 text-ui",
    size === "md" && "h-9 px-4 text-sm",
    size === "lg" && "h-11 px-6 text-sm",
    size === "icon" && "size-9",
    // Brand gradient + white text (globals.css .c-btn-primary); bg-c-accent is the fallback colour underneath.
    variant === "primary" && "c-btn-primary bg-c-accent font-semibold",
    variant === "secondary" && "c-btn-secondary border border-c-border bg-c-surface text-c-fg shadow-c hover:border-c-accent/35 hover:bg-c-surface",
    variant === "ghost" && "text-c-muted hover:bg-c-hover hover:text-c-fg",
    variant === "subtle" && "bg-c-hover text-c-fg hover:bg-c-border",
    variant === "danger" && "border border-c-danger/30 bg-c-danger-soft text-c-danger hover:border-c-danger/60 hover:bg-c-danger/15",
    className,
  );
}

export function Button({
  variant,
  size,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <button type={type} className={buttonClass(variant, size, className)} {...props} />;
}

export function ButtonLink({
  variant,
  size,
  className,
  ...props
}: ComponentProps<typeof Link> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return <Link className={buttonClass(variant, size, className)} {...props} />;
}

/* ------------------------------------------------------------------- inputs */

// `c-input` lets the theme give selects one consistent chevron (globals.css). The vertical padding makes a
// single-line input exactly the height of a default button (2.25rem), so fields and buttons line up in a row.
export const inputClass =
  "c-input block w-full rounded-lg border border-c-border bg-c-surface px-3.5 py-[0.4375rem] text-sm text-c-fg shadow-c placeholder:text-c-subtle transition-[border-color,box-shadow,background-color] duration-150 hover:border-c-border-strong focus:border-c-accent focus:bg-c-surface focus:outline-none focus-visible:outline-none focus:ring-3 focus:ring-c-accent/20 disabled:cursor-not-allowed disabled:bg-c-surface-2 disabled:opacity-60 aria-invalid:border-c-danger aria-invalid:focus:ring-c-danger/20 file:mr-3 file:cursor-pointer file:rounded-md file:border-0 file:bg-c-hover file:px-2.5 file:py-1 file:text-ui file:font-medium file:text-c-fg hover:file:bg-c-border";

/* -------------------------------------------------------------------- cards */

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("c-glass rounded-xl border border-c-border bg-c-surface shadow-c transition-shadow duration-200", className)} {...props} />;
}

export function CardHeader({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    // A fixed minimum height keeps headers with and without an action button the same size across a row of cards.
    // A title alone centres against its action; with a description the action stays beside the title at the top.
    <header className={cn("flex min-h-15 justify-between gap-3 border-b border-c-divider px-5 py-3.5", description ? "items-start" : "items-center", className)}>
      <div className="min-w-0">
        <h2 className="text-md font-semibold tracking-[-0.015em] text-c-fg">{title}</h2>
        {description && <p className="mt-0.5 text-ui text-c-muted">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </header>
  );
}

export function CardBody({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("p-5", className)} {...props} />;
}

/* ------------------------------------------------------------------- badges */

export type Tone = "neutral" | "accent" | "success" | "danger" | "warning" | "info";

const toneClass: Record<Tone, string> = {
  neutral: "bg-c-hover text-c-muted",
  accent: "bg-c-accent-soft text-c-accent-text",
  success: "bg-c-success-soft text-c-success",
  danger: "bg-c-danger-soft text-c-danger",
  warning: "bg-c-warning-soft text-c-warning",
  info: "bg-c-info-soft text-c-info",
};

export function Badge({ tone = "neutral", children, className, dot }: { tone?: Tone; children: ReactNode; className?: string; dot?: boolean }) {
  return (
    // The faint inset ring (in the badge's own colour) keeps soft badges defined on white and on hovered rows.
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-current/15 ring-inset", toneClass[tone], className)}>
      {dot && <span aria-hidden className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

/** Marks a check-out set by the 19:00 automatic check-out, not by the employee. */
export function AutoCheckoutBadge({ className }: { className?: string }) {
  return (
    <Badge tone="info" className={cn("ml-1.5 align-middle", className)}>
      Auto Checked Out
    </Badge>
  );
}

/** Consistent tones for the status values used across modules. */
export function statusTone(status: string): Tone {
  switch (status) {
    case "approved":
    case "active":
    case "present":
    case "completed":
    case "published":
    case "paid":
    case "hired":
    case "achieved":
    case "open":
      return "success";
    case "pending":
    case "review":
    case "draft":
    case "probation":
    case "half_day":
    case "in_progress":
    case "scheduled":
    case "interview":
    case "offer":
    case "self_assessment":
    case "manager_review":
    case "invited":
      return "warning";
    case "rejected":
    case "absent":
    case "disabled":
    case "exited":
    case "urgent":
    case "missed":
    case "no_hire":
      return "danger";
    case "cancelled":
    case "archived":
    case "closed":
    case "incomplete":
      return "neutral";
    default:
      return "info";
  }
}

export function humanize(value: string) {
  return value.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function StatusBadge({ status, label }: { status: string; label?: string }) {
  return (
    <Badge tone={statusTone(status)} dot>
      {label ?? humanize(status)}
    </Badge>
  );
}

/* ------------------------------------------------------------------- layout */

export function PageHeader({
  title,
  description,
  actions,
  breadcrumb,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  breadcrumb?: { label: string; href: string }[];
}) {
  return (
    // The breadcrumb sits on its own line so the title and the action buttons share one row; long
    // descriptions wrap under the title without pushing the buttons down.
    <div className="mb-6">
      {breadcrumb && breadcrumb.length > 0 && <Breadcrumb items={breadcrumb} className="mb-3" />}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-[-0.025em] text-c-fg sm:text-[1.75rem] sm:leading-tight">{title}</h1>
          {description && <p className="mt-1 max-w-2xl text-sm leading-relaxed text-c-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end sm:pt-0.5">{actions}</div>}
      </div>
    </div>
  );
}

/**
 * Breadcrumb trail. Linked items lead back up; an item without `href` is the
 * current page and is shown as plain text.
 */
export function Breadcrumb({ items, className }: { items: { label: string; href?: string }[]; className?: string }) {
  return (
    <nav aria-label="Breadcrumb" className={cn("flex flex-wrap items-center gap-1 text-ui text-c-subtle", className)}>
      {items.map((b, i) => (
        <span key={`${b.label}-${i}`} className="flex min-w-0 items-center gap-1">
          {i > 0 && <ChevronRight aria-hidden className="size-3.5 shrink-0 text-c-border-strong" />}
          {b.href ? (
            <Link href={b.href} className="rounded transition-colors hover:text-c-fg">
              {b.label}
            </Link>
          ) : (
            <span aria-current="page" className="truncate text-c-muted">
              {b.label}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}

/**
 * The search/filter row at the top of a list card: one consistent toolbar
 * for every list. It is an ordinary GET form, so filters stay in the URL
 * exactly as before; only the presentation is shared.
 */
export function FilterBar({ className, children, ...props }: ComponentProps<"form">) {
  return (
    <form
      className={cn("flex flex-col gap-2 border-b border-c-divider bg-c-surface-2/60 px-5 py-3.5 sm:flex-row sm:flex-wrap sm:items-center", className)}
      {...props}
    >
      {children}
    </form>
  );
}

/** The "N results" note at the end of a FilterBar. */
export function ResultCount({ children }: { children: ReactNode }) {
  return <span className="tabular text-ui text-c-muted sm:ml-auto">{children}</span>;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-10 text-center", className)}>
      {icon && <div className="c-grad-soft mb-3 flex size-12 items-center justify-center rounded-full bg-c-surface-2 text-c-accent-text ring-1 ring-c-accent/15 ring-inset [&_svg]:size-5">{icon}</div>}
      <p className="text-sm font-medium text-c-fg">{title}</p>
      {description && <p className="mt-1 max-w-sm text-ui text-c-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function StatCard({
  label,
  value,
  hint,
  icon,
  href,
  tone = "neutral",
  highlight = false,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  href?: string;
  tone?: Tone;
  /** Presentation only: shows the card as a charcoal panel with the orange gradient, for a key figure. */
  highlight?: boolean;
}) {
  const inner = (
    <>
      {/* Room for a two-line label, so values in a row of cards line up when one label wraps. */}
      <div className="flex min-h-10 items-start justify-between gap-3">
        <p className="min-w-0 text-ui font-medium text-c-muted">{label}</p>
        {icon &&
          (highlight ? (
            <span className="c-grad flex size-8 shrink-0 items-center justify-center rounded-full c-on-grad shadow-[var(--c-glow)] [&_svg]:size-4">{icon}</span>
          ) : (
            <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-full ring-1 ring-current/10 ring-inset [&_svg]:size-4", toneClass[tone])}>{icon}</span>
          ))}
      </div>
      <p className="tabular mt-3 text-[1.75rem] leading-none font-semibold tracking-[-0.03em] text-c-fg">{value}</p>
      {hint && <p className="mt-2 text-xs text-c-subtle">{hint}</p>}
    </>
  );
  // p-4 at every width: the company overview fits six of these in a row, about 150px each.
  const cls = cn("c-glass-stat block rounded-xl border border-c-border bg-c-surface p-4 shadow-c", highlight && "c-panel-dark");
  return href ? (
    <Link href={href} className={cn(cls, "transition-[border-color,box-shadow,transform] duration-150 hover:-translate-y-px hover:border-c-border-strong hover:shadow-c-md motion-reduce:hover:translate-y-0")}>
      {inner}
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

export function ProgressBar({ value, tone = "accent", className, label }: { value: number; tone?: Tone; className?: string; label?: string }) {
  const v = Math.max(0, Math.min(100, Math.round(value)));
  const bar: Record<Tone, string> = {
    neutral: "bg-c-subtle",
    accent: "c-bar-accent bg-c-accent",
    success: "bg-c-success",
    danger: "bg-c-danger",
    warning: "bg-c-warning",
    info: "bg-c-info",
  };
  return (
    <div
      role="progressbar"
      aria-valuenow={v}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-c-fg/[0.07]", className)}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-500", bar[tone])} style={{ width: `${v}%` }} />
    </div>
  );
}

/* -------------------------------------------------------------------- avatar */

// Six tint/ink pairs defined per theme in globals.css (--c-av-1 … --c-av-6), so initials avatars stay soft in dark mode.
const AVATAR_TINT_COUNT = 6;

export function Avatar({
  name,
  photoFileId,
  size = 36,
  className,
}: {
  name: string;
  photoFileId?: string | null;
  size?: number;
  className?: string;
}) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join("");
  const hash = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const i = (hash % AVATAR_TINT_COUNT) + 1;
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) };
  if (photoFileId) {
    return (
      // Served through the permission-checked file route; not a public URL.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={`/crm/api/files/${photoFileId}`}
        alt=""
        width={size}
        height={size}
        className={cn("shrink-0 rounded-full object-cover", className)}
        style={style}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center rounded-full font-semibold", className)}
      style={{ ...style, backgroundColor: `var(--c-av-${i})`, color: `var(--c-av-${i}-ink)` }}
    >
      {initials || "?"}
    </span>
  );
}

export function PersonCell({
  name,
  sub,
  photoFileId,
  href,
}: {
  name: string;
  sub?: ReactNode;
  photoFileId?: string | null;
  href?: string;
}) {
  const body = (
    <span className="flex min-w-0 items-center gap-3">
      <Avatar name={name} photoFileId={photoFileId} size={32} />
      <span className="min-w-0">
        <span className="block truncate font-medium text-c-fg">{name}</span>
        {sub && <span className="block truncate text-xs text-c-muted">{sub}</span>}
      </span>
    </span>
  );
  return href ? (
    <Link href={href} className="block rounded-md hover:[&_.font-medium]:text-c-accent-text">
      {body}
    </Link>
  ) : (
    body
  );
}

/* -------------------------------------------------------------------- tables */

/**
 * Tables scroll horizontally inside their card on narrow screens rather than
 * pushing the page wider. Columns that matter less get `hidden md:table-cell`
 * at the call site.
 */
export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    // `c-scroll-x` (globals.css) shades the edge that has more columns hidden, so a sideways-scrolling table reads as one.
    <div className={cn("c-scroll-x overflow-x-auto", className)}>
      <table className="w-full min-w-[36rem] border-collapse text-left text-sm">{children}</table>
    </div>
  );
}
// Sentence-case header labels in a quiet tone keep the header row calm and scannable. The first and last columns
// line up with the card's own 1.25rem padding, so a table sits flush under its CardHeader.
export function THead({ children }: { children: ReactNode }) {
  return (
    <thead className="border-b border-c-border bg-c-fg/[0.025] text-2xs font-semibold tracking-[0.05em] text-c-subtle uppercase [&_th]:px-4 [&_th]:py-3 [&_th]:font-semibold [&_th]:whitespace-nowrap [&_th:first-child]:pl-5 [&_th:last-child]:pr-5">
      {children}
    </thead>
  );
}
export function TBody({ children }: { children: ReactNode }) {
  return (
    <tbody className="divide-y divide-c-divider [&_td]:px-4 [&_td]:py-3.5 [&_td]:align-middle [&_td:first-child]:pl-5 [&_td:last-child]:pr-5 [&_tr]:transition-colors [&_tr:hover]:bg-c-accent/[0.035]">
      {children}
    </tbody>
  );
}

/* ---------------------------------------------------------------- key/value */

export function DescriptionList({ items, columns = 2 }: { items: { label: string; value: ReactNode }[]; columns?: 1 | 2 | 3 }) {
  return (
    <dl className={cn("grid gap-x-6 gap-y-4", columns === 2 && "sm:grid-cols-2", columns === 3 && "sm:grid-cols-2 lg:grid-cols-3")}>
      {items.map((it) => (
        <div key={it.label} className="min-w-0">
          <dt className="text-xs font-medium text-c-subtle">{it.label}</dt>
          <dd className="mt-0.5 break-words text-sm text-c-fg">{it.value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}

/* --------------------------------------------------------------------- tabs */

export function Tabs({ tabs, active }: { tabs: { key: string; label: string; href: string; count?: number }[]; active: string }) {
  return (
    <nav aria-label="Sections" className="c-scroll-x mb-6 flex w-fit max-w-full gap-1 overflow-x-auto rounded-full border border-c-border bg-c-surface p-1 shadow-c">
      {tabs.map((t) => {
        const on = t.key === active;
        return (
          <Link
            key={t.key}
            href={t.href}
            aria-current={on ? "page" : undefined}
            className={cn(
              "group relative flex items-center gap-2 rounded-full px-3.5 py-1.5 text-ui font-medium whitespace-nowrap transition-colors duration-150",
              on ? "bg-c-ink text-white shadow-c crm-dark:bg-white crm-dark:text-c-ink" : "text-c-muted hover:bg-c-hover hover:text-c-fg",
            )}
          >
            {t.label}
            {typeof t.count === "number" && t.count > 0 && (
              <span className={cn("tabular min-w-5 rounded-full px-1.5 text-center text-xs leading-5 font-medium transition-colors", on ? "c-grad c-on-grad" : "bg-c-hover text-c-muted")}>{t.count}</span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

/* --------------------------------------------------------------- pagination */

export function Pagination({ page, pageSize, total, hrefFor }: { page: number; pageSize: number; total: number; hrefFor: (p: number) => string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-c-divider px-5 py-3.5 text-ui text-c-muted">
      <span className="tabular">
        Showing <span className="font-medium text-c-fg">{from}–{to}</span> of <span className="font-medium text-c-fg">{total}</span>
      </span>
      <div className="flex items-center gap-2">
        <span className="tabular hidden text-xs text-c-subtle sm:inline">
          Page {page} of {pages}
        </span>
        {page > 1 ? (
          <ButtonLink href={hrefFor(page - 1)} size="sm">
            <ChevronLeft /> Previous
          </ButtonLink>
        ) : (
          <Button size="sm" disabled>
            <ChevronLeft /> Previous
          </Button>
        )}
        {page < pages ? (
          <ButtonLink href={hrefFor(page + 1)} size="sm">
            Next <ChevronRight />
          </ButtonLink>
        ) : (
          <Button size="sm" disabled>
            Next <ChevronRight />
          </Button>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ notice */

const NOTICE_ICON = { info: Info, success: CircleCheck, warning: TriangleAlert, danger: CircleAlert } as const;

/** An inline message box (information, success, warning or error), with a matching icon. */
export function Notice({ tone = "info", children, className }: { tone?: keyof typeof NOTICE_ICON; children: ReactNode; className?: string }) {
  const Icon = NOTICE_ICON[tone];
  return (
    <div role={tone === "danger" || tone === "warning" ? "alert" : "status"} className={cn("flex items-start gap-2.5 rounded-lg px-3.5 py-2.5 text-ui ring-1 ring-current/15 ring-inset", toneClass[tone], className)}>
      <Icon aria-hidden className="mt-px size-4 shrink-0" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/* ----------------------------------------------------------------- loading */

/** A loading placeholder block. Decorative: the surrounding loading screen announces "Loading…". */
export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <div aria-hidden className={cn("c-skeleton rounded-md", className)} style={style} />;
}

/** Builds a URL with updated search params (server-side helper for filter links). */
export function withParams(base: string, current: Record<string, string | undefined>, changes: Record<string, string | undefined>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...current, ...changes })) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `${base}?${s}` : base;
}
