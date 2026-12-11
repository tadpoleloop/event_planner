alter table public.solver_usage_sessions rename to planner_usage_sessions;
alter table public.planner_usage_sessions rename column solver_seconds to planner_seconds;
alter table public.solver_ingest_budget rename to planner_ingest_budget;
CREATE OR REPLACE FUNCTION public.accept_planner_record(candidate jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  event text := candidate->>'event_name';
  gem bigint := (candidate->>'gems')::bigint;
  ads boolean := (candidate->>'ad_boost')::boolean;
  rules text := candidate->>'rules_hash';
  finish numeric := (candidate->>'finish_seconds')::numeric;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.jsonb_build_array(event,gem,ads,rules)::text,0));
  if exists (select 1 from public.records r where r.event_name=event and r.gems=gem and r.ad_boost=ads and r.rules_hash=rules and r.finish_seconds <= finish + 0.0001) then
    return false;
  end if;
  insert into public.records(event_name,gems,ad_boost,rules_hash,finish_seconds,player_name,schedule)
  values(event,gem,ads,rules,finish,candidate->>'player_name',(candidate->'schedule')::json);
  return true;
end;
$function$;

create or replace function public.accept_solver_record(candidate jsonb) returns boolean language sql set search_path='' as $$ select public.accept_planner_record(candidate); $$;
CREATE OR REPLACE FUNCTION public.best_planner_records(rules_by_event jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
 select coalesce(jsonb_agg(jsonb_build_object(
  'event',r.event_name,'gemLevel',r.gems,'adBoost',r.ad_boost,
  'rulesHash',r.rules_hash,'playerName',r.player_name,'finish',r.finish_seconds
 ) || r.schedule::jsonb), '[]'::jsonb)
 from (
  select distinct on (r.event_name,r.gems,r.ad_boost) r.*
  from public.records r
  where r.rules_hash=rules_by_event->>r.event_name and r.gems between 0 and 5
    and r.ad_boost is not null and r.finish_seconds >= 0 and r.finish_seconds < 'Infinity'::numeric
    and jsonb_typeof(r.schedule::jsonb)='object'
  order by r.event_name,r.gems,r.ad_boost,r.finish_seconds,r.id
 ) r;
$function$;

create or replace function public.best_solver_records(rules_by_event jsonb) returns jsonb language sql set search_path='' as $$ select public.best_planner_records(rules_by_event); $$;
CREATE OR REPLACE FUNCTION public.save_planner_usage(snapshot jsonb)
 RETURNS void
 LANGUAGE sql
 SET search_path TO ''
AS $function$
 insert into public.planner_usage_sessions as saved
 (session_id,visitor_id,player_name,app_version,revision,active_seconds,planner_seconds,runs_started,event_usage,feature_counts)
 select x.session_id,x.visitor_id,x.player_name,x.app_version,x.revision,
        x.active_seconds,x.planner_seconds,x.runs_started,x.event_usage,x.feature_counts
 from pg_catalog.jsonb_to_record(snapshot) as x(
  session_id uuid,visitor_id uuid,player_name text,app_version text,revision integer,
  active_seconds integer,planner_seconds integer,runs_started integer,event_usage jsonb,feature_counts jsonb)
 on conflict (session_id) do update set
   player_name=excluded.player_name,last_seen_at=now(),revision=excluded.revision,
   active_seconds=excluded.active_seconds,planner_seconds=excluded.planner_seconds,
   runs_started=excluded.runs_started,event_usage=excluded.event_usage,feature_counts=excluded.feature_counts
 where saved.visitor_id=excluded.visitor_id and saved.revision<excluded.revision;
$function$;

create or replace function public.save_solver_usage(snapshot jsonb) returns void language sql set search_path='' as $$ select public.save_planner_usage(snapshot || jsonb_build_object('planner_seconds',snapshot->'solver_seconds')); $$;
CREATE OR REPLACE FUNCTION public.take_planner_ingest_slot()
 RETURNS boolean
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare bucket timestamptz := pg_catalog.date_trunc('minute', pg_catalog.clock_timestamp());
begin
 insert into public.planner_ingest_budget as budget (id,minute,requests) values(true,bucket,1)
 on conflict (id) do update set minute=excluded.minute,
   requests=case when budget.minute<excluded.minute then 1 else budget.requests+1 end
 where budget.minute<excluded.minute or (budget.minute=excluded.minute and budget.requests<300);
 return found;
end;
$function$;

create or replace function public.take_solver_ingest_slot() returns boolean language sql set search_path='' as $$ select public.take_planner_ingest_slot(); $$;
revoke all on function public.save_planner_usage(jsonb) from public, anon, authenticated;
grant execute on function public.save_planner_usage(jsonb) to service_role;
revoke all on function public.accept_planner_record(jsonb) from public, anon, authenticated;
grant execute on function public.accept_planner_record(jsonb) to service_role;
revoke all on function public.best_planner_records(jsonb) from public, anon, authenticated;
grant execute on function public.best_planner_records(jsonb) to service_role;
revoke all on function public.take_planner_ingest_slot() from public, anon, authenticated;
grant execute on function public.take_planner_ingest_slot() to service_role;
alter index public.solver_ingest_budget_pkey rename to planner_ingest_budget_pkey;
alter index public.solver_usage_sessions_pkey rename to planner_usage_sessions_pkey;
alter index public.solver_usage_sessions_started_idx rename to planner_usage_sessions_started_idx;
alter index public.solver_usage_sessions_visitor_started_idx rename to planner_usage_sessions_visitor_started_idx;
