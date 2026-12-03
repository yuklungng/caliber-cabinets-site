-- 013: parts lists captured with a phone camera (Schema Sketch - Parts List Capture from iPhone, approved 2026-12-03).
-- dev_order_captures: one row per photo. The server reads it (PaddleOCR models run with onnxruntime, no AI service);
-- Mike reviews the lines and saves them, which writes dev_hardware_parts rows with source 'capture' and
-- order_source_row_id = the capture's id. During the trial the Google Sheet stays the record; captures live here only.
-- dev_hardware_parts.vendor_part_id / match_how: the vendor catalog part a line was matched to, if any.
-- Bucket dev-order-photos: private, JPEG/PNG/HEIC/WebP up to 15 MB.
-- Additive and dev_ only. RLS on, no policies (service role only). Rollback:
--   drop table if exists public.dev_order_captures;
--   alter table public.dev_hardware_parts drop column if exists vendor_part_id, drop column if exists match_how;
--   delete from storage.buckets where id = 'dev-order-photos';  -- only when empty

create table if not exists public.dev_order_captures (
  id          uuid        primary key default gen_random_uuid(),
  job_ref     text,                                   -- the job it belongs to; null until picked or confirmed
  photo_path  text        not null,                   -- object path in dev-order-photos
  status      text        not null default 'reading'
              check (status in ('reading', 'review', 'saved', 'discarded', 'failed')),
  first_line  text,                                   -- the job line as read, e.g. '#6340-Piekarczyk'
  read_lines  jsonb,                                  -- what the reader returned, unchanged
  reader      text,                                   -- model and rules version, e.g. 'pp-ocrv6-medium-fp16@1'
  read_ms     int,
  error       text,                                   -- why a read failed
  created_by  text        not null,
  created_at  timestamptz not null default now(),
  saved_by    text,
  saved_at    timestamptz,
  removed_at  timestamptz
);
create index if not exists dev_order_captures_job on public.dev_order_captures (job_ref) where removed_at is null;
create index if not exists dev_order_captures_open on public.dev_order_captures (created_at desc)
  where status in ('reading', 'review', 'failed') and removed_at is null;
alter table public.dev_order_captures enable row level security;

alter table public.dev_hardware_parts
  add column if not exists vendor_part_id uuid,       -- dev_vendor_parts.id the line was matched to
  add column if not exists match_how      text;       -- 'item_number' | 'name' | 'manual'

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dev-order-photos', 'dev-order-photos', false, 15728640, array['image/jpeg', 'image/png', 'image/heic', 'image/webp'])
on conflict (id) do nothing;

-- Saved capture lines use source 'capture' (applied as dev_013b_hardware_parts_source_capture).
alter table public.dev_hardware_parts drop constraint if exists dev_hardware_parts_source_check;
alter table public.dev_hardware_parts add constraint dev_hardware_parts_source_check check (source in ('sheet', 'manual', 'capture'));
