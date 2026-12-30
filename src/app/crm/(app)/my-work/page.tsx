import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { FolderKanban, ListChecks } from "lucide-react";
import { SearchInput } from "@/components/crm/forms";
import { MyTaskStatus } from "@/components/crm/my-work";
import { Due, PRIORITY_TONE } from "@/components/crm/task-views";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, FilterBar, PageHeader, Pagination, ResultCount, StatusBadge, Tabs, buttonClass, humanize } from "@/components/crm/ui";
import { requireViewer } from "@/crm/auth/dal";
import { todayIn } from "@/crm/lib/time";
import { getCompany } from "@/crm/services/company";
import { hasMyWork, isMyWorkFilter, MY_WORK_PAGE, myWork } from "@/crm/services/my-work";
import { TASK_STATUSES } from "@/crm/services/tasks";

export const metadata: Metadata = { title: "My Work" };

const ROW = "grid grid-cols-2 items-center gap-x-4 gap-y-2 px-5 py-3 text-sm";
const sub = (...parts: (string | null)[]) => parts.filter(Boolean).join(" · ");

/** A designer's or developer's own projects and tasks. The service returns nobody else's work. */
export default async function MyWorkPage({ searchParams }: PageProps<"/crm/my-work">) {
  const viewer = await requireViewer();
  if (!(await hasMyWork(viewer))) notFound();
  const sp = await searchParams;
  const filter = isMyWorkFilter(sp.status) ? sp.status : "open";
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) || undefined : undefined;
  const page = Math.max(1, Math.min(10_000, Number.parseInt(String(sp.page), 10) || 1));
  const [data, company] = await Promise.all([myWork(viewer, { filter, q, page }), getCompany()]);
  if (!data) notFound();
  const today = todayIn(company.timezone);
  const href = (p: { status?: string; page?: number }) => {
    const u = new URLSearchParams();
    const status = p.status ?? filter;
    if (status !== "open") u.set("status", status);
    if (q) u.set("q", q);
    if (p.page && p.page > 1) u.set("page", String(p.page));
    return `/crm/my-work${u.size ? `?${u}` : ""}`;
  };
  const tabs = [{ key: "open", label: "Open" }, ...TASK_STATUSES, { key: "all", label: "All" }].map((t) => ({ ...t, href: href({ status: t.key }), count: data.counts[t.key as keyof typeof data.counts] }));
  const ended = (s: string) => s === "completed" || s === "archived";
  const current = data.projects.filter((p) => !ended(p.status));
  const past = data.projects.filter((p) => ended(p.status));

  const projectRow = (p: (typeof data.projects)[number]) => (
    <li key={p.id} className={`${ROW} md:grid-cols-[minmax(0,1fr)_8rem_8rem_9rem]`}>
      <div className="col-span-2 min-w-0 md:col-span-1">
        {p.canOpen ? <Link href={`/crm/tasks/projects/${p.id}`} className="font-medium break-words hover:text-c-accent-text">{p.name}</Link> : <span className="font-medium break-words">{p.name}</span>}
        {p.client && <span className="block text-xs text-c-muted">Client: {p.client}</span>}
      </div>
      <span><StatusBadge status={p.status} /></span>
      <span className="text-ui text-c-muted tabular">{p.openTasks} open {p.openTasks === 1 ? "task" : "tasks"}</span>
      <span>{p.dueDate ? <Due date={p.dueDate} today={today} done={ended(p.status)} /> : <span className="text-xs text-c-subtle">No due date</span>}</span>
    </li>
  );

  return (
    <>
      <PageHeader title="My Work" description="The projects you're on and the tasks that are yours, alone or shared." />
      <Tabs tabs={tabs} active={filter} />
      <div className="space-y-5">
        <Card>
          <CardHeader title="My tasks" description="Choose a new status to save it straight away." />
          <FilterBar role="search">
            {filter !== "open" && <input type="hidden" name="status" value={filter} />}
            <SearchInput name="q" defaultValue={q} placeholder="Search tasks or projects" aria-label="Search my tasks" />
            <button type="submit" className={buttonClass("secondary")}>Search</button>
            {q && <ButtonLink href={filter === "open" ? "/crm/my-work" : `/crm/my-work?status=${filter}`} variant="ghost">Clear</ButtonLink>}
            <ResultCount>{data.total} {data.total === 1 ? "task" : "tasks"}</ResultCount>
          </FilterBar>
          {data.tasks.length ? (
            <ul className="divide-y divide-c-divider">
              {data.tasks.map((t) => (
                <li key={t.id} className={`${ROW} md:grid-cols-[minmax(0,1fr)_6rem_9rem_11rem]`}>
                  <div className="col-span-2 min-w-0 md:col-span-1">
                    <Link href={`/crm/tasks/${t.id}`} className="font-medium break-words hover:text-c-accent-text">{t.title}</Link>
                    <span className="block text-xs break-words text-c-muted">{sub(t.projectName ?? "Personal task", t.client && `Client: ${t.client}`)}</span>
                    {t.sharedWith.length > 0 && <span className="block text-xs break-words text-c-muted">Shared with {t.sharedWith.join(", ")}</span>}
                  </div>
                  <span><Badge tone={PRIORITY_TONE[t.priority]}>{humanize(t.priority)}</Badge></span>
                  <span>{t.dueDate ? <Due date={t.dueDate} today={today} done={t.status === "completed"} /> : <span className="text-xs text-c-subtle">No due date</span>}</span>
                  <div className="col-span-2 md:col-span-1">
                    <MyTaskStatus key={`${t.status}-${t.progress}`} id={t.id} title={t.title} status={t.status} progress={t.progress} options={TASK_STATUSES} />
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<ListChecks />} title={q ? "No tasks match your search" : page > 1 ? "No tasks on this page" : filter === "all" ? "No tasks assigned to you" : "No tasks here"} description={q || page > 1 ? undefined : "Tasks appear here once they're assigned to you."} />
          )}
          <Pagination page={page} pageSize={MY_WORK_PAGE} total={data.total} hrefFor={(p) => href({ page: p })} />
        </Card>

        {data.unassigned.total > 0 && (
          <Card>
            <CardHeader title={`Unassigned tasks (${data.unassigned.total})`} description="Open tasks in your projects with nobody assigned or named. View only: ask a lead or admin to assign one to you to update it." />
            <details className="px-5 py-3">
              <summary className="cursor-pointer text-ui font-medium text-c-muted hover:text-c-fg">Show unassigned tasks</summary>
              <ul className="mt-2 divide-y divide-c-divider">
                {data.unassigned.tasks.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-sm">
                    <div className="min-w-0">
                      <Link href={`/crm/tasks/${t.id}`} className="font-medium break-words hover:text-c-accent-text">{t.title}</Link>
                      <span className="block text-xs text-c-muted">{sub(t.projectName, t.client && `Client: ${t.client}`)}</span>
                    </div>
                    <span className="flex items-center gap-3"><Due date={t.dueDate} today={today} done={false} /><StatusBadge status={t.status} /></span>
                  </li>
                ))}
              </ul>
              {data.unassigned.total > data.unassigned.tasks.length && <p className="pt-2 text-xs text-c-muted">Showing the first {data.unassigned.tasks.length} of {data.unassigned.total}.</p>}
            </details>
          </Card>
        )}

        <Card>
          <CardHeader title={`My projects (${data.projects.length})`} />
          {current.length > 0 && <ul className="divide-y divide-c-divider">{current.map(projectRow)}</ul>}
          {!data.projects.length && <EmptyState icon={<FolderKanban />} title="No projects yet" description="Projects appear here once you're added to them." />}
          {past.length > 0 && (
            <details className="border-t border-c-divider" open={!current.length}>
              <summary className="cursor-pointer px-5 py-3 text-ui font-medium text-c-muted hover:text-c-fg">Completed and archived ({past.length})</summary>
              <ul className="divide-y divide-c-divider border-t border-c-divider">{past.map(projectRow)}</ul>
            </details>
          )}
        </Card>
      </div>
    </>
  );
}
