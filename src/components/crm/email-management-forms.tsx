"use client";

import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { addRecipientAction, removeRecipientAction, setCategoryEnabledAction, syncResendAction, updateRecipientAction } from "@/app/crm/(app)/settings/email-management/actions";
import { ActionForm, CheckboxField, ConfirmAction, Dialog, FormActions, SubmitButton, TextField } from "./forms";
import { buttonClass } from "./ui";

type CategoryOption = { key: string; label: string };
export type RecipientValues = { id: string; email: string; name: string | null; isActive: boolean; categories: string[] };

function CategoryChecklist({ options, selected }: { options: CategoryOption[]; selected: string[] }) {
  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium text-c-fg">Notify this address about</legend>
      <div className="grid grid-cols-1 gap-2">
        {options.map((c) => (
          <CheckboxField key={c.key} name="categories[]" value={c.key} label={c.label} defaultChecked={selected.includes(c.key)} />
        ))}
      </div>
    </fieldset>
  );
}

/** Add an address, or edit an existing one's address, label, categories and active state. */
export function RecipientDialog({ categories, values }: { categories: CategoryOption[]; values?: RecipientValues }) {
  return (
    <Dialog
      title={values ? "Edit notification address" : "Add notification address"}
      description={values ? values.email : "Admin notifications are sent to this address for the categories you tick. It doesn't need a CRM account."}
      trigger={(open) =>
        values ? (
          <button type="button" onClick={open} className={buttonClass("ghost", "icon")} aria-label={`Edit ${values.email}`}>
            <Pencil />
          </button>
        ) : (
          <button type="button" onClick={open} className={buttonClass("primary")}>
            <Plus /> Add address
          </button>
        )
      }
    >
      {(close) => (
        <ActionForm action={values ? updateRecipientAction : addRecipientAction} onSuccess={close} className="space-y-4">
          {values && <input type="hidden" name="id" value={values.id} />}
          <TextField label="Email address" name="email" type="email" required autoComplete="off" placeholder="name@company.com" defaultValue={values?.email ?? ""} />
          <TextField label="Label" name="name" defaultValue={values?.name ?? ""} hint="Optional, e.g. “HR shared mailbox”." maxLength={100} />
          <CategoryChecklist options={categories} selected={values?.categories ?? []} />
          {values && <CheckboxField name="isActive" label="Active" hint="Untick to pause every notification to this address without removing it." defaultChecked={values.isActive} />}
          <FormActions>
            <button type="button" onClick={close} className={buttonClass("secondary")}>
              Cancel
            </button>
            <SubmitButton>{values ? "Save changes" : "Add address"}</SubmitButton>
          </FormActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

export function RemoveRecipientButton({ id, email }: { id: string; email: string }) {
  return (
    <ConfirmAction
      action={removeRecipientAction}
      fields={{ id }}
      label={<span className="sr-only">Remove {email}</span>}
      ariaLabel={`Remove ${email}`}
      icon={<Trash2 />}
      variant="ghost"
      size="icon"
      title="Remove this address?"
      description={`${email} will stop receiving every admin notification. Emails already sent stay in the activity log.`}
      confirmLabel="Remove"
      confirmVariant="danger"
    />
  );
}

export function CategoryToggle({ categoryKey, label, enabled }: { categoryKey: string; label: string; enabled: boolean }) {
  return (
    <ActionForm action={setCategoryEnabledAction}>
      <input type="hidden" name="key" value={categoryKey} />
      <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
      <SubmitButton variant="secondary" size="sm" aria-label={`${enabled ? "Disable" : "Enable"} ${label}`}>
        {enabled ? "Disable" : "Enable"}
      </SubmitButton>
    </ActionForm>
  );
}

/** Reads the latest emails and statuses from Resend. The button shows its own progress and the result. */
export function SyncResendButton() {
  return (
    <ActionForm action={syncResendAction}>
      <SubmitButton variant="secondary" size="sm">
        <RefreshCw /> Refresh from Resend
      </SubmitButton>
    </ActionForm>
  );
}
