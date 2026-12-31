-- 017: how many of each hardware part came in, counted on the touchscreen ("8 of 10"). Applied 2026-12-31.
-- One new column on the order lines, dev_ and live. null = not counted. The count is on the job's own line, so reading a sheet
-- again never touches it, and it is saved together with what is missing. What is in it: see countedChange in productionPortal.js.
-- Until it is there the screens work as before, with one "Here" for the whole order. 016 copies it along by itself.
-- Adds only; no row is changed. Safe to run twice.
-- Rollback: alter table public.dev_job_orders drop column if exists counted; alter table public.job_orders drop column if exists counted;
begin;
alter table public.dev_job_orders add column if not exists counted jsonb;
alter table public.job_orders     add column if not exists counted jsonb;
commit;
