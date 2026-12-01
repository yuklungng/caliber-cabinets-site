# Production module SQL

These files are applied by hand, in order, and are never run by the app. Record each one in the table below when it is applied.

Rules:

- New tables only. Never alter an existing table for the module (live code reads `leads` and others with `select('*')`, and the CSV export and backup restore include every column).
- Every table is named `dev_<name>` until go-live, with RLS enabled and no policies (service role only). Go-live is a rename, or setting `PRODUCTION_DB_MODE=live` after the rename. `api/_lib/production.js` (`tbl()`) is the only place that builds these names.
- Apply to Caliber's live project only after Morris says so, with the Supabase connector showing project `jqgjgwrwrxmtdamjpctg`. A change is a write to live, so say what it does first.
- Each file is safe to run twice (`if not exists`).
- Rollback: `drop table` for the `dev_` tables. Nothing else depends on them.

| File | What it creates | Applied |
|---|---|---|
| `001_sheet_sync_raw.sql` | raw sheet rows, row history, sync runs and sync exceptions | 2026-10-26 to Caliber's live project (`jqgjgwrwrxmtdamjpctg`) as migration `production_001_sheet_sync_raw`; four empty `dev_` tables, RLS on, existing tables untouched |
| `006_job_links_room.sql` | `room` column on `dev_job_links` (which room group / invoice of the deal a job is linked to) | 2026-11-16 to Caliber's live project as migration `production_006_job_links_room`; one nullable column on a dev table, existing tables untouched |
| `007_job_step_ticks.sql` | `dev_job_step_ticks`: step boxes ticked or unticked on the Shop view, one row per job (sheet row) and step | 2026-11-17 to Caliber's live project as migration `production_007_job_step_ticks`; one empty `dev_` table, RLS on, existing tables untouched |
| `008_job_invoices.sql` | `dev_job_invoices`: which QuickBooks invoices belong to a job, one live primary per job, an invoice on at most one live job | 2026-11-22 to Caliber's live project as migration `production_008_job_invoices`; one empty `dev_` table, RLS on, existing tables untouched |
| `009_vendor_parts.sql` | `dev_vendors`, `dev_vendor_files` (catalogs read in the browser, and price lists), `dev_vendor_parts` (with pictures, review status) and `dev_vendor_prices` (dated history); private storage bucket `dev-vendor-catalogs` for part and page pictures and price lists (no catalog PDFs) | 2026-11-23 to Caliber's live project as migration `production_009_vendor_parts`; four empty `dev_` tables, RLS on, plus one private bucket; existing tables and buckets untouched |
| `010_price_books.sql` | Price books read in the browser: `dev_vendor_files` gains the kind `price_book`; `dev_price_tables` (one per table, with its column headings, row labels, small print, what the reader was unsure of, and checked by/at), `dev_price_cells` (each number, the text as read, and the previous edition's number when it changed), `dev_price_adders` (add-on charges) and `dev_part_price_links` (links set by hand, or a name match undone); page pictures go in the existing `dev-vendor-catalogs` bucket | 2026-11-23 to Caliber's live project as migration `production_010_price_books`; four empty `dev_` tables, RLS on; one check constraint on `dev_vendor_files` widened; nothing else touched |
| `011_step_events_and_link_adjustments.sql` | `dev_job_step_events`: every tap on a step box, never changed or deleted (with what the sheet said at that moment); `adjust_pct` and `adjust_note` on `dev_part_price_links` (what the book says to add when a style is priced from another style's table) | 2026-12-01 to Caliber's live project as migration `dev_011_step_events_and_link_adjustments`; one empty `dev_` table, RLS on; two nullable columns on a dev table, filled for the 4 hand links whose book page names a percentage; nothing else touched |
| `012_sync_source_modified_and_fk_indexes.sql` | `source_modified_at` on `dev_sync_runs` (the Google file's modified time when the run read it, so an unchanged sheet is skipped); indexes on `dev_vendor_files.superseded_by`, `dev_vendor_parts.file_id`, `dev_vendor_prices.file_id` (Supabase advisor) | 2026-12-01 to Caliber's live project as migration `dev_012_sync_source_modified_and_fk_indexes`; one nullable column and three indexes on `dev_` tables; nothing else touched |
