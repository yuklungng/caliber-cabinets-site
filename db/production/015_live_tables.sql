-- 015: the production module's live tables. Same structure as the dev_ tables after 001-014, without the prefix.
-- Applied 2026-12-27, empty until 016. Run once, in one go: any table that is there already stops the whole script and nothing is made.
-- What each table and column is for is written in 001-014.
-- The app keeps using the dev_ tables until PRODUCTION_DB_MODE=live, and saves nothing to these until PRODUCTION_LIVE_WRITES=1.
-- Only new here: a portal job's number is on one live portal job (production_jobs_portal_number_uidx), so two people adding the
-- same number at the same moment cannot both succeed.
-- New tables only; nothing existing is touched. RLS on, no policies (service role only).
-- Rollback, only while nobody has used them: drop the 26 tables below, and the two buckets once they are empty.
begin;

create table public.sheet_rows_raw (
  id            uuid not null default gen_random_uuid(),
  sheet_key     text not null,
  row_id        uuid not null,
  row_number    integer not null,
  raw           jsonb not null,
  content_hash  text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  removed_at    timestamptz,
  constraint sheet_rows_raw_sheet_key_row_id_key UNIQUE (sheet_key, row_id),
  constraint sheet_rows_raw_pkey PRIMARY KEY (id)
);
alter table public.sheet_rows_raw enable row level security;

create table public.sheet_row_versions (
  id          uuid not null default gen_random_uuid(),
  sheet_key   text not null,
  row_id      uuid not null,
  raw         jsonb not null,
  replaced_at timestamptz not null default now(),
  constraint sheet_row_versions_pkey PRIMARY KEY (id)
);
create index sheet_row_versions_row_idx on public.sheet_row_versions (sheet_key, row_id, replaced_at DESC);
alter table public.sheet_row_versions enable row level security;

create table public.sync_runs (
  id                 uuid not null default gen_random_uuid(),
  sheet_key          text not null,
  started_at         timestamptz not null default now(),
  finished_at        timestamptz,
  rows_seen          integer,
  inserted           integer,
  updated            integer,
  removed            integer,
  errors             jsonb,
  source_modified_at timestamptz,
  constraint sync_runs_pkey PRIMARY KEY (id)
);
alter table public.sync_runs enable row level security;

create table public.sync_exceptions (
  id          uuid not null default gen_random_uuid(),
  sheet_key   text not null,
  row_id      uuid,
  code        text not null,
  detail      text,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,
  constraint sync_exceptions_pkey PRIMARY KEY (id)
);
create index sync_exceptions_open_idx on public.sync_exceptions (sheet_key) where (resolved_at IS NULL);
alter table public.sync_exceptions enable row level security;

create table public.production_jobs (
  id                 uuid not null default gen_random_uuid(),
  source_row_id      uuid not null,
  job_ref            text not null,
  job_number         text,
  ref_is_temp        boolean not null,
  job_ref_history    text[] not null default '{}'::text[],
  job_name           text not null,
  section            text,
  priority           text,
  steps              jsonb not null default '{}'::jsonb,
  paint_color        text,
  pvc_tape_color     text,
  paint_ordered      boolean,
  paint_arrives_on   date,
  paint_arrives_text text,
  doors_arrive_on    date,
  doors_arrive_text  text,
  attachment_links   text,
  removed_at         timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  origin             text not null default 'sheet'::text,
  deal_id            text,
  constraint production_jobs_source_row_id_key UNIQUE (source_row_id),
  constraint production_jobs_pkey PRIMARY KEY (id),
  constraint production_jobs_check CHECK ((ref_is_temp = (job_number IS NULL))),
  constraint production_jobs_origin_check CHECK ((origin = ANY (ARRAY['sheet'::text, 'portal'::text])))
);
create unique index production_jobs_deal_uidx on public.production_jobs (deal_id) where ((deal_id IS NOT NULL) AND (removed_at IS NULL));
create index production_jobs_number_idx on public.production_jobs (job_number) where (job_number IS NOT NULL);
create index production_jobs_ref_idx on public.production_jobs (job_ref);
alter table public.production_jobs enable row level security;

