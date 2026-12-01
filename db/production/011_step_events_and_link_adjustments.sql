-- 011: a dated history of step ticks, and the book's adjustment on price tables linked by hand.
-- dev_job_step_events: one row per tap on a step box, never changed or deleted. dev_job_step_ticks stays the current
-- state; this table is the record cycle time and time-at-station are worked out from later.
-- dev_part_price_links.adjust_pct / adjust_note: what the book says to add when a style is priced from another
-- style's table. Empty for name matches and plain hand links.
-- Additive and dev_ only. RLS on, no policies (service role only). Rollback:
--   drop table if exists public.dev_job_step_events;
--   alter table public.dev_part_price_links drop column if exists adjust_pct, drop column if exists adjust_note;

create table if not exists public.dev_job_step_events (
  id          bigint      generated always as identity primary key,
  job_row_id  uuid        not null,              -- dev_production_jobs.source_row_id
  job_ref     text        not null,              -- the job's ref at the time, for reading the table by eye
  step        text        not null,              -- the step name as the sheet heads it, e.g. 'Body Cut'
  done        boolean     not null,              -- what the tap set the box to
  sheet_done  boolean     not null,              -- what the sheet said at that moment
  by_name     text        not null,
  at          timestamptz not null default now()
);
create index if not exists dev_job_step_events_job_step_at on public.dev_job_step_events (job_row_id, step, at);
alter table public.dev_job_step_events enable row level security;

alter table public.dev_part_price_links
  add column if not exists adjust_pct  numeric(6,2),   -- e.g. 10 = add 10% to the table's price
  add column if not exists adjust_note text;           -- the book's wording or a condition, e.g. 'for 1" frame'
