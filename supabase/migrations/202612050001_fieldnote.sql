create table if not exists public.qa_runs (
  id uuid primary key,
  created_at timestamptz not null,
  payload jsonb not null
);

alter table public.qa_runs enable row level security;
revoke all on table public.qa_runs from anon, authenticated;
grant select, insert, update, delete on table public.qa_runs to service_role;

create table if not exists public.qa_run_rate_limits (
  key_hash text primary key,
  window_started_at timestamptz not null,
  start_count integer not null
);

alter table public.qa_run_rate_limits enable row level security;
revoke all on table public.qa_run_rate_limits from anon, authenticated;
grant select, insert, update, delete on table public.qa_run_rate_limits to service_role;

create or replace function public.consume_run_start(
  p_key text,
  p_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, retry_after integer)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_window_started_at timestamptz;
  v_start_count integer;
begin
  if p_limit < 1 or p_window_seconds < 1 or length(p_key) <> 64 then
    raise exception 'Invalid rate limit arguments';
  end if;

  delete from public.qa_run_rate_limits
  where window_started_at < clock_timestamp() - interval '1 day';

  insert into public.qa_run_rate_limits as current_limit (key_hash, window_started_at, start_count)
  values (p_key, clock_timestamp(), 1)
  on conflict (key_hash) do update
  set window_started_at = case
        when current_limit.window_started_at <= clock_timestamp() - make_interval(secs => p_window_seconds)
          then clock_timestamp()
        else current_limit.window_started_at
      end,
      start_count = case
        when current_limit.window_started_at <= clock_timestamp() - make_interval(secs => p_window_seconds)
          then 1
        else current_limit.start_count + 1
      end
  returning current_limit.window_started_at, current_limit.start_count
  into v_window_started_at, v_start_count;

  return query
  select
    v_start_count <= p_limit,
    greatest(1, ceil(extract(epoch from (
      v_window_started_at + make_interval(secs => p_window_seconds) - clock_timestamp()
    )))::integer);
end;
$function$;

revoke all on function public.consume_run_start(text, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_run_start(text, integer, integer) to service_role;

insert into storage.buckets (id, name, public)
values ('qa-artifacts', 'qa-artifacts', false)
on conflict (id) do update set public = false;
