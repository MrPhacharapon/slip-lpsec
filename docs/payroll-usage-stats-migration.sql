-- Additive, Zero-PII usage statistics schema for slip-lpsec.
-- DO NOT RUN on Production without explicit operator approval.
-- Stores aggregate counters and one-way HMAC-SHA256 period reader digests only:
-- never stores names, raw bank accounts, IP addresses, or PDF contents.
begin;

create table if not exists public.payroll_usage_daily (
  stat_date date primary key,
  page_views integer not null default 0 check (page_views >= 0),
  searches integer not null default 0 check (searches >= 0),
  pdf_views integer not null default 0 check (pdf_views >= 0),
  pdf_downloads integer not null default 0 check (pdf_downloads >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.payroll_period_stats (
  month text not null check (month in (
    'มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน',
    'กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'
  )),
  year text not null check (year ~ '^25[0-9]{2}$'),
  view_count integer not null default 0 check (view_count >= 0),
  download_count integer not null default 0 check (download_count >= 0),
  updated_at timestamptz not null default now(),
  primary key (month, year)
);

create table if not exists public.payroll_period_unique_readers (
  month text not null check (month in (
    'มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน',
    'กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'
  )),
  year text not null check (year ~ '^25[0-9]{2}$'),
  account_hash text not null check (account_hash ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz not null default now(),
  primary key (month, year, account_hash)
);

alter table public.payroll_usage_daily enable row level security;
alter table public.payroll_period_stats enable row level security;
alter table public.payroll_period_unique_readers enable row level security;

revoke all on table public.payroll_usage_daily from public, anon, authenticated;
revoke all on table public.payroll_period_stats from public, anon, authenticated;
revoke all on table public.payroll_period_unique_readers from public, anon, authenticated;

grant select, insert, update, delete on table public.payroll_usage_daily to service_role;
grant select, insert, update, delete on table public.payroll_period_stats to service_role;
grant select, insert, update, delete on table public.payroll_period_unique_readers to service_role;

create or replace function public.record_payroll_usage_event(
  p_event text,
  p_month text default null,
  p_year text default null,
  p_account_hash text default null
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_today date := (pg_catalog.clock_timestamp() at time zone 'Asia/Bangkok')::date;
begin
  if p_event is null or p_event not in ('page_view', 'search', 'pdf_view', 'pdf_download') then
    return false;
  end if;

  insert into public.payroll_usage_daily (
    stat_date, page_views, searches, pdf_views, pdf_downloads, updated_at
  ) values (
    v_today,
    case when p_event = 'page_view' then 1 else 0 end,
    case when p_event = 'search' then 1 else 0 end,
    case when p_event = 'pdf_view' then 1 else 0 end,
    case when p_event = 'pdf_download' then 1 else 0 end,
    pg_catalog.clock_timestamp()
  )
  on conflict (stat_date) do update set
    page_views = public.payroll_usage_daily.page_views +
      (case when p_event = 'page_view' then 1 else 0 end),
    searches = public.payroll_usage_daily.searches +
      (case when p_event = 'search' then 1 else 0 end),
    pdf_views = public.payroll_usage_daily.pdf_views +
      (case when p_event = 'pdf_view' then 1 else 0 end),
    pdf_downloads = public.payroll_usage_daily.pdf_downloads +
      (case when p_event = 'pdf_download' then 1 else 0 end),
    updated_at = pg_catalog.clock_timestamp();

  if p_event in ('pdf_view', 'pdf_download') and
     p_month in (
       'มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน',
       'กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'
     ) and
     p_year ~ '^25[0-9]{2}$' then
    insert into public.payroll_period_stats (
      month, year, view_count, download_count, updated_at
    ) values (
      p_month, p_year,
      case when p_event = 'pdf_view' then 1 else 0 end,
      case when p_event = 'pdf_download' then 1 else 0 end,
      pg_catalog.clock_timestamp()
    )
    on conflict (month, year) do update set
      view_count = public.payroll_period_stats.view_count +
        (case when p_event = 'pdf_view' then 1 else 0 end),
      download_count = public.payroll_period_stats.download_count +
        (case when p_event = 'pdf_download' then 1 else 0 end),
      updated_at = pg_catalog.clock_timestamp();

    if p_account_hash is not null and p_account_hash ~ '^[0-9a-f]{64}$' then
      insert into public.payroll_period_unique_readers (month, year, account_hash, first_seen_at)
      values (p_month, p_year, p_account_hash, pg_catalog.clock_timestamp())
      on conflict (month, year, account_hash) do nothing;
    end if;
  end if;

  return true;
end;
$fn$;

create or replace function public.get_payroll_usage_summary()
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_today date := (pg_catalog.clock_timestamp() at time zone 'Asia/Bangkok')::date;
  v_today_obj jsonb;
  v_totals_obj jsonb;
  v_periods jsonb;
begin
  select pg_catalog.jsonb_build_object(
    'pageViews', coalesce(d.page_views, 0),
    'searches', coalesce(d.searches, 0),
    'pdfViews', coalesce(d.pdf_views, 0),
    'pdfDownloads', coalesce(d.pdf_downloads, 0)
  )
  into v_today_obj
  from (select 1) s
  left join public.payroll_usage_daily d on d.stat_date = v_today;

  select pg_catalog.jsonb_build_object(
    'pageViews', coalesce(pg_catalog.sum(page_views), 0)::bigint,
    'searches', coalesce(pg_catalog.sum(searches), 0)::bigint,
    'pdfViews', coalesce(pg_catalog.sum(pdf_views), 0)::bigint,
    'pdfDownloads', coalesce(pg_catalog.sum(pdf_downloads), 0)::bigint
  )
  into v_totals_obj
  from public.payroll_usage_daily;

  with published as (
    select distinct h.month, h.year
    from public.upload_history h
  ),
  slip_totals as (
    select s.month, s.year, pg_catalog.count(*)::integer as total_slips
    from public.slips s
    group by s.month, s.year
  ),
  reader_totals as (
    select r.month, r.year, pg_catalog.count(*)::integer as unique_readers
    from public.payroll_period_unique_readers r
    group by r.month, r.year
  )
  select coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'month', p.month,
        'year', p.year,
        'totalSlips', coalesce(st.total_slips, 0),
        'uniqueReaders', coalesce(rt.unique_readers, 0),
        'viewCount', coalesce(ps.view_count, 0),
        'downloadCount', coalesce(ps.download_count, 0)
      )
    ),
    '[]'::jsonb
  )
  into v_periods
  from published p
  left join slip_totals st on st.month = p.month and st.year = p.year
  left join reader_totals rt on rt.month = p.month and rt.year = p.year
  left join public.payroll_period_stats ps on ps.month = p.month and ps.year = p.year;

  return pg_catalog.jsonb_build_object(
    'todayDate', v_today::text,
    'today', v_today_obj,
    'totals', v_totals_obj,
    'periods', v_periods
  );
end;
$fn$;

revoke all on function public.record_payroll_usage_event(text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.get_payroll_usage_summary()
  from public, anon, authenticated;

grant execute on function public.record_payroll_usage_event(text, text, text, text)
  to service_role;
grant execute on function public.get_payroll_usage_summary()
  to service_role;

commit;
