"use client";

import { useState } from "react";
import { Coffee, Pencil, Timer } from "lucide-react";
import { hrSetAttendanceAction, requestBreakCorrectionAction, requestCorrectionAction } from "@/app/crm/(app)/attendance/actions";
import { ActionForm, FormActions, Dialog, SubmitButton, TextAreaField, TextField } from "./forms";
import { buttonClass } from "./ui";

export function CorrectionDialog({ today, defaultDate }: { today: string; defaultDate?: string }) {
  return (
    <Dialog
      size="sm"
      title="Request an attendance correction"
      description="For a missed check-in or check-out, or wrong times. Your manager or HR reviews it; your record isn't changed until it's approved."
      trigger={(open) => (
        <button type="button" onClick={open} className={buttonClass("secondary")}>
          <Timer /> Request correction
        </button>
      )}
    >
      {(close) => (
        <ActionForm action={requestCorrectionAction} onSuccess={close} className="space-y-4">
          <TextField label="Date" name="date" type="date" max={today} defaultValue={defaultDate ?? today} required />
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Correct check-in" name="checkIn" type="time" hint="Leave blank to keep" />
            <TextField label="Correct check-out" name="checkOut" type="time" hint="Leave blank to keep" />
          </div>
          <TextAreaField label="Reason" name="reason" rows={3} required placeholder="e.g. Forgot to check out after the client call." />
          <FormActions>
            <SubmitButton pendingLabel="Sending…">Send request</SubmitButton>
          </FormActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

const toMinutes = (t: string) => {
  const m = /^(\d{2}):(\d{2})$/.exec(t);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const duration = (mins: number) => (mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`);

/**
 * Employee: ask for one of their own breaks to be corrected. Shows the break as
 * recorded and the duration the new times would give before anything is sent;
 * the server checks the times again and nothing changes until a reviewer approves.
 */
export function BreakCorrectionDialog({
  breakId,
  dateLabel,
  start,
  end,
  recordedMinutes,
  overnight,
}: {
  breakId: string;
  dateLabel: string;
  /** Recorded start and end as "HH:MM" in the company timezone; end is null for a break that was never ended. */
  start: string;
  end: string | null;
  recordedMinutes: number;
  /** The day's session runs past midnight, so an earlier clock time can be the next day. */
  overnight: boolean;
}) {
  const [startTime, setStartTime] = useState(start);
  const [endTime, setEndTime] = useState("");
  const from = toMinutes(startTime || start);
  const to = toMinutes(endTime);
  let proposed: number | null = null;
  let problem: string | null = null;
  if (from !== null && to !== null) {
    proposed = to - from;
    if (proposed <= 0 && overnight) proposed += 1440;
    if (proposed <= 0) {
      proposed = null;
      problem = "The end time must be after the start time.";
    }
  }
  return (
    <Dialog
      size="sm"
      title="Request a break correction"
      description="For a break you forgot to end, or one recorded with the wrong times. Your manager or HR reviews it; nothing changes until it's approved."
      trigger={(open) => (
        <button type="button" onClick={open} className={buttonClass("secondary", "sm")}>
          <Coffee /> Request break correction
        </button>
      )}
    >
      {(close) => (
        <ActionForm action={requestBreakCorrectionAction} onSuccess={close} className="space-y-4">
          <input type="hidden" name="breakId" value={breakId} />
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-lg border border-c-border bg-c-surface-2 p-3 text-sm">
            <div className="col-span-2">
              <dt className="text-xs text-c-subtle">Date</dt>
              <dd className="font-medium">{dateLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-c-subtle">Recorded start</dt>
              <dd className="tabular font-medium">{start}</dd>
            </div>
            <div>
              <dt className="text-xs text-c-subtle">Recorded end</dt>
              <dd className="tabular font-medium">{end ?? "Not ended"}</dd>
            </div>
            <div className="col-span-2">
              <dt className="text-xs text-c-subtle">Recorded duration</dt>
              <dd className="tabular font-medium">
                {duration(recordedMinutes)}
                {!end && " so far"}
              </dd>
            </div>
          </dl>
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Actual start" name="startTime" type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} hint="Change only if it's wrong" />
            <TextField label="Actual end" name="endTime" type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} required />
          </div>
          <p role="status" className={problem ? "text-sm text-c-danger" : "text-sm text-c-muted"}>
            {problem ??
              (proposed !== null ? (
                <>
                  Proposed duration: <strong className="tabular text-c-fg">{duration(proposed)}</strong> (recorded: {duration(recordedMinutes)})
                </>
              ) : (
                "Enter the actual end time to see the proposed duration."
              ))}
          </p>
          <TextAreaField label="Reason" name="reason" rows={3} required placeholder="e.g. Forgot to end break." />
          <FormActions>
            <SubmitButton pendingLabel="Sending…" disabled={!!problem}>
              Send request
            </SubmitButton>
          </FormActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

/** HR-only: set a day's times directly. */
export function HrEditDialog({ employeeId, name, date, checkIn, checkOut }: { employeeId: string; name: string; date: string; checkIn: string; checkOut: string }) {
  return (
    <Dialog
      size="sm"
      title={`Edit attendance — ${name}`}
      description="The change is applied immediately, recorded as an approved correction with the previous times, and the employee is notified."
      trigger={(open) => (
        <button type="button" onClick={open} className={buttonClass("ghost", "icon")} aria-label={`Edit attendance for ${name}`}>
          <Pencil />
        </button>
      )}
    >
      {(close) => (
        <ActionForm action={hrSetAttendanceAction} onSuccess={close} className="space-y-4">
          <input type="hidden" name="employeeId" value={employeeId} />
          <input type="hidden" name="date" value={date} />
          <div className="grid grid-cols-2 gap-3">
            <TextField label="Check-in" name="checkIn" type="time" defaultValue={checkIn} />
            <TextField label="Check-out" name="checkOut" type="time" defaultValue={checkOut} />
          </div>
          <TextAreaField label="Reason" name="reason" rows={2} required />
          <FormActions>
            <SubmitButton>Save</SubmitButton>
          </FormActions>
        </ActionForm>
      )}
    </Dialog>
  );
}
