"use client";

import { useState, useSyncExternalStore } from "react";
import { setProgressAction } from "@/app/crm/(app)/tasks/actions";
import { cn } from "@/lib/utils";
import { ActionForm, inputClass, type FormAction } from "./forms";

const never = () => () => {};

/** Changes the status of one of the viewer's own tasks. The server decides whether they may; a refused change goes back to the old status. */
export function MyTaskStatus({ id, title, status, progress, options }: { id: string; title: string; status: string; progress: number; options: { key: string; label: string }[] }) {
  const [value, setValue] = useState(status);
  // Off until the page's scripts run: a choice made earlier would look saved but wouldn't be.
  const ready = useSyncExternalStore(never, () => true, () => false);
  const save: FormAction = async (prev, fd) => {
    try {
      const r = await setProgressAction(prev, fd);
      if (!r?.ok) setValue(status);
      return r;
    } catch {
      setValue(status);
      return { ok: false, message: "The status wasn't saved. Try again.", at: Date.now() };
    }
  };
  return (
    <ActionForm action={save}>
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="progress" value={progress} />
      <select
        name="status"
        value={value}
        disabled={!ready}
        aria-label={`Status of ${title}`}
        onChange={(e) => {
          setValue(e.target.value);
          e.currentTarget.form?.requestSubmit();
        }}
        className={cn(inputClass, "pr-8")}
      >
        {options.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
      </select>
    </ActionForm>
  );
}
