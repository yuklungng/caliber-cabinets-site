-- 014: jobs kept in the portal instead of the Google Sheets.
-- dev_production_jobs.origin / deal_id: a job started from a paid deposit has origin 'portal' and its HubSpot deal; the sheet's
--   jobs stay 'sheet'. A portal job gets a random source_row_id and its step boxes set to false, so ticks, parts and links
--   work the same for both.
-- dev_job_details, dev_job_orders: what the office fills in. They lie over the sheet's values when the job is read, as the
--   step ticks do, so loading a sheet copy never overwrites them. In dev_job_details null = never filled in here (the
--   sheet's value shows) and '' = cleared here.
-- dev_job_visits, dev_job_items: return visits and punch list items. Nothing is deleted: removed_at.
-- dev_job_changes: who changed what and when. Rows are only ever added.
-- Delivery and install dates are not here: they are set in Financial Management (payment_schedule) and only read.
-- Additive and dev_ only. RLS on, no policies (service role only). Safe to run twice. Rollback:
--   drop table if exists public.dev_job_changes, public.dev_job_items, public.dev_job_visits, public.dev_job_orders, public.dev_job_details;
--   delete from public.dev_production_jobs where origin = 'portal';  -- jobs started in the portal, if any
--   alter table public.dev_production_jobs drop column if exists deal_id, drop column if exists origin;

alter table public.dev_production_jobs
  add column if not exists origin  text not null default 'sheet',
  add column if not exists deal_id text;              -- HubSpot deal id, set on portal jobs
alter table public.dev_production_jobs drop constraint if exists dev_production_jobs_origin_check;
alter table public.dev_production_jobs add constraint dev_production_jobs_origin_check check (origin in ('sheet', 'portal'));
-- One live job per deal: a second tap on "Put in the shop" cannot make a second job.
create unique index if not exists dev_production_jobs_deal_uidx on public.dev_production_jobs (deal_id)
  where deal_id is not null and removed_at is null;

create table if not exists public.dev_job_details (
  job_row_id    uuid        primary key references public.dev_production_jobs (source_row_id),
  stage         text        check (stage in ('ready', 'shop', 'finished')),  -- null = the sheet decides
  address       text        check (char_length(address) <= 300),
  contact_name  text        check (char_length(contact_name) <= 120),
  contact_phone text        check (char_length(contact_phone) <= 60),
  installer     text        check (char_length(installer) <= 120),
  delivery_time text        check (char_length(delivery_time) <= 60),
  confirmed     boolean,                              -- the customer confirmed the delivery
  paint_color   text        check (char_length(paint_color) <= 200),
  edge_color    text        check (char_length(edge_color) <= 200),
  note          text        check (char_length(note) <= 1000),
  updated_by    text        not null,
  updated_at    timestamptz not null default now()
);
alter table public.dev_job_details enable row level security;

create table if not exists public.dev_job_orders (
  id               uuid        primary key default gen_random_uuid(),
  job_row_id       uuid        not null references public.dev_production_jobs (source_row_id),
  kind             text        not null check (kind in ('materials', 'hardware', 'doors')),  -- doors: with drawer boxes and fronts
  ordered_on       date,
  due_on           date,
  arrived_on       date,
  short_note       text        check (char_length(short_note) <= 200),  -- what was missing when it arrived
  short_arrived_on date,                              -- when the missing part came; the note is kept
  not_needed       boolean     not null default false,
  updated_by       text        not null,
  updated_at       timestamptz not null default now(),
  unique (job_row_id, kind)                           -- also the index for the foreign key
);
alter table public.dev_job_orders enable row level security;

create table if not exists public.dev_job_visits (
  id          uuid        primary key,                -- made by the screen, so a repeated save cannot add a second row
  job_row_id  uuid        references public.dev_production_jobs (source_row_id),
  job_label   text        check (char_length(job_label) <= 200),  -- for a job that is not listed
  visit_on    date,
  visit_time  text        check (char_length(visit_time) <= 60),
  who         text        check (char_length(who) <= 120),
  call_phone  text        check (char_length(call_phone) <= 60),
  confirmed   boolean     not null default false,
  parts_ready boolean     not null default false,
  done_at     timestamptz,
  done_by     text,
  created_by  text        not null,
  created_at  timestamptz not null default now(),
  updated_by  text        not null,
  updated_at  timestamptz not null default now(),
  removed_at  timestamptz,
  check (job_row_id is not null or job_label is not null)
);
create index if not exists dev_job_visits_job on public.dev_job_visits (job_row_id);
alter table public.dev_job_visits enable row level security;

create table if not exists public.dev_job_items (
  id          uuid        primary key,                -- made by the screen, as above
  job_row_id  uuid        references public.dev_production_jobs (source_row_id),
  visit_id    uuid        references public.dev_job_visits (id),
  list        text        not null default 'punch' check (list in ('punch', 'load')),
  text        text        not null check (char_length(text) between 1 and 300),
  done        boolean     not null default false,
  done_by     text,
  done_at     timestamptz,
  created_by  text        not null,
  created_at  timestamptz not null default now(),
  updated_by  text        not null,
  updated_at  timestamptz not null default now(),
  removed_at  timestamptz,
  check (job_row_id is not null or visit_id is not null)
);
create index if not exists dev_job_items_job   on public.dev_job_items (job_row_id);
create index if not exists dev_job_items_visit on public.dev_job_items (visit_id);
alter table public.dev_job_items enable row level security;

create table if not exists public.dev_job_changes (
  id         bigint      generated always as identity primary key,
  job_row_id uuid        references public.dev_production_jobs (source_row_id),  -- null for a visit to a job that is not listed
  field      text        not null,                    -- e.g. 'paint_color', 'doors.arrived_on', 'item <id>.done'
  old_value  text,
  new_value  text,
  by_name    text        not null,
  at         timestamptz not null default now()
);
create index if not exists dev_job_changes_job_at on public.dev_job_changes (job_row_id, at);
alter table public.dev_job_changes enable row level security;