create table public.install_events (
  id            uuid not null default gen_random_uuid(),
  source_row_id uuid not null,
  job_ref       text not null,
  job_number    text,
  ref_is_temp   boolean not null,
  job_name      text not null,
  details       text,
  address       text,
  contact       text,
  delivery_on   date,
  delivery_text text,
  delivery_time text,
  install_on    date,
  install_text  text,
  install_time  text,
  confirmed     boolean,
  completed     boolean,
  paid_50       boolean,
  paid_45       boolean,
  paid_5        boolean,
  notes         text,
  removed_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint install_events_source_row_id_key UNIQUE (source_row_id),
  constraint install_events_pkey PRIMARY KEY (id),
  constraint install_events_check CHECK ((ref_is_temp = (job_number IS NULL)))
);
create index install_events_install_idx on public.install_events (install_on);
create index install_events_ref_idx on public.install_events (job_ref);
alter table public.install_events enable row level security;

create table public.hardware_orders (
  id               uuid not null default gen_random_uuid(),
  source_row_id    uuid not null,
  job_ref          text not null,
  job_number       text,
  ref_is_temp      boolean not null,
  job_name         text not null,
  order_text       text not null,
  ordered_on       date,
  ordered_text     text,
  received_on      date,
  received_text    text,
  status           text,
  notes            text,
  image_name       text,
  attachment_links text,
  removed_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  photo_url        text,
  constraint hardware_orders_source_row_id_key UNIQUE (source_row_id),
  constraint hardware_orders_pkey PRIMARY KEY (id),
  constraint hardware_orders_check CHECK ((ref_is_temp = (job_number IS NULL)))
);
create index hardware_orders_ordered_idx on public.hardware_orders (ordered_on);
create index hardware_orders_ref_idx on public.hardware_orders (job_ref);
alter table public.hardware_orders enable row level security;

create table public.hardware_parts (
  id                  uuid not null default gen_random_uuid(),
  order_source_row_id uuid not null,
  job_ref             text not null,
  line_no             integer not null,
  qty                 integer,
  part_name           text not null,
  raw_line            text not null,
  removed_at          timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  source              text not null default 'sheet'::text,
  edited              boolean not null default false,
  edited_by           text,
  edited_at           timestamptz,
  vendor_part_id      uuid,
  match_how           text,
  constraint hardware_parts_order_source_row_id_line_no_key UNIQUE (order_source_row_id, line_no),
  constraint hardware_parts_pkey PRIMARY KEY (id),
  constraint hardware_parts_source_check CHECK ((source = ANY (ARRAY['sheet'::text, 'manual'::text, 'capture'::text])))
);
create index hardware_parts_ref_idx on public.hardware_parts (job_ref);
alter table public.hardware_parts enable row level security;

create table public.job_links (
  id          uuid not null default gen_random_uuid(),
  job_ref     text not null,
  system      text not null,
  external_id text not null,
  status      text not null default 'suggested'::text,
  basis       text,
  decided_by  text,
  decided_at  timestamptz,
  created_at  timestamptz not null default now(),
  room        text,
  constraint job_links_job_ref_system_external_id_key UNIQUE (job_ref, system, external_id),
  constraint job_links_pkey PRIMARY KEY (id),
  constraint job_links_status_check CHECK ((status = ANY (ARRAY['suggested'::text, 'confirmed'::text, 'rejected'::text]))),
  constraint job_links_system_check CHECK ((system = ANY (ARRAY['qbo_invoice'::text, 'hubspot_deal'::text])))
);
create index job_links_open_idx on public.job_links (status) where (status = 'suggested'::text);
alter table public.job_links enable row level security;

create table public.job_invoices (
  id             uuid not null default gen_random_uuid(),
  job_ref        text not null,
  invoice_number text not null,
  is_primary     boolean not null default false,
  source         text not null,
  added_by       text,
  added_at       timestamptz not null default now(),
  removed_at     timestamptz,
  constraint job_invoices_job_ref_invoice_number_key UNIQUE (job_ref, invoice_number),
  constraint job_invoices_pkey PRIMARY KEY (id),
  constraint job_invoices_source_check CHECK ((source = ANY (ARRAY['sheet'::text, 'deal'::text, 'manual'::text])))
);
create unique index job_invoices_one_job on public.job_invoices (invoice_number) where (removed_at IS NULL);
create unique index job_invoices_one_primary on public.job_invoices (job_ref) where (is_primary AND (removed_at IS NULL));
alter table public.job_invoices enable row level security;

