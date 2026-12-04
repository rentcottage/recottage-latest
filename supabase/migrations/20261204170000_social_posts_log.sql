-- Social posts log: what was ACTUALLY published, per platform — the memory
-- the rotation lacked (2026-12-04: the same cottage was the reel on 2 and 4
-- December; each reel day was a fresh, memoryless draw).
--
-- Written by the rentcottage-reels platform jobs after a successful publish,
-- through n8n-data's `record-post` action (same x-n8n-secret; GitHub still
-- holds no database key). Read by n8n-data's listings-for-social when a slot
-- asks for least-recently-posted ordering.
--
-- The table lives in `ops` (not exposed by the Data API). n8n-data reaches it
-- only through the two functions below, which only service_role may run.
--
-- Also: ops.social_dispatch_status no longer shows the raw dispatch inputs
-- (they said mode "dry-run" for scheduled slots that post live, because the
-- workflow ignores the mode input for scheduled runs). It now says what the
-- dispatch asked for in words, and what the posts log says actually went out.
--
-- Safe to re-run. One transaction.

begin;

create table if not exists ops.social_posts (
  id           bigint generated always as identity primary key,
  slot         text        not null check (slot in ('morning', 'evening', 'weekend', 'reel')),
  listing_id   uuid        not null,
  platform     text        not null check (platform in ('facebook', 'instagram')),
  media_id     text        not null check (media_id ~ '^[0-9_]{1,64}$'),
  posted_at    timestamptz not null,
  recorded_at  timestamptz not null default now(),
  run_url      text        check (run_url is null or run_url ~ '^https://github\.com/rentcottage/rentcottage-reels/actions/runs/[0-9]+(/attempts/[0-9]+)?$'),
  source       text        not null default 'job' check (source in ('job', 'backfill')),
  unique (platform, media_id)
);
alter table ops.social_posts enable row level security;  -- no policies: service role / SQL only
create index if not exists social_posts_slot_listing on ops.social_posts (slot, listing_id, posted_at desc);
create index if not exists social_posts_posted_at on ops.social_posts (posted_at desc);

-- Record one published post. Idempotent per (platform, media_id): a re-run
-- that records the same post again changes nothing and returns the first id.
create or replace function public.social_record_post(
  p_slot text, p_listing_id uuid, p_platform text, p_media_id text,
  p_posted_at timestamptz, p_run_url text default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  if p_posted_at is null or p_posted_at > now() + interval '5 minutes' or p_posted_at < now() - interval '7 days' then
    raise exception 'SOCIAL_POST_TIME' using errcode = '22023';
  end if;
  insert into ops.social_posts (slot, listing_id, platform, media_id, posted_at, run_url)
  values (p_slot, p_listing_id, p_platform, p_media_id, p_posted_at, p_run_url)
  on conflict (platform, media_id) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from ops.social_posts where platform = p_platform and media_id = p_media_id;
  end if;
  return v_id;
end;
$$;

-- When each listing was last posted by any of `p_slots`, counting only posts
-- before `p_before` (so a later slot that works out an earlier slot's choice
-- sees exactly the history that slot saw). One row per listing ever posted.
create or replace function public.social_last_posted(p_slots text[], p_before timestamptz)
returns table (listing_id uuid, last_posted_at timestamptz, posts bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select sp.listing_id, max(sp.posted_at), count(distinct sp.posted_at::date)
    from ops.social_posts sp
   where sp.slot = any (p_slots)
     and sp.posted_at < p_before
   group by sp.listing_id
$$;

revoke all on function public.social_record_post(text, uuid, text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.social_last_posted(text[], timestamptz) from public, anon, authenticated;
grant execute on function public.social_record_post(text, uuid, text, text, timestamptz, text) to service_role;
grant execute on function public.social_last_posted(text[], timestamptz) to service_role;

-- The dispatch status, in words. `posted` comes from the posts log: the
-- platforms that published for this slot between the dispatch and 3 h after.
drop view if exists ops.social_dispatch_status;
create view ops.social_dispatch_status as
  select l.id, l.job, l.workflow, l.requested_at,
         case when l.ok then 'accepted' when l.ok is false then 'FAILED' else 'waiting for GitHub' end as result,
         l.status_code, l.error,
         case
           when l.workflow = 'nightly-rebuild.yml' then 'rebuild'
           when l.inputs->>'trigger' = 'scheduled' then 'as scheduled (SOCIAL_LIVE decides live or dry-run)'
           else coalesce(l.inputs->>'mode', 'dry-run') || ' (manual)'
         end as asked_for,
         case
           when l.workflow <> 'social.yml' then null
           else coalesce((
             select string_agg(distinct p.platform, ' + ' order by p.platform)
               from ops.social_posts p
              where p.slot = l.inputs->>'slot'
                and p.posted_at >= l.requested_at - interval '5 minutes'
                and p.posted_at <  l.requested_at + interval '3 hours'),
             case when l.requested_at > now() - interval '30 minutes' then 'not yet' else 'nothing logged' end)
         end as posted
    from ops.social_dispatch_log l
   order by l.requested_at desc
   limit 100;

comment on table ops.social_posts is
  'Every published social post, one row per platform (rentcottage-reels platform jobs via n8n-data record-post). Read by listings-for-social for least-recently-posted ordering. Migration 20261204170000.';

commit;
