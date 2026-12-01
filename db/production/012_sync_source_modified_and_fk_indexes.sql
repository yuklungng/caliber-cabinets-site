-- 012: skip unchanged sheets, and index three foreign keys the Supabase advisor flags.
-- dev_sync_runs.source_modified_at: the Google file's modifiedTime when the run read it. A sync whose file has the
-- same modifiedTime as the last finished run of that sheet is skipped (force=1 reads it anyway).
-- Indexes: dev_vendor_files.superseded_by, dev_vendor_parts.file_id, dev_vendor_prices.file_id.
-- Additive and dev_ only. Rollback:
--   alter table public.dev_sync_runs drop column if exists source_modified_at;
--   drop index if exists public.dev_vendor_files_superseded_by;
--   drop index if exists public.dev_vendor_parts_file;
--   drop index if exists public.dev_vendor_prices_file;

alter table public.dev_sync_runs add column if not exists source_modified_at timestamptz;

create index if not exists dev_vendor_files_superseded_by on public.dev_vendor_files (superseded_by);
create index if not exists dev_vendor_parts_file on public.dev_vendor_parts (file_id);
create index if not exists dev_vendor_prices_file on public.dev_vendor_prices (file_id);