create table public.job_step_ticks (
  job_row_id uuid not null,
  job_ref    text not null,
  step       text not null,
  done       boolean not null,
  ticked_by  text not null,
  ticked_at  timestamptz not null default now(),
  constraint job_step_ticks_pkey PRIMARY KEY (job_row_id, step)
);
alter table public.job_step_ticks enable row level security;

create table public.job_step_events (
  id         bigint generated always as identity not null,
  job_row_id uuid not null,
  job_ref    text not null,
  step       text not null,
  done       boolean not null,
  sheet_done boolean not null,
  by_name    text not null,
  at         timestamptz not null default now(),
  constraint job_step_events_pkey PRIMARY KEY (id)
);
create index job_step_events_job_step_at on public.job_step_events (job_row_id, step, at);
alter table public.job_step_events enable row level security;

create table public.order_captures (
  id         uuid not null default gen_random_uuid(),
  job_ref    text,
  photo_path text not null,
  status     text not null default 'reading'::text,
  first_line text,
  read_lines jsonb,
  reader     text,
  read_ms    integer,
  error      text,
  created_by text not null,
  created_at timestamptz not null default now(),
  saved_by   text,
  saved_at   timestamptz,
  removed_at timestamptz,
  constraint order_captures_pkey PRIMARY KEY (id),
  constraint order_captures_status_check CHECK ((status = ANY (ARRAY['reading'::text, 'review'::text, 'saved'::text, 'discarded'::text, 'failed'::text])))
);
create index order_captures_job on public.order_captures (job_ref) where (removed_at IS NULL);
create index order_captures_open on public.order_captures (created_at DESC) where ((status = ANY (ARRAY['reading'::text, 'review'::text, 'failed'::text])) AND (removed_at IS NULL));
alter table public.order_captures enable row level security;

create table public.job_details (
  job_row_id    uuid not null,
  stage         text,
  address       text,
  contact_name  text,
  contact_phone text,
  installer     text,
  delivery_time text,
  confirmed     boolean,
  paint_color   text,
  edge_color    text,
  note          text,
  updated_by    text not null,
  updated_at    timestamptz not null default now(),
  constraint job_details_pkey PRIMARY KEY (job_row_id),
  constraint job_details_job_row_id_fkey FOREIGN KEY (job_row_id) REFERENCES production_jobs(source_row_id),
  constraint job_details_address_check CHECK ((char_length(address) <= 300)),
  constraint job_details_contact_name_check CHECK ((char_length(contact_name) <= 120)),
  constraint job_details_contact_phone_check CHECK ((char_length(contact_phone) <= 60)),
  constraint job_details_delivery_time_check CHECK ((char_length(delivery_time) <= 60)),
  constraint job_details_edge_color_check CHECK ((char_length(edge_color) <= 200)),
  constraint job_details_installer_check CHECK ((char_length(installer) <= 120)),
  constraint job_details_note_check CHECK ((char_length(note) <= 1000)),
  constraint job_details_paint_color_check CHECK ((char_length(paint_color) <= 200)),
  constraint job_details_stage_check CHECK ((stage = ANY (ARRAY['ready'::text, 'shop'::text, 'finished'::text])))
);
alter table public.job_details enable row level security;

create table public.job_orders (
  id               uuid not null default gen_random_uuid(),
  job_row_id       uuid not null,
  kind             text not null,
  ordered_on       date,
  due_on           date,
  arrived_on       date,
  short_note       text,
  short_arrived_on date,
  not_needed       boolean not null default false,
  updated_by       text not null,
  updated_at       timestamptz not null default now(),
  constraint job_orders_job_row_id_kind_key UNIQUE (job_row_id, kind),
  constraint job_orders_pkey PRIMARY KEY (id),
  constraint job_orders_job_row_id_fkey FOREIGN KEY (job_row_id) REFERENCES production_jobs(source_row_id),
  constraint job_orders_kind_check CHECK ((kind = ANY (ARRAY['materials'::text, 'hardware'::text, 'doors'::text]))),
  constraint job_orders_short_note_check CHECK ((char_length(short_note) <= 200))
);
alter table public.job_orders enable row level security;

