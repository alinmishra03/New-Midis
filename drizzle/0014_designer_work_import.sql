CREATE TABLE "design_sheet_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"alias" text NOT NULL,
	"mode" text NOT NULL,
	"employee_id" uuid,
	"project_id" uuid,
	"project_name" text,
	"created_by_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "design_sheet_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_ref" text NOT NULL,
	"content_hash" text NOT NULL,
	"source" jsonb NOT NULL,
	"decision" jsonb,
	"task_key" text,
	"task_id" uuid,
	"comment_id" uuid,
	"applied_body" text,
	"imported_at" timestamp with time zone,
	"decided_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "design_sheet_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"upload_id" uuid,
	"file_name" text NOT NULL,
	"plan_hash" text,
	"plan" jsonb,
	"counts" jsonb,
	"error" text,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "design_sheet_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state" text DEFAULT 'current' NOT NULL,
	"file_name" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"sheets" jsonb NOT NULL,
	"blob_key" text NOT NULL,
	"uploaded_by_id" uuid,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "design_sheet_aliases" ADD CONSTRAINT "design_sheet_aliases_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_aliases" ADD CONSTRAINT "design_sheet_aliases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_aliases" ADD CONSTRAINT "design_sheet_aliases_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_records" ADD CONSTRAINT "design_sheet_records_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_records" ADD CONSTRAINT "design_sheet_records_comment_id_task_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."task_comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_records" ADD CONSTRAINT "design_sheet_records_decided_by_id_users_id_fk" FOREIGN KEY ("decided_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_runs" ADD CONSTRAINT "design_sheet_runs_upload_id_design_sheet_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."design_sheet_uploads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_runs" ADD CONSTRAINT "design_sheet_runs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "design_sheet_uploads" ADD CONSTRAINT "design_sheet_uploads_uploaded_by_id_users_id_fk" FOREIGN KEY ("uploaded_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "design_sheet_aliases_uq" ON "design_sheet_aliases" USING btree ("kind","alias");--> statement-breakpoint
CREATE UNIQUE INDEX "design_sheet_records_ref_uq" ON "design_sheet_records" USING btree ("source_ref");--> statement-breakpoint
CREATE INDEX "design_sheet_records_task_idx" ON "design_sheet_records" USING btree ("task_key");--> statement-breakpoint
CREATE INDEX "design_sheet_runs_created_idx" ON "design_sheet_runs" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "design_sheet_uploads_current_uq" ON "design_sheet_uploads" USING btree ("state") WHERE "design_sheet_uploads"."state" = 'current';