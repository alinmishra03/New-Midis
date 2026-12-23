-- Holiday calendar: adds descriptive columns to the existing "holidays" table.
-- Additive only. No row is deleted. Existing rows keep their date, name and type and take
-- the defaults (category 'company', location 'All locations', active, date confirmed), so
-- every attendance, leave and payroll calculation gives the same result as before.
-- The unique rule changes from (date, name) to (date, name, location); every existing row
-- has the same location, so the new index cannot fail on existing data.
CREATE TYPE "public"."holiday_category" AS ENUM('national', 'company', 'regional', 'religious', 'optional');--> statement-breakpoint
DROP INDEX "holidays_date_name_uq";--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "category" "holiday_category" DEFAULT 'company' NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "location" text DEFAULT 'All locations' NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "is_active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "date_tentative" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "created_by_id" uuid;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "updated_by_id" uuid;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holidays" ADD CONSTRAINT "holidays_updated_by_id_users_id_fk" FOREIGN KEY ("updated_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "holidays_date_name_location_uq" ON "holidays" USING btree ("date","name","location");--> statement-breakpoint
-- Existing optional holidays are labelled as such; nothing else about them changes.
UPDATE "holidays" SET "category" = 'optional' WHERE "type" = 'optional';
