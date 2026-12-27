-- 016: copies the production module's data from the dev_ tables into the live tables (015). NOT RUN until go-live.
-- On the day: load the newest sheet copies into the dev_ tables first, then run this once, then copy the pictures
-- (?resource=production&action=files-copy). It only reads the dev_ tables.
-- One transaction. It stops, and nothing is written, when a live table already holds something, when a row it means to bring
-- does not arrive, or when a job would lose what belongs to it.
-- Left out, because it is only from trying things out:
--   jobs typed in by hand or started here and taken off again, and the job of the preview's test lead, with everything filed under them
--   order lines and job details with nothing in them (an emptied color would hide the sheet's color)
--   taps on step boxes that left no tick, and the change lines of jobs with nothing left to show for them
--   phone photos that were discarded or failed, and the ones listed in skip_captures, with their lines
--   old versions of sheet rows, and the sheet runs' open and closed remarks
begin;

create temporary table skip_jobs on commit drop as
  select source_row_id, job_ref, deal_id is not distinct from '990000099001' as is_test from public.dev_production_jobs where origin = 'portal' and (removed_at is not null or deal_id = '990000099001');
create temporary table skip_captures on commit drop as
  select id from public.dev_order_captures
  where removed_at is not null or status not in ('saved', 'review')
    or job_ref in (select job_ref from skip_jobs where is_test union all select 'P-' || left(source_row_id::text, 8) from skip_jobs where is_test)
    or id = 'eca01f21-0cd2-4f56-8cfc-bc7144d56af3'; -- a trial photo

do $$
declare t text; n bigint;
begin
  foreach t in array array['sheet_rows_raw','sheet_row_versions','sync_runs','sync_exceptions','production_jobs','install_events','hardware_orders',
    'hardware_parts','job_links','job_invoices','job_step_ticks','job_step_events','order_captures','job_details','job_orders','job_visits',
    'job_items','job_changes','vendors','vendor_files','vendor_parts','vendor_prices','price_tables','price_cells','price_adders','part_price_links'] loop
    execute format('select count(*) from public.%I', t) into n;
    if n > 0 then raise exception 'public.% already holds % rows: nothing was copied', t, n; end if;
  end loop;
end $$;

-- What is to be brought over, by table. The same views are counted again at the end.
create temporary view v_sheet_rows_raw  as select * from public.dev_sheet_rows_raw;
create temporary view v_sync_runs       as select * from public.dev_sync_runs;
create temporary view v_production_jobs as select * from public.dev_production_jobs where source_row_id not in (select source_row_id from skip_jobs);
create temporary view v_install_events  as select * from public.dev_install_events  where source_row_id not in (select source_row_id from skip_jobs);
create temporary view v_hardware_orders as select * from public.dev_hardware_orders;
create temporary view v_hardware_parts  as select * from public.dev_hardware_parts  where order_source_row_id not in (select id from skip_captures);
create temporary view v_job_links       as select * from public.dev_job_links       where external_id is distinct from '990000099001' and job_ref not in (select job_ref from skip_jobs where job_ref like 'P-%' or is_test);
create temporary view v_job_invoices    as select * from public.dev_job_invoices    where job_ref not in (select job_ref from skip_jobs where job_ref like 'P-%' or is_test);
create temporary view v_job_step_ticks  as select * from public.dev_job_step_ticks  where job_row_id not in (select source_row_id from skip_jobs);
create temporary view v_job_step_events as select * from public.dev_job_step_events e
  where exists (select 1 from v_job_step_ticks t where t.job_row_id = e.job_row_id and t.step = e.step);
create temporary view v_order_captures  as select * from public.dev_order_captures  where id not in (select id from skip_captures);
create temporary view v_job_details     as select * from public.dev_job_details
  where job_row_id not in (select source_row_id from skip_jobs)
    and (stage is not null or confirmed is not null
      or concat(address, contact_name, contact_phone, installer, delivery_time, paint_color, edge_color, note) <> '');
create temporary view v_job_orders      as select * from public.dev_job_orders
  where job_row_id not in (select source_row_id from skip_jobs)
    and (ordered_on is not null or due_on is not null or arrived_on is not null or short_note is not null or not_needed);
create temporary view v_job_visits      as select * from public.dev_job_visits
  where job_row_id is null or job_row_id not in (select source_row_id from skip_jobs);
create temporary view v_job_items       as select * from public.dev_job_items
  where (job_row_id is null or job_row_id not in (select source_row_id from skip_jobs))
    and (visit_id is null or visit_id in (select id from v_job_visits));
create temporary view v_job_changes     as select * from public.dev_job_changes c
  where (job_row_id is null or job_row_id not in (select source_row_id from skip_jobs))
    and (field ~ '^(visit|item) ' or field in ('moved_to', 'moved_from')
      or exists (select 1 from v_job_details d where d.job_row_id = c.job_row_id)
      or exists (select 1 from v_job_orders o where o.job_row_id = c.job_row_id));
create temporary view v_vendors          as select * from public.dev_vendors;
create temporary view v_vendor_files     as select * from public.dev_vendor_files;
create temporary view v_vendor_parts     as select * from public.dev_vendor_parts;
create temporary view v_vendor_prices    as select * from public.dev_vendor_prices;
create temporary view v_price_tables     as select * from public.dev_price_tables;
create temporary view v_price_cells      as select * from public.dev_price_cells;
create temporary view v_price_adders     as select * from public.dev_price_adders;
create temporary view v_part_price_links as select * from public.dev_part_price_links;

-- Copied by column name, tables others point at first. A column that is on one side only stops the load. The two histories
-- number their own lines, in the same order.
do $$
declare t text; cols text; differ text; want bigint; got bigint; total bigint := 0; has_id boolean;
begin
  foreach t in array array['sheet_rows_raw','sync_runs','production_jobs','install_events','hardware_orders','hardware_parts','job_links','job_invoices',
    'job_step_ticks','job_step_events','order_captures','job_details','job_orders','job_visits','job_items','job_changes','vendors','vendor_files',
    'vendor_parts','vendor_prices','price_tables','price_cells','price_adders','part_price_links'] loop
    select string_agg(coalesce(a.column_name, b.column_name), ', ') into differ
      from (select column_name from information_schema.columns where table_schema = 'public' and table_name = t) a
      full join (select column_name from information_schema.columns where table_schema = 'public' and table_name = 'dev_' || t) b using (column_name)
      where a.column_name is null or b.column_name is null;
    if differ is not null then raise exception 'public.% and its dev_ table do not have the same columns: %', t, differ; end if;
    select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
      from information_schema.columns where table_schema = 'public' and table_name = t and is_identity = 'NO';
    has_id := exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = t and is_identity = 'YES');
    execute format('insert into public.%I (%s) select %s from v_%s %s', t, cols, cols, t, case when has_id then 'order by id' else '' end);
    execute format('select count(*) from v_%s', t) into want;
    execute format('select count(*) from public.%I', t) into got;
    if want <> got then raise exception 'public.%: % rows to bring, % arrived', t, want, got; end if;
    total := total + got;
  end loop;
  raise notice '% rows copied', total;
end $$;

-- What hangs on a job must have its job, and a phone photo's lines their photo.
do $$
begin
  if exists (select 1 from public.job_step_ticks t where not exists (select 1 from public.production_jobs j where j.source_row_id = t.job_row_id))
    then raise exception 'a step tick has no job'; end if;
  if exists (select 1 from public.hardware_parts p where not exists (select 1 from public.hardware_orders o where o.source_row_id = p.order_source_row_id)
      and not exists (select 1 from public.order_captures c where c.id = p.order_source_row_id))
    then raise exception 'a part line has no order'; end if;
end $$;
commit;
