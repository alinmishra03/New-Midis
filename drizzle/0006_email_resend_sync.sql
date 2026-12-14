ALTER TYPE "public"."email_audience" ADD VALUE 'external';--> statement-breakpoint
ALTER TYPE "public"."email_delivery_status" ADD VALUE 'scheduled';--> statement-breakpoint
ALTER TYPE "public"."email_delivery_status" ADD VALUE 'canceled';--> statement-breakpoint
ALTER TYPE "public"."email_event_source" ADD VALUE 'resend_api';--> statement-breakpoint
CREATE TABLE "email_sync_state" (
	"id" text PRIMARY KEY NOT NULL,
	"last_attempt_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error" text,
	"backfill_cursor" text,
	"backfill_complete" boolean DEFAULT false NOT NULL,
	"head_resume_cursor" text,
	"imported_total" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "sender" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "last_event" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "scheduled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "synced_at" timestamp with time zone;