"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { saveHolidayAction } from "@/app/crm/(app)/holidays/actions";
import { ALL_LOCATIONS, DEFAULT_OFFICE_LOCATION, HOLIDAY_CATEGORIES, HOLIDAY_CATEGORY_LABEL, type HolidayCategory } from "@/crm/lib/holiday-calendar";
import { ActionForm, CheckboxField, Dialog, FormActions, SelectField, SubmitButton, TextAreaField, TextField } from "./forms";
import { buttonClass } from "./ui";

export type HolidayFormValues = {
  id: string;
  name: string;
  date: string;
  type: "public" | "optional";
  category: HolidayCategory;
  location: string;
  description: string | null;
  source: string | null;
  dateTentative: boolean;
  isActive: boolean;
};

/** Add a holiday, or edit one when `holiday` is given. The server re-checks permission and every field. */
export function HolidayDialog({ holiday, defaultDate, locations }: { holiday?: HolidayFormValues; defaultDate?: string; locations: string[] }) {
  const [type, setType] = useState<"public" | "optional">(holiday?.type ?? "public");
  const [category, setCategory] = useState<HolidayCategory>(holiday?.category ?? "company");
  const places = [...new Set([ALL_LOCATIONS, DEFAULT_OFFICE_LOCATION, ...locations])];
  return (
    <Dialog
      title={holiday ? "Edit holiday" : "Add a holiday"}
      description="Mandatory holidays are days off for everyone and are left out of attendance, leave counts and payroll working days. Optional holidays change nothing unless an employee takes one as leave."
      trigger={(open) =>
        holiday ? (
          <button type="button" onClick={open} className={buttonClass("ghost", "icon")} aria-label={`Edit ${holiday.name}`}>
            <Pencil />
          </button>
        ) : (
          <button type="button" onClick={open} className={buttonClass("primary")}>
            <Plus /> Add holiday
          </button>
        )
      }
    >
      {(close) => (
        <ActionForm action={saveHolidayAction} onSuccess={close} className="space-y-4">
          {holiday && <input type="hidden" name="id" value={holiday.id} />}
          <TextField label="Holiday name" name="name" defaultValue={holiday?.name} maxLength={120} required />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField label="Date" name="date" type="date" defaultValue={holiday?.date ?? defaultDate} required />
            <SelectField
              label="Status"
              name="type"
              value={type}
              onChange={(e) => {
                const v = e.target.value === "optional" ? "optional" : "public";
                setType(v);
                if (v === "public" && category === "optional") setCategory("company");
              }}
              options={[
                { value: "public", label: "Mandatory (day off for all)" },
                { value: "optional", label: "Optional (restricted holiday)" },
              ]}
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectField
              label="Category"
              name="category"
              value={category}
              onChange={(e) => {
                const v = e.target.value as HolidayCategory;
                setCategory(v);
                if (v === "optional") setType("optional");
              }}
              options={HOLIDAY_CATEGORIES.map((c) => ({ value: c, label: HOLIDAY_CATEGORY_LABEL[c] }))}
            />
            <TextField label="Applies to" name="location" list="holiday-locations" defaultValue={holiday?.location ?? DEFAULT_OFFICE_LOCATION} maxLength={80} hint="An office location, or “All locations”." />
            <datalist id="holiday-locations">
              {places.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>
          <TextAreaField label="Description" name="description" rows={2} defaultValue={holiday?.description ?? ""} maxLength={500} />
          <TextField label="Source of the date" name="source" defaultValue={holiday?.source ?? ""} maxLength={300} hint="The notification or reference the date was taken from." />
          <CheckboxField label="Date is tentative" name="dateTentative" defaultChecked={holiday?.dateTentative ?? false} hint="For dates that depend on the sighting of the moon or are not yet confirmed." />
          <CheckboxField label="Active" name="isActive" defaultChecked={holiday?.isActive ?? true} hint="Inactive holidays are hidden from employees and ignored in every calculation." />
          <FormActions>
            <SubmitButton>{holiday ? "Save changes" : "Add holiday"}</SubmitButton>
          </FormActions>
        </ActionForm>
      )}
    </Dialog>
  );
}
