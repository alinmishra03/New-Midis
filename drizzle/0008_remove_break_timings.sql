-- Removes the unused Break Timings schema created by 0007 (table employee_break_schedules
-- with its constraints, foreign keys and index, and enum break_type). The Birthday schema
-- from 0007 is not touched. Safety: the table is locked and, if it holds ANY rows, the
-- migration raises an error; the whole migration run is then rolled back and nothing
-- changes. No CASCADE: if any other object depends on these, the DROP fails instead of
-- silently removing it.
DO $$
BEGIN
  IF to_regclass('public.employee_break_schedules') IS NOT NULL THEN
    EXECUTE 'LOCK TABLE public.employee_break_schedules IN ACCESS EXCLUSIVE MODE';
    IF EXISTS (SELECT 1 FROM public.employee_break_schedules) THEN
      RAISE EXCEPTION 'Migration 0008 stopped: employee_break_schedules still contains rows. Nothing was changed. Remove the rows only with explicit approval, then run the migration again.';
    END IF;
  END IF;
END $$;--> statement-breakpoint
DROP TABLE IF EXISTS "public"."employee_break_schedules";--> statement-breakpoint
DROP TYPE IF EXISTS "public"."break_type";
