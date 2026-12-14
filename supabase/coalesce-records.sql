alter table public.records add column owner_hash text;
create index records_owner_hash_idx on public.records(owner_hash);
create table public.planner_players (owner_hash text primary key, player_name text);
alter table public.planner_players enable row level security;
revoke all on public.planner_players from public, anon, authenticated;
grant all on public.planner_players to service_role;
create or replace function public.rename_planner_player(owner_hash text, new_name text)
returns void language plpgsql set search_path='' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(owner_hash, 1));
  insert into public.planner_players values(owner_hash,new_name)
  on conflict on constraint planner_players_pkey do update set player_name=excluded.player_name;
  update public.records r set player_name=new_name where r.owner_hash=rename_planner_player.owner_hash
    and r.player_name is distinct from new_name;
end; $$;
revoke all on function public.rename_planner_player(text,text) from public, anon, authenticated;
grant execute on function public.rename_planner_player(text,text) to service_role;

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
  recent_id bigint;
  owner text := candidate->>'owner_hash';
begin
  if owner is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(owner, 1));
    candidate := pg_catalog.jsonb_set(candidate, '{player_name}', coalesce(
      (select pg_catalog.to_jsonb(p.player_name) from public.planner_players p where p.owner_hash=owner), 'null'::jsonb));
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.jsonb_build_array(event,gem,ads,rules)::text,0));
  -- Retries and restored copies are receipts, not new discoveries.
  if exists (select 1 from public.records r where r.submission_id=submission) then return false; end if;
  if submission is null and exists (
    select 1 from public.records r where r.event_name=event and r.gems=gem
    and r.ad_boost=ads and r.rules_hash=rules and r.schedule::jsonb=candidate->'schedule'
    and r.visitor_id is not distinct from visitor
    and r.player_name is not distinct from candidate->>'player_name'
  ) then return false; end if;
  if exists (select 1 from public.records r where r.event_name=event and r.gems=gem
    and r.ad_boost=ads and r.rules_hash=rules and r.finish_seconds<=finish+0.0001
    and ((owner is not null and r.owner_hash=owner) or
      (owner is null and visitor is not null and r.visitor_id=visitor))) then return false; end if;
  improved := not exists (select 1 from public.records r where r.event_name=event
    and r.gems=gem and r.ad_boost=ads and r.rules_hash=rules and r.finish_seconds <= finish+0.0001);
  -- One retained best plan per browser/category in each 30-second receipt window.
  select r.id into recent_id from public.records r where r.event_name=event and r.gems=gem
    and r.ad_boost=ads and r.rules_hash=rules
    and ((owner is not null and r.owner_hash=owner) or
         (owner is null and visitor is not null and r.visitor_id=visitor))
    and r.created_at > pg_catalog.now()-interval '30 seconds'
    order by r.created_at desc limit 1;
  if recent_id is not null then
    update public.records set finish_seconds=finish, schedule=(candidate->'schedule')::json,
      submission_id=submission, discovered_at=(candidate->>'discovered_at')::timestamptz,
      was_best_on_receipt=improved
      where id=recent_id and finish_seconds>finish;
    return improved;
  end if;
  insert into public.records(event_name,gems,ad_boost,rules_hash,finish_seconds,player_name,schedule,
    submission_id,visitor_id,discovered_at,was_best_on_receipt,owner_hash)
  values(event,gem,ads,rules,finish,candidate->>'player_name',(candidate->'schedule')::json,
    submission,visitor,(candidate->>'discovered_at')::timestamptz,improved,owner);
  return improved;
end;
$body$;
