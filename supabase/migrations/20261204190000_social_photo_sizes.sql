-- Photo measurement cache for rentcottage-reels.
--
-- The reel and the Instagram copy need each listing photo's pixel size, read
-- from the file's first bytes over HTTP. Without a cache every run measured
-- every candidate again — and least-recently-posted ordering puts the ~18
-- listings whose photos are too small for a reel FIRST on every reel run.
--
-- Keyed by URL, and only for our own property-photos objects: those are
-- uploaded with upsert:false and never rewritten in place (src/lib/photoUpload.ts,
-- admin-host-actions), so a URL's size never changes — a listing whose photos
-- change has new URLs, which are measured fresh. Third-party photo URLs are
-- not cached.
--
-- Written and read only through n8n-data (record-photo-sizes / photo-sizes),
-- same x-n8n-secret: GitHub still holds no database key. A wrong row can only
-- change which cottage is chosen, never what is posted about it.
--
-- Safe to re-run. One transaction.

begin;

create table if not exists ops.social_photo_sizes (
  url          text primary key
               check (url ~ '^https://fkjkyzpunatzkovqxyzp\.supabase\.co/storage/v1/object/public/property-photos/[^?#]+$' and length(url) <= 1000),
  width        integer,
  height       integer,
  format       text,
  unreadable   text,
  measured_at  timestamptz not null default now(),
  constraint social_photo_sizes_shape check (
    (width between 1 and 100000 and height between 1 and 100000 and format in ('jpeg', 'png', 'webp') and unreadable is null)
    or (width is null and height is null and format is null and unreadable in ('empty file', 'not a readable image'))
  )
);
alter table ops.social_photo_sizes enable row level security;  -- no policies: functions below only

create or replace function public.social_photo_sizes_get(p_urls text[])
returns table (url text, width integer, height integer, format text, unreadable text)
language sql
stable
security definer
set search_path = ''
as $$
  select s.url, s.width, s.height, s.format, s.unreadable
    from ops.social_photo_sizes s
   where s.url = any (p_urls[1:200])
$$;

-- p_rows: [{url, width, height, format} | {url, unreadable}]. First measurement
-- wins (the file cannot change). Returns how many rows were new.
create or replace function public.social_photo_sizes_put(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 200 then
    raise exception 'SOCIAL_PHOTO_SIZES_SHAPE' using errcode = '22023';
  end if;
  insert into ops.social_photo_sizes (url, width, height, format, unreadable)
  select r->>'url', (r->>'width')::integer, (r->>'height')::integer, r->>'format', r->>'unreadable'
    from jsonb_array_elements(p_rows) r
  on conflict (url) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.social_photo_sizes_get(text[]) from public, anon, authenticated;
revoke all on function public.social_photo_sizes_put(jsonb) from public, anon, authenticated;
grant execute on function public.social_photo_sizes_get(text[]) to service_role;
grant execute on function public.social_photo_sizes_put(jsonb) to service_role;

comment on table ops.social_photo_sizes is
  'Pixel size of each property-photos object, measured once by rentcottage-reels (n8n-data record-photo-sizes). Immutable per URL. Migration 20261204190000.';

commit;
