-- Social caption log: which hook and question each post used.
--
-- The rentcottage-reels Georgian captions (owner-approved pool,
-- config/caption-pool.yml) never reuse a hook or question within 14 days.
-- The memory for that is the posts log: record-post now also stores the ids
-- of the two lines, and caption-history reads them back.
--
-- social_record_post keeps its six parameters and gains two optional ones.
-- The old signature is dropped in the same transaction, so there is never an
-- overload for a call with named arguments to be ambiguous about, and the
-- n8n-data deployed before this migration (six named arguments) keeps working.
--
-- Safe to re-run. One transaction.

begin;

alter table ops.social_posts
  add column if not exists hook_id     text check (hook_id     is null or hook_id     ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(hook_id) <= 40),
  add column if not exists question_id text check (question_id is null or question_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(question_id) <= 40);

drop function if exists public.social_record_post(text, uuid, text, text, timestamptz, text);

create or replace function public.social_record_post(
  p_slot text, p_listing_id uuid, p_platform text, p_media_id text,
  p_posted_at timestamptz, p_run_url text default null,
  p_hook_id text default null, p_question_id text default null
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
  insert into ops.social_posts (slot, listing_id, platform, media_id, posted_at, run_url, hook_id, question_id)
  values (p_slot, p_listing_id, p_platform, p_media_id, p_posted_at, p_run_url, p_hook_id, p_question_id)
  on conflict (platform, media_id) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from ops.social_posts where platform = p_platform and media_id = p_media_id;
  end if;
  return v_id;
end;
$$;

-- The hook and question ids of every post since p_since (one row per
-- platform; the caller only needs each id's latest time).
create or replace function public.social_caption_history(p_since timestamptz)
returns table (hook_id text, question_id text, posted_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select sp.hook_id, sp.question_id, sp.posted_at
    from ops.social_posts sp
   where sp.posted_at >= p_since
     and (sp.hook_id is not null or sp.question_id is not null)
   order by sp.posted_at
$$;

revoke all on function public.social_record_post(text, uuid, text, text, timestamptz, text, text, text) from public, anon, authenticated;
revoke all on function public.social_caption_history(timestamptz) from public, anon, authenticated;
grant execute on function public.social_record_post(text, uuid, text, text, timestamptz, text, text, text) to service_role;
grant execute on function public.social_caption_history(timestamptz) to service_role;

commit;
