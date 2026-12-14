import { EMAIL_STATUS_LABEL, isEmailStatus } from "@/crm/lib/email-categories";
import { Badge, type Tone } from "./ui";

const TONE: Record<string, Tone> = {
  pending: "warning",
  // Accepted is deliberately not green: Resend took the message, delivery is unconfirmed.
  accepted: "info",
  delivered: "success",
  delivery_delayed: "warning",
  bounced: "danger",
  complained: "danger",
  failed: "danger",
  suppressed: "danger",
  scheduled: "neutral",
  canceled: "neutral",
};

export function EmailStatusBadge({ status }: { status: string }) {
  return (
    <Badge tone={TONE[status] ?? "neutral"} dot>
      {isEmailStatus(status) ? EMAIL_STATUS_LABEL[status] : status}
    </Badge>
  );
}