create table public.job_visits (
  id          uuid not null,
  job_row_id  uuid,
  job_label   text,
  visit_on    date,
  visit_time  text,
  who         text,
  call_phone  text,
  confirmed   boolean not null default false,
  parts_ready boolean not null default false,
  done_at     timestamptz,
  done_by     text,
  created_by  text not null,
  created_at  timestamptz not null default now(),
  updated_by  text not null,
  updated_at  timestamptz not null default now(),
  removed_at  timestamptz,
  constraint job_visits_pkey PRIMARY KEY (id),
  constraint job_visits_job_row_id_fkey FOREIGN KEY (job_row_id) REFERENCES production_jobs(source_row_id),
  constraint job_visits_call_phone_check CHECK ((char_length(call_phone) <= 60)),
  constraint job_visits_check CHECK (((job_row_id IS NOT NULL) OR (job_label IS NOT NULL))),
  constraint job_visits_job_label_check CHECK ((char_length(job_label) <= 200)),
  constraint job_visits_visit_time_check CHECK ((char_length(visit_time) <= 60)),
  constraint job_visits_who_check CHECK ((char_length(who) <= 120))
);
create index job_visits_job on public.job_visits (job_row_id);
alter table public.job_visits enable row level security;

create table public.job_items (
  id         uuid not null,
  job_row_id uuid,
  visit_id   uuid,
  list       text not null default 'punch'::text,
  text       text not null,
  done       boolean not null default false,
  done_by    text,
  done_at    timestamptz,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  removed_at timestamptz,
  constraint job_items_pkey PRIMARY KEY (id),
  constraint job_items_job_row_id_fkey FOREIGN KEY (job_row_id) REFERENCES production_jobs(source_row_id),
  constraint job_items_visit_id_fkey FOREIGN KEY (visit_id) REFERENCES job_visits(id),
  constraint job_items_check CHECK (((job_row_id IS NOT NULL) OR (visit_id IS NOT NULL))),
  constraint job_items_list_check CHECK ((list = ANY (ARRAY['punch'::text, 'load'::text]))),
  constraint job_items_text_check CHECK (((char_length(text) >= 1) AND (char_length(text) <= 300)))
);
create index job_items_job on public.job_items (job_row_id);
create index job_items_visit on public.job_items (visit_id);
alter table public.job_items enable row level security;

create table public.job_changes (
  id         bigint generated always as identity not null,
  job_row_id uuid,
  field      text not null,
  old_value  text,
  new_value  text,
  by_name    text not null,
  at         timestamptz not null default now(),
  constraint job_changes_pkey PRIMARY KEY (id),
  constraint job_changes_job_row_id_fkey FOREIGN KEY (job_row_id) REFERENCES production_jobs(source_row_id)
);
create index job_changes_job_at on public.job_changes (job_row_id, at);
alter table public.job_changes enable row level security;

create table public.vendors (
  id             uuid not null default gen_random_uuid(),
  name           text not null,
  website        text,
  order_email    text,
  phone          text,
  account_number text,
  notes          text,
  created_by     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  removed_at     timestamptz,
  constraint vendors_pkey PRIMARY KEY (id)
);
create unique index vendors_name_live on public.vendors (lower(name)) where (removed_at IS NULL);
alter table public.vendors enable row level security;

