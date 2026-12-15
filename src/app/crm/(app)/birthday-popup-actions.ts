"use server";

import { z } from "zod";
import { getViewer } from "@/crm/auth/dal";
import { getBirthdayGreeting, recordBirthdayPopup } from "@/crm/services/birthdays";

/**
 * The birthday greeting's server side. Only ever about the signed-in
 * employee's own greeting: there is no way to name another employee, and the
 * service re-checks that today is really the viewer's birthday.
 *
 * - "check": should the greeting still be on screen? (another tab or device may have dismissed it)
 * - "shown": first display recorded (kept once, across tabs and devices)
 * - "dismissed": closed for this year's birthday, on every device
 */
export async function birthdayPopupAction(event: "check" | "shown" | "dismissed"): Promise<{ show: boolean }> {
  const viewer = await getViewer();
  const parsed = z.enum(["check", "shown", "dismissed"]).safeParse(event);
  if (!viewer || !parsed.success) return { show: false };
  try {
    if (parsed.data === "check") return { show: !!(await getBirthdayGreeting(viewer)) };
    return await recordBirthdayPopup(viewer, parsed.data);
  } catch (e) {
    console.error("[birthday popup]", e instanceof Error ? e.name : "error");
    // Fail closed for "check" (no greeting rather than a broken page); keep showing after "shown".
    return { show: parsed.data === "shown" };
  }
}
