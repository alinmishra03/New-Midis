CREATE TYPE "public"."birthday_email_status" AS ENUM('pending', 'sending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."break_type" AS ENUM('lunch', 'tea', 'short', 'other');--> statement-breakpoint
CREATE TABLE "employee_birthday_greetings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"birthday_year" smallint NOT NULL,
	"celebrated_on" date NOT NULL,
	"popup_first_shown_at" timestamp with time zone,
	"popup_dismissed_at" timestamp with time zone,
	"email_status" "birthday_email_status" DEFAULT 'pending' NOT NULL,
	"email_attempts" smallint DEFAULT 0 NOT NULL,
	"email_claimed_at" timestamp with time zone,
	"email_sent_at" timestamp with time zone,
	"email_last_error" text,
	"email_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "employee_break_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"break_type" "break_type" NOT NULL,
	"label" text,
	"start_time" text NOT NULL,
	"end_time" text NOT NULL,
	"duration_minutes" smallint NOT NULL,
	"effective_from" date,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_by_id" uuid,
	"updated_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_break_schedules_start_format" CHECK ("employee_break_schedules"."start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "employee_break_schedules_end_format" CHECK ("employee_break_schedules"."end_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
	CONSTRAINT "employee_break_schedules_not_empty" CHECK ("employee_break_schedules"."start_time" <> "employee_break_schedules"."end_time"),
	CONSTRAINT "employee_break_schedules_duration" CHECK ("employee_break_schedules"."duration_minutes" between 1 and 720)
);
--> statement-breakpoint
ALTER TABLE "employee_birthday_greetings" ADD CONSTRAINT "employee_birthday_greetings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_birthday_greetings" ADD CONSTRAINT "employee_birthday_greetings_email_message_id_email_messages_id_fk" FOREIGN KEY ("email_message_id") REFERENCES "public"."email_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_break_schedules" ADD CONSTRAINT "employee_break_schedules_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_break_schedules" ADD CONSTRAINT "employee_break_schedules_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_break_schedules" ADD CONSTRAINT "employee_break_schedules_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_birthday_greetings_employee_year_uq" ON "employee_birthday_greetings" USING btree ("employee_id","birthday_year");--> statement-breakpoint
CREATE INDEX "employee_birthday_greetings_celebrated_idx" ON "employee_birthday_greetings" USING btree ("celebrated_on");--> statement-breakpoint
CREATE INDEX "employee_break_schedules_employee_idx" ON "employee_break_schedules" USING btree ("employee_id");