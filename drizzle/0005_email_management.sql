CREATE TYPE "public"."email_audience" AS ENUM('workflow', 'admin', 'test');--> statement-breakpoint
CREATE TYPE "public"."email_delivery_status" AS ENUM('pending', 'accepted', 'delivered', 'delivery_delayed', 'bounced', 'complained', 'failed', 'suppressed');--> statement-breakpoint
CREATE TYPE "public"."email_event_source" AS ENUM('crm', 'resend_webhook');--> statement-breakpoint
CREATE TABLE "admin_notification_categories" (
	"key" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"updated_by_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_notification_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "admin_notification_subscriptions" (
	"recipient_id" uuid NOT NULL,
	"category" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_notification_subscriptions_recipient_id_category_pk" PRIMARY KEY("recipient_id","category")
);
--> statement-breakpoint
CREATE TABLE "email_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"email_id" uuid NOT NULL,
	"type" text NOT NULL,
	"source" "email_event_source" DEFAULT 'crm' NOT NULL,
	"provider_event_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "email_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text DEFAULT 'resend' NOT NULL,
	"provider_message_id" text,
	"category" text NOT NULL,
	"audience" "email_audience" NOT NULL,
	"module" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text,
	"entity_id" text,
	"actor_user_id" uuid,
	"recipient" text NOT NULL,
	"intended_recipient" text,
	"subject" text NOT NULL,
	"status" "email_delivery_status" DEFAULT 'pending' NOT NULL,
	"error_reason" text,
	"error_message" text,
	"http_status" integer,
	"idempotency_key" text,
	"attempts" integer DEFAULT 1 NOT NULL,
	"environment" text NOT NULL,
	"accepted_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"bounced_at" timestamp with time zone,
	"complained_at" timestamp with time zone,
	"first_opened_at" timestamp with time zone,
	"first_clicked_at" timestamp with time zone,
	"open_count" integer DEFAULT 0 NOT NULL,
	"click_count" integer DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "admin_notification_categories" ADD CONSTRAINT "admin_notification_categories_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_notification_recipients" ADD CONSTRAINT "admin_notification_recipients_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_notification_subscriptions" ADD CONSTRAINT "admin_notification_subscriptions_recipient_id_admin_notification_recipients_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."admin_notification_recipients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_events" ADD CONSTRAINT "email_events_email_id_email_messages_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."email_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_notification_recipients_email_uq" ON "admin_notification_recipients" USING btree ("email");--> statement-breakpoint
CREATE INDEX "admin_notification_subscriptions_category_idx" ON "admin_notification_subscriptions" USING btree ("category");--> statement-breakpoint
CREATE INDEX "email_events_email_idx" ON "email_events" USING btree ("email_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_events_provider_event_uq" ON "email_events" USING btree ("provider_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_provider_id_uq" ON "email_messages" USING btree ("provider_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_idempotency_uq" ON "email_messages" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "email_messages_created_idx" ON "email_messages" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "email_messages_status_idx" ON "email_messages" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "email_messages_category_idx" ON "email_messages" USING btree ("category","created_at");--> statement-breakpoint
CREATE INDEX "email_messages_recipient_idx" ON "email_messages" USING btree ("recipient");--> statement-breakpoint
CREATE INDEX "email_messages_entity_idx" ON "email_messages" USING btree ("entity_type","entity_id");