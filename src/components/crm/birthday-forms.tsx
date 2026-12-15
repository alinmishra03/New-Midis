"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { saveBirthdayAction } from "@/app/crm/(app)/birthdays/actions";
import { formatBirthday, formatDate } from "@/crm/lib/time";
import { cn } from "@/lib/utils";
import { ActionForm, Dialog, FormActions, SubmitButton, TextField } from "./forms";
import { buttonClass } from "./ui";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Add or correct one employee's date of birth: enter the date, review it
 * (previous → new), then save. HR and Super Admin only — the page and the
 * action both check.
 */
export function BirthdayDialog({ employee, dateOfBirth, today }: { employee: { id: string; name: string; code: string }; dateOfBirth: string | null; today: string }) {
  const adding = !dateOfBirth;
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(dateOfBirth ?? "");
  const [step, setStep] = useState<"edit" | "review">("edit");
  const [error, setError] = useState<string | null>(null);

  const openDialog = () => {
    setValue(dateOfBirth ?? "");
    setStep("edit");
    setError(null);
    setOpen(true);
  };
  const review = () => {
    if (!ISO.test(value)) return setError("Enter the date of birth.");
    if (value > today) return setError("The date of birth can't be in the future.");
    if (value === dateOfBirth) return setError("That's the date already on record.");
    setError(null);
    setStep("review");
  };

  return (
    <Dialog
      open={open}
      onOpenChange={setOpen}
      size="sm"
      title={adding ? "Add birthday" : "Correct birthday"}
      description={`${employee.name} · ${employee.code}`}
      trigger={() => (
        <button type="button" onClick={openDialog} className={buttonClass(adding ? "secondary" : "ghost", "sm")} aria-label={`${adding ? "Add" : "Edit"} birthday for ${employee.name}`}>
          {adding ? <Plus /> : <Pencil />}
          <span className="hidden sm:inline">{adding ? "Add" : "Edit"}</span>
        </button>
      )}
    >
      <ActionForm action={saveBirthdayAction} onSuccess={() => setOpen(false)} className="space-y-4">
        <input type="hidden" name="employeeId" value={employee.id} />
        <div className={cn("space-y-4", step === "review" && "hidden")}>
          <TextField
            label="Date of birth"
            name="dateOfBirth"
            type="date"
            required
            max={today}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            hint="Shown in lists as day and month only. Ages are never shown."
          />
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
            <dl className="grid grid-cols-2 gap-3 rounded-lg border border-c-divider bg-c-surface-2 p-3 text-sm">
              <div>
                <dt className="text-xs text-c-subtle">On record</dt>
                <dd className="mt-0.5 text-c-muted">{dateOfBirth ? formatDate(dateOfBirth) : "Not set"}</dd>
              </div>
              <div>
                <dt className="text-xs text-c-subtle">After saving</dt>
                <dd className="mt-0.5 font-medium text-c-fg">{formatDate(value)}</dd>
                <dd className="text-xs text-c-muted">Birthday: {formatBirthday(value)}</dd>
              </div>
            </dl>
            <p className="text-xs text-c-subtle">The change is recorded in the audit log, and the employee sees a notification in the portal.</p>
            <FormActions>
              <button type="button" onClick={() => setStep("edit")} className={buttonClass("secondary")}>
                Back
              </button>
              <SubmitButton pendingLabel="Saving…">{adding ? "Add birthday" : "Save correction"}</SubmitButton>
            </FormActions>
          </div>
        )}
      </ActionForm>
    </Dialog>
  );
}
