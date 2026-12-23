CREATE TABLE "attendance_break_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"attendance_id" uuid NOT NULL,
	"break_id" uuid NOT NULL,
	"work_date" date NOT NULL,
	"original_start_at" timestamp with time zone NOT NULL,
	"original_end_at" timestamp with time zone,
	"requested_start_at" timestamp with time zone,
	"requested_end_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"status" "request_status" DEFAULT 'pending' NOT NULL,
	"requested_by_id" uuid,
	"reviewer_id" uuid,
	"review_comment" text,
	"reviewed_at" timestamp with time zone,
	"previous_values" jsonb,
	"applied_values" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_break_corrections_end_after_start" CHECK ("attendance_break_corrections"."requested_start_at" is null or "attendance_break_corrections"."requested_end_at" > "attendance_break_corrections"."requested_start_at")
);
--> statement-breakpoint
ALTER TABLE "attendance_break_corrections" ADD CONSTRAINT "attendance_break_corrections_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_break_corrections" ADD CONSTRAINT "attendance_break_corrections_attendance_id_attendance_records_id_fk" FOREIGN KEY ("attendance_id") REFERENCES "public"."attendance_records"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_break_corrections" ADD CONSTRAINT "attendance_break_corrections_break_id_attendance_breaks_id_fk" FOREIGN KEY ("break_id") REFERENCES "public"."attendance_breaks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_break_corrections" ADD CONSTRAINT "attendance_break_corrections_requested_by_id_users_id_fk" FOREIGN KEY ("requested_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_break_corrections" ADD CONSTRAINT "attendance_break_corrections_reviewer_id_users_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_break_corrections_employee_idx" ON "attendance_break_corrections" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "attendance_break_corrections_status_idx" ON "attendance_break_corrections" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_break_corrections_one_pending_uq" ON "attendance_break_corrections" USING btree ("break_id") WHERE "attendance_break_corrections"."status" = 'pending';