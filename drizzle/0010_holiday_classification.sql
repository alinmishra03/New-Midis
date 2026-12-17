-- Holiday classification: says what each holiday is to Midis (company day off,
-- optional, restricted, government reference or bank). Additive only: three
-- new columns on "holidays" and one enum. No row is removed and no existing
-- column is changed. Existing mandatory holidays stay company days off;
-- existing optional holidays are labelled optional or restricted. Which days
-- count as non-working is unchanged by this migration.
CREATE TYPE "public"."holiday_classification" AS ENUM('mandatory_company', 'company_special', 'optional_company', 'restricted', 'government_reference', 'bank');--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "classification" "holiday_classification" DEFAULT 'mandatory_company' NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "sector" text DEFAULT 'Midis (company policy)' NOT NULL;--> statement-breakpoint
ALTER TABLE "holidays" ADD COLUMN "source_authority" text;--> statement-breakpoint
UPDATE "holidays" SET "classification" = 'optional_company' WHERE "type" = 'optional';--> statement-breakpoint
UPDATE "holidays" SET "classification" = 'restricted', "sector" = 'Punjab Government offices', "source_authority" = 'Government of Punjab' WHERE "type" = 'optional' AND "source" LIKE 'Govt. of Punjab%';
