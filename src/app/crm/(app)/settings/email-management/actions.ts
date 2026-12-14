"use server";

import { z } from "zod";
import { revalidatePath } from "next/cache";
import { AppError, ok, parseForm, runAction, zCheckbox, zId, type ActionState } from "@/crm/lib/actions";
import { syncResendEmails } from "@/crm/services/email-sync";
import { addRecipient, removeRecipient, setCategoryEnabled, updateRecipient } from "@/crm/services/email-management";

/**
 * Admin notification settings. Super Admin only: each service function checks
 * the viewer's role before touching anything (crm/services/email-management.ts),
 * so calling these actions directly as another role changes nothing.
 */

const name = z.string().trim().max(100).optional().transform((v) => v || null);
const categories = z.array(z.string().max(40)).max(20).optional().transform((v) => v ?? []);

export async function addRecipientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const input = parseForm(z.object({ email: z.string({ error: "Enter an email address." }).trim().min(3, "Enter an email address.").max(254), name, categories }), fd);
    await addRecipient(viewer, input);
    return ok("Notification address added.");
  });
}

export async function updateRecipientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const input = parseForm(z.object({ id: zId, email: z.string().trim().min(3, "Enter an email address.").max(254).optional(), name, isActive: zCheckbox, categories }), fd);
    await updateRecipient(viewer, input.id, input);
    return ok("Notification address updated.");
  });
}

export async function removeRecipientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    await removeRecipient(viewer, zId.parse(fd.get("id")));
    return ok("Notification address removed.");
  });
}

export async function setCategoryEnabledAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  return runAction(async (viewer) => {
    const input = parseForm(z.object({ key: z.string().max(40), enabled: z.enum(["true", "false"]) }), fd);
    await setCategoryEnabled(viewer, input.key, input.enabled === "true");
    return ok(input.enabled === "true" ? "Category enabled." : "Category disabled.");
  });
}

/** Reads the account's sent emails from Resend into the activity log. Super Admin only (checked in the service). Read-only at Resend. */
export async function syncResendAction(_prev: ActionState, _fd: FormData): Promise<ActionState> {
  void _prev;
  void _fd;
  return runAction(async (viewer) => {
    const result = await syncResendEmails(viewer);
    revalidatePath("/crm/settings/email-management");
    if (!result.ok) throw new AppError(result.message);
    return ok(result.message);
  });
}
