"use client";

import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { saveHolidayAction } from "@/app/crm/(app)/holidays/actions";
import {
  ALL_LOCATIONS,
  classificationType,
  COMPANY_SECTOR,
  DEFAULT_OFFICE_LOCATION,
  HOLIDAY_CATEGORIES,
  HOLIDAY_CATEGORY_LABEL,
  HOLIDAY_CLASSIFICATIONS,
  HOLIDAY_CLASSIFICATION_HINT,
  HOLIDAY_CLASSIFICATION_LABEL,
  HOLIDAY_SECTORS,
  type HolidayCategory,
  type HolidayClassification,
} from "@/crm/lib/holiday-calendar";
import { ActionForm, CheckboxField, Dialog, FormActions, SelectField, SubmitButton, TextAreaField, TextField } from "./forms";
import { buttonClass } from "./ui";

export type HolidayFormValues = {
  id: string;
  name: string;
  date: string;
  classification: HolidayClassification;
  category: HolidayCategory;
  location: string;
  sector: string;
  description: string | null;
  sourceAuthority: string | null;
  source: string | null;
  dateTentative: boolean;
  isActive: boolean;
};

/** Add a holiday, or edit one when `holiday` is given. The server re-checks permission and every field. */
export function HolidayDialog({ holiday, defaultDate, locations }: { holiday?: HolidayFormValues; defaultDate?: string; locations: string[] }) {
  const [classification, setClassification] = useState<HolidayClassification>(holiday?.classification ?? "mandatory_company");
  const [category, setCategory] = useState<HolidayCategory>(holiday?.category ?? "company");
  const places = [...new Set([ALL_LOCATIONS, DEFAULT_OFFICE_LOCATION, ...locations])];
  return (
    <Dialog
      title={holiday ? "Edit holiday" : "Add a holiday"}
      description="Only a Mandatory Company Holiday or a Company Special Holiday is a day off: those are left out of attendance, leave counts and payroll working days. Every other kind is shown for information and changes nothing."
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
              label="Holiday type"
              name="classification"
              value={classification}
              hint={HOLIDAY_CLASSIFICATION_HINT[classification]}
              onChange={(e) => {
                const v = e.target.value as HolidayClassification;
                setClassification(v);
                if (classificationType(v) === "public" && category === "optional") setCategory("company");
              }}
              options={HOLIDAY_CLASSIFICATIONS.map((c) => ({ value: c, label: HOLIDAY_CLASSIFICATION_LABEL[c] }))}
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
                if (v === "optional" && classificationType(classification) === "public") setClassification("optional_company");
              }}
              options={HOLIDAY_CATEGORIES.map((c) => ({ value: c, label: HOLIDAY_CATEGORY_LABEL[c] }))}
            />
            <TextField label="Applicable location" name="location" list="holiday-locations" defaultValue={holiday?.location ?? DEFAULT_OFFICE_LOCATION} maxLength={80} hint="An office location, or “All locations”." />
            <datalist id="holiday-locations">
              {places.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>
          <TextField label="Applicable sector" name="sector" list="holiday-sectors" defaultValue={holiday?.sector ?? COMPANY_SECTOR} maxLength={80} hint="Who observes it: the company, government offices or banks." />
          <datalist id="holiday-sectors">
            {HOLIDAY_SECTORS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <TextAreaField label="Description" name="description" rows={2} defaultValue={holiday?.description ?? ""} maxLength={600} />
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField label="Source authority" name="sourceAuthority" defaultValue={holiday?.sourceAuthority ?? ""} maxLength={200} hint="Who declared it, e.g. Midis HR or Government of Punjab." />
            <TextField label="Source reference" name="source" defaultValue={holiday?.source ?? ""} maxLength={600} hint="The notification, circular or policy it comes from." />
          </div>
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