create table public.vendor_files (
  id            uuid not null default gen_random_uuid(),
  vendor_id     uuid not null,
  kind          text not null,
  title         text not null,
  edition       text,
  storage_path  text,
  file_name     text,
  size_bytes    bigint,
  pages         integer,
  status        text not null default 'uploading'::text,
  reader        text,
  superseded_by uuid,
  notes         text,
  uploaded_by   text,
  uploaded_at   timestamptz not null default now(),
  extracted_at  timestamptz,
  removed_at    timestamptz,
  constraint vendor_files_pkey PRIMARY KEY (id),
  constraint vendor_files_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES vendor_files(id),
  constraint vendor_files_vendor_id_fkey FOREIGN KEY (vendor_id) REFERENCES vendors(id),
  constraint vendor_files_kind_check CHECK ((kind = ANY (ARRAY['catalog'::text, 'price_list'::text, 'price_book'::text]))),
  constraint vendor_files_status_check CHECK ((status = ANY (ARRAY['uploading'::text, 'uploaded'::text, 'extracting'::text, 'extracted'::text, 'reviewed'::text, 'failed'::text])))
);
create index vendor_files_superseded_by on public.vendor_files (superseded_by);
create index vendor_files_vendor on public.vendor_files (vendor_id);
alter table public.vendor_files enable row level security;

create table public.vendor_parts (
  id          uuid not null default gen_random_uuid(),
  vendor_id   uuid not null,
  kind        text not null default 'other'::text,
  item_number text,
  name        text not null,
  description text,
  category    text,
  options     text,
  file_id     uuid,
  page        integer,
  image_path  text,
  status      text not null default 'review'::text,
  source      text not null,
  created_by  text,
  created_at  timestamptz not null default now(),
  reviewed_by text,
  reviewed_at timestamptz,
  edited_by   text,
  edited_at   timestamptz,
  removed_at  timestamptz,
  constraint vendor_parts_pkey PRIMARY KEY (id),
  constraint vendor_parts_file_id_fkey FOREIGN KEY (file_id) REFERENCES vendor_files(id),
  constraint vendor_parts_vendor_id_fkey FOREIGN KEY (vendor_id) REFERENCES vendors(id),
  constraint vendor_parts_kind_check CHECK ((kind = ANY (ARRAY['door_style'::text, 'drawer_front'::text, 'drawer_box'::text, 'hardware'::text, 'material'::text, 'other'::text]))),
  constraint vendor_parts_source_check CHECK ((source = ANY (ARRAY['catalog'::text, 'price_list'::text, 'manual'::text]))),
  constraint vendor_parts_status_check CHECK ((status = ANY (ARRAY['review'::text, 'active'::text, 'retired'::text, 'rejected'::text])))
);
create index vendor_parts_file on public.vendor_parts (file_id);
create unique index vendor_parts_key on public.vendor_parts (vendor_id, lower(COALESCE(item_number, ('~'::text || name)))) where ((removed_at IS NULL) AND (status <> 'rejected'::text));
create index vendor_parts_vendor on public.vendor_parts (vendor_id, status);
alter table public.vendor_parts enable row level security;

create table public.vendor_prices (
  id         uuid not null default gen_random_uuid(),
  part_id    uuid not null,
  price      numeric(12,2) not null,
  unit       text not null default 'each'::text,
  as_of      date not null,
  source     text not null,
  file_id    uuid,
  entered_by text,
  entered_at timestamptz not null default now(),
  constraint vendor_prices_pkey PRIMARY KEY (id),
  constraint vendor_prices_file_id_fkey FOREIGN KEY (file_id) REFERENCES vendor_files(id),
  constraint vendor_prices_part_id_fkey FOREIGN KEY (part_id) REFERENCES vendor_parts(id),
  constraint vendor_prices_price_check CHECK ((price >= (0)::numeric)),
  constraint vendor_prices_source_check CHECK ((source = ANY (ARRAY['price_list'::text, 'manual'::text, 'invoice'::text])))
);
create index vendor_prices_file on public.vendor_prices (file_id);
create index vendor_prices_part on public.vendor_prices (part_id, as_of DESC, entered_at DESC);
alter table public.vendor_prices enable row level security;

