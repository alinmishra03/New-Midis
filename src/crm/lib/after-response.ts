import "server-only";
import { after } from "next/server";

/**
 * Runs an email job after the response has been sent, so the user's action
 * never waits on (or fails because of) Resend. Never throws into the caller.
 */
export function sendAfterResponse(label: string, job: () => Promise<unknown>) {
  const run = async () => {
    try {
      await job();
    } catch (e) {
      console.error(`[crm email] ${label} failed: ${e instanceof Error ? e.name : "error"}`);
    }
  };
  try {
    after(run);
  } catch {
    // Outside a request scope (scripts/tests): run detached.
    void run();
  }
}
