"use client";

import { ArrowRight, Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { saveBreakAction } from "@/app/crm/(app)/break-timings/actions";
import { formatClock, formatMinutes, minutesFromHHMM } from "@/crm/lib/time";
import { cn } from "@/lib/utils";
import { ActionForm, CheckboxField, Dialog, FormActions, SelectField, SubmitButton, TextField } from "./forms";
import { buttonClass } from "./ui";

export const BREAK_TYPE_OPTIONS = [
  { value: "lunch", label: "Lunch break" },
  { value: "tea", label: "Tea break" },
  { value: "short", label: "Short break" },
  { value: "other", label: "Other" },
];
const typeLabel = (v: string) => BREAK_TYPE_OPTIONS.find((o) => o.value === v)?.label ?? v;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX = 720;

export type BreakValues = {
  id: string;
  breakType: string;
  label: string | null;
  startTime: string;
  endTime: string;
  effectiveFrom: string | null;
  isActive: boolean;
  /** updatedAt (ISO) when the page was rendered: a newer save elsewhere is refused instead of overwritten. */
  version: string;
};

type Draft = { breakType: string; label: string; startTime: string; endTime: string; effectiveFrom: string; isActive: boolean };

function duration(start: string, end: string): number | null {
  if (!HHMM.test(start) || !HHMM.test(end)) return null;
  return (minutesFromHHMM(end) - minutesFromHHMM(start) + 1440) % 1440;
}

function problem(d: Draft): string | null {
  if (!HHMM.test(d.startTime)) return "Enter a start time.";
  if (!HHMM.test(d.endTime)) return "Enter an end time.";
  const m = duration(d.startTime, d.endTime)!;
  if (m === 0) return "The end time must differ from the start time.";
  if (m > MAX) return `A break can be at most ${MAX / 60} hours.`;
  return null;
}

const summary = (d: { breakType: string; label: string | null; startTime: string; endTime: string; effectiveFrom: string | null; isActive: boolean }) => {
  const m = duration(d.startTime, d.endTime);
  return {
    type: `${typeLabel(d.breakType)}${d.label ? ` · ${d.label}` : ""}`,
    time: `${formatClock(d.startTime)} – ${formatClock(d.endTime)}${m ? ` (${formatMinutes(m)})` : ""}`,
    from: d.effectiveFrom || "No start date",
    status: d.isActive ? "Active" : "Inactive",
  };
};

/**
 * Add or edit one break period. Two steps: the details, then a review of
 * what will be saved (before → after when editing), then Save. Super Admin
 * only — the page that renders it, and the action it calls, both check.
 */
export function BreakDialog({ employee, initial }: { employee: { id: string; name: string; code: string }; initial?: BreakValues }) {
  const editing = !!initial;
  const fresh: Draft = initial
    ? { breakType: initial.breakType, label: initial.label ?? "", startTime: initial.startTime, endTime: initial.endTime, effectiveFrom: initial.effectiveFrom ?? "", isActive: initial.isActive }
    : { breakType: "lunch", label: "", startTime: "", endTime: "", effectiveFrom: "", isActive: true };
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>(fresh);
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const mins = duration(draft.startTime, draft.endTime);

  const openDialog = () => {
    setDraft(fresh);
    setStep("edit");
    setError(null);
    setOpen(true);
  };
  const review = () => {
    const p = problem(draft);
    setError(p);
    if (!p) setStep("review");
  };
  const after = summary({ ...draft, label: draft.label.trim() || null, effectiveFrom: draft.effectiveFrom || null });
  const before = initial ? summary(initial) : null;

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      title={editing ? "Edit break" : "Add break"}
      description={`${employee.name} · ${employee.code}`}
      trigger={() =>
        editing ? (
          <button type="button" onClick={openDialog} className={buttonClass("ghost", "icon")} aria-label={`Edit ${typeLabel(initial!.breakType)} for ${employee.name}`}>
            <Pencil />
          </button>
        ) : (
          <button type="button" onClick={openDialog} className={buttonClass("secondary", "sm")}>
            <Plus /> Add break
          </button>
        )
      }
    >
      <ActionForm action={saveBreakAction} onSuccess={() => setOpen(false)} className="space-y-4">
        <input type="hidden" name="employeeId" value={employee.id} />
        {initial && <input type="hidden" name="id" value={initial.id} />}
        {initial && <input type="hidden" name="version" value={initial.version} />}
        {/* The fields stay in the form during review (hidden), so what is reviewed is exactly what is sent. */}
        <div className={cn("space-y-4", step === "review" && "hidden")}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <SelectField label="Break type" name="breakType" required options={BREAK_TYPE_OPTIONS} value={draft.breakType} onChange={(e) => set("breakType", e.target.value)} />
            <TextField label="Name (optional)" name="label" maxLength={60} placeholder="e.g. Evening tea" value={draft.label} onChange={(e) => set("label", e.target.value)} />
            <TextField label="Start time" name="startTime" type="time" required value={draft.startTime} onChange={(e) => set("startTime", e.target.value)} />
            <TextField label="End time" name="endTime" type="time" required value={draft.endTime} onChange={(e) => set("endTime", e.target.value)} hint="A break that ends after midnight is allowed (night shifts)." />
            <TextField label="Effective from (optional)" name="effectiveFrom" type="date" value={draft.effectiveFrom} onChange={(e) => set("effectiveFrom", e.target.value)} hint="Leave empty if it applies now." />
            <div className="min-w-0">
              <p className="mb-1.5 text-ui font-medium text-c-fg">Duration</p>
              <p className="tabular flex h-9 items-center rounded-lg border border-dashed border-c-border px-3 text-sm text-c-muted" aria-live="polite">
                {mins ? formatMinutes(mins) : "Calculated from the times"}
              </p>
            </div>
          </div>
          <CheckboxField name="isActive" label="Active" hint="Inactive breaks stay on record but are not part of the current schedule." checked={draft.isActive} onChange={(e) => set("isActive", e.target.checked)} />
          {error && (
            <p role="alert" className="text-sm text-c-danger">
              {error}
            </p>
          )}
          <FormActions>
            <button type="button" onClick={() => setOpen(false)} className={buttonClass("secondary")}>
              Cancel
            </button>
            <button type="button" onClick={review} className={buttonClass("primary")}>
              Review
            </button>
          </FormActions>
        </div>

        {step === "review" && (
          <div className="space-y-4">
            <p className="text-ui text-c-muted">{editing ? "Check the change before saving. It is recorded in the audit log." : "Check the new break before saving. It is recorded in the audit log."}</p>
            <div className={cn("grid gap-3", before && "sm:grid-cols-[1fr_auto_1fr] sm:items-center")}>
              {before && <SummaryBox title="Current" s={before} muted />}
              {before && <ArrowRight aria-hidden className="mx-auto hidden size-4 text-c-subtle sm:block" />}
              <SummaryBox title={before ? "After saving" : "New break"} s={after} />
            </div>
            <p className="text-xs text-c-subtle">Attendance, working hours and shift timings are not changed by this.</p>
            <FormActions>
              <button type="button" onClick={() => setStep("edit")} className={buttonClass("secondary")}>
                Back
              </button>
              <SubmitButton pendingLabel="Saving…">{editing ? "Save changes" : "Add break"}</SubmitButton>
            </FormActions>
          </div>
        )}
      </ActionForm>
    </Dialog>
  );
}

function SummaryBox({ title, s, muted }: { title: string; s: ReturnType<typeof summary>; muted?: boolean }) {
  return (
    <div className={cn("rounded-lg border p-3 text-sm", muted ? "border-c-divider bg-c-surface-2 text-c-muted" : "border-c-accent/40 bg-c-accent-soft/40")}>
      <p className="mb-2 text-xs font-medium tracking-wide text-c-subtle uppercase">{title}</p>
      <div className="space-y-1">
        <div className="font-medium text-c-fg">{s.type}</div>
        <div className="tabular">{s.time}</div>
        <div className="text-xs">From: {s.from} · {s.status}</div>
      </div>
    </div>
  );
}