create table public.price_tables (
  id           uuid not null default gen_random_uuid(),
  vendor_id    uuid not null,
  file_id      uuid not null,
  page         integer not null,
  options_page integer,
  seq          integer not null,
  title        text not null,
  styles       text[] not null default '{}'::text[],
  also_names   text[] not null default '{}'::text[],
  pricing      text not null default 'per_sq_ft'::text,
  row_label    text,
  columns      jsonb not null default '[]'::jsonb,
  row_labels   text[] not null default '{}'::text[],
  min_sq_ft    numeric(6,2),
  notes        text[] not null default '{}'::text[],
  issues       text[] not null default '{}'::text[],
  checked_by   text,
  checked_at   timestamptz,
  edited_by    text,
  edited_at    timestamptz,
  created_at   timestamptz not null default now(),
  removed_at   timestamptz,
  constraint price_tables_pkey PRIMARY KEY (id),
  constraint price_tables_file_id_fkey FOREIGN KEY (file_id) REFERENCES vendor_files(id),
  constraint price_tables_vendor_id_fkey FOREIGN KEY (vendor_id) REFERENCES vendors(id),
  constraint price_tables_pricing_check CHECK ((pricing = ANY (ARRAY['per_sq_ft'::text, 'linear_inch_plus_box'::text, 'per_length'::text, 'each'::text, 'other'::text])))
);
create index price_tables_file on public.price_tables (file_id);
create index price_tables_vendor on public.price_tables (vendor_id);
alter table public.price_tables enable row level security;

create table public.price_cells (
  id         uuid not null default gen_random_uuid(),
  table_id   uuid not null,
  row_index  integer not null,
  column_key text not null,
  rate       numeric(12,4),
  raw        text,
  prev_rate  numeric(12,4),
  edited_by  text,
  edited_at  timestamptz,
  constraint price_cells_table_id_row_index_column_key_key UNIQUE (table_id, row_index, column_key),
  constraint price_cells_pkey PRIMARY KEY (id),
  constraint price_cells_table_id_fkey FOREIGN KEY (table_id) REFERENCES price_tables(id) ON DELETE CASCADE
);
alter table public.price_cells enable row level security;

create table public.price_adders (
  id       uuid not null default gen_random_uuid(),
  table_id uuid not null,
  seq      integer not null default 0,
  label    text not null,
  kind     text not null,
  value    numeric(12,2) not null,
  raw      text,
  page     integer,
  constraint price_adders_pkey PRIMARY KEY (id),
  constraint price_adders_table_id_fkey FOREIGN KEY (table_id) REFERENCES price_tables(id) ON DELETE CASCADE,
  constraint price_adders_kind_check CHECK ((kind = ANY (ARRAY['percent'::text, 'per_sq_ft'::text, 'per_piece'::text, 'per_door'::text, 'per_lite'::text, 'per_box'::text, 'per_opening'::text, 'per_set'::text, 'each'::text])))
);
create index price_adders_table on public.price_adders (table_id);
alter table public.price_adders enable row level security;

create table public.part_price_links (
  id          uuid not null default gen_random_uuid(),
  part_id     uuid not null,
  table_id    uuid not null,
  how         text not null default 'manual'::text,
  created_by  text,
  created_at  timestamptz not null default now(),
  adjust_pct  numeric(6,2),
  adjust_note text,
  constraint part_price_links_part_id_table_id_key UNIQUE (part_id, table_id),
  constraint part_price_links_pkey PRIMARY KEY (id),
  constraint part_price_links_part_id_fkey FOREIGN KEY (part_id) REFERENCES vendor_parts(id),
  constraint part_price_links_table_id_fkey FOREIGN KEY (table_id) REFERENCES price_tables(id) ON DELETE CASCADE,
  constraint part_price_links_how_check CHECK ((how = ANY (ARRAY['manual'::text, 'hidden'::text])))
);
create index part_price_links_table on public.part_price_links (table_id);
alter table public.part_price_links enable row level security;

create unique index production_jobs_portal_number_uidx on public.production_jobs (job_number)
  where origin = 'portal' and job_number is not null and removed_at is null;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('vendor-catalogs', 'vendor-catalogs', false, 20971520, array['text/csv', 'text/plain', 'application/vnd.ms-excel', 'image/jpeg', 'image/png', 'image/webp']),
  ('order-photos', 'order-photos', false, 15728640, array['image/jpeg', 'image/png', 'image/heic', 'image/webp']);
commit;
