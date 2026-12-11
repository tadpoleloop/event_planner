alter table public.records add column submission_id uuid;
alter table public.records add column visitor_id uuid;
alter table public.records add column discovered_at timestamptz;
alter table public.records add column was_best_on_receipt boolean not null default true;
create unique index records_submission_id_idx on public.records(submission_id);

create or replace function public.accept_planner_record(candidate jsonb)
returns boolean language plpgsql set search_path='' as $body$
declare
  event text := candidate->>'event_name';
  gem bigint := (candidate->>'gems')::bigint;
  ads boolean := (candidate->>'ad_boost')::boolean;
  rules text := candidate->>'rules_hash';
  finish numeric := (candidate->>'finish_seconds')::numeric;
  submission uuid := (candidate->>'submission_id')::uuid;
  visitor uuid := (candidate->>'visitor_id')::uuid;
  improved boolean;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.jsonb_build_array(event,gem,ads,rules)::text,0));
  -- Retries and restored copies are receipts, not new discoveries.
  if exists (select 1 from public.records r where r.submission_id=submission) then return false; end if;
  if submission is null and exists (
    select 1 from public.records r where r.event_name=event and r.gems=gem
    and r.ad_boost=ads and r.rules_hash=rules and r.schedule::jsonb=candidate->'schedule'
    and r.visitor_id is not distinct from visitor
    and r.player_name is not distinct from candidate->>'player_name'
  ) then return false; end if;
  improved := not exists (select 1 from public.records r where r.event_name=event
    and r.gems=gem and r.ad_boost=ads and r.rules_hash=rules and r.finish_seconds <= finish+0.0001);
  -- Preserve delayed/offline discoveries even when a faster upload arrived first.
  insert into public.records(event_name,gems,ad_boost,rules_hash,finish_seconds,player_name,schedule,
    submission_id,visitor_id,discovered_at,was_best_on_receipt)
  values(event,gem,ads,rules,finish,candidate->>'player_name',(candidate->'schedule')::json,
    submission,visitor,(candidate->>'discovered_at')::timestamptz,improved);
  return improved;
end;
$body$;
