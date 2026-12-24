-- Storage cleanup: photos no row uses any more are deleted from Storage.
--
--   1. QUEUE  Triggers on every table that holds photo URLs queue a path when a
--      row stops using it (photo removed or replaced, listing deleted),
--      whoever wrote the row: site, admin panel, mobile app or SQL. The daily
--      run deletes the file and its -400/-800/-1600 copies. It runs after the
--      nightly site rebuild, so no published page points at a deleted file.
--   2. SWEEP  Monthly: any object nothing references, older than 7 days (an
--      upload in the middle of an edit is never caught).
--
-- Both re-check references right before deleting, against EVERY column of every
-- table in public and ops plus auth.users, so a new table is covered without
-- touching this file. social-videos is not covered: reel-cleanup owns it.
--
-- Deleting goes through the storage-cleanup edge function (Storage API): SQL
-- deletes on storage.objects are blocked and would leave the file behind.
-- The schedule is in 20261224180100_storage_cleanup_cron.sql.
--
--   select * from ops.storage_cleanup_runs order by id desc;       -- each run
--   select * from ops.storage_deletions order by id desc;          -- each file
-- Safe to re-run.

create schema if not exists ops;

create table if not exists ops.storage_delete_queue (
  bucket_id text not null,
  name      text not null,
  source    text not null,
  queued_at timestamptz not null default now(),
  primary key (bucket_id, name)
);
create table if not exists ops.storage_cleanup_runs (
  id           bigint generated always as identity primary key,
  mode         text not null check (mode in ('queue', 'sweep')),
  dry_run      boolean not null default false,
  requested_at timestamptz not null default now(),
  finished_at  timestamptz,          -- null long after requested_at = the run failed
  candidates   integer,
  deleted      integer,
  bytes        bigint,
  error        text
);
create table if not exists ops.storage_deletions (
  id         bigint generated always as identity primary key,
  run_id     bigint not null references ops.storage_cleanup_runs(id),
  bucket_id  text not null,
  name       text not null,
  bytes      bigint,
  deleted_at timestamptz not null default now()
);
alter table ops.storage_delete_queue enable row level security;
alter table ops.storage_cleanup_runs enable row level security;
alter table ops.storage_deletions   enable row level security;
revoke all on ops.storage_delete_queue, ops.storage_cleanup_runs, ops.storage_deletions from public, anon, authenticated;

-- Everything in a text that could be a file path, as "file.ext" and "dir/file.ext".
create or replace function ops.file_keys(p_text text)
returns table (k text)
language sql immutable
set search_path = ''
as $$
  with tok as (
    select pg_catalog.rtrim(t, '.') t
      from pg_catalog.regexp_split_to_table(pg_catalog.regexp_replace(p_text, '%2F', '/', 'gi'), '[^A-Za-z0-9._/-]+') t
  )
  select pg_catalog.substring(t, '[^/]+$') from tok where t ~ '\.[A-Za-z0-9]{2,5}$'
  union
  select pg_catalog.substring(t, '[^/]+/[^/]+$') from tok where t ~ '[^/]/[^/]+\.[A-Za-z0-9]{2,5}$'
$$;

-- Every file key mentioned in any row. Excluded: the photo-size cache (it
-- remembers photos, it does not use them) and this feature's own tables.
create or replace function ops.referenced_file_keys()
returns table (k text)
language plpgsql security definer
set search_path = ''
as $$
declare r record;
begin
  for r in
    select n.nspname s, c.relname t
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and not c.relispartition
       and (n.nspname in ('public', 'ops') or (n.nspname = 'auth' and c.relname = 'users'))
       and not (n.nspname = 'ops' and c.relname in
                ('social_photo_sizes', 'storage_delete_queue', 'storage_cleanup_runs', 'storage_deletions'))
  loop
    return query execute pg_catalog.format(
      'select distinct f.k from %I.%I x cross join lateral ops.file_keys(x::text) f', r.s, r.t);
  end loop;
end;
$$;

-- Objects nothing uses. A display copy (-400/-800/-1600.webp) is in use while any
-- referenced photo has the same base name. Names with unusual characters could
-- be written differently in a URL, so they are never offered for deletion.
create or replace function ops.unreferenced_objects()
returns table (bucket_id text, name text, bytes bigint, created_at timestamptz)
language sql security definer
set search_path = ''
as $$
  with keys as materialized (select distinct k from ops.referenced_file_keys() where k is not null),
  stems as materialized (select distinct pg_catalog.regexp_replace(k, '\.[^.]*$', '') s from keys),
  obj as materialized (
    select o.bucket_id, o.name, (o.metadata->>'size')::bigint bytes, o.created_at,
           case when o.bucket_id = 'avatars' then o.name                      -- <user>/avatar.jpg
                else pg_catalog.substring(o.name, '[^/]+$') end key
      from storage.objects o
     where o.bucket_id in ('property-photos', 'experience-photos', 'avatars')
       and o.name ~ '^[A-Za-z0-9._/-]+\.[A-Za-z0-9]{2,5}$'
  ),
  -- Join keys are computed once per object, so each check below is a hash join.
  x as materialized (
    select obj.*,
           case when key ~ '-(400|800|1600)\.webp$'
                then pg_catalog.regexp_replace(key, '-(400|800|1600)\.webp$', '') end copy_of,
           pg_catalog.regexp_replace(key, '\.[^.]*$', '-400.webp')  copy_400,
           pg_catalog.regexp_replace(key, '\.[^.]*$', '-800.webp')  copy_800,
           pg_catalog.regexp_replace(key, '\.[^.]*$', '-1600.webp') copy_1600
      from obj
  )
  select x.bucket_id, x.name, x.bytes, x.created_at
    from x
   where not exists (select 1 from keys where keys.k = x.key)
     and not exists (select 1 from stems where stems.s = x.copy_of)
     -- an original whose display copy is linked directly stays too
     and not exists (select 1 from keys where keys.k = x.copy_400)
     and not exists (select 1 from keys where keys.k = x.copy_800)
     and not exists (select 1 from keys where keys.k = x.copy_1600)
$$;

-- What this run may delete. The edge function calls it immediately before.
create or replace function public.storage_cleanup_candidates(p_run_id bigint)
returns table (bucket_id text, name text, bytes bigint)
language plpgsql security definer
set search_path = ''
as $$
declare v_mode text; v_bad text;
begin
  select r.mode into v_mode from ops.storage_cleanup_runs r where r.id = p_run_id and r.finished_at is null;
  if v_mode is null then raise exception 'no open cleanup run %', p_run_id; end if;

  if v_mode = 'queue' then
    return query
      select u.bucket_id, u.name, u.bytes from ops.unreferenced_objects() u
       where exists (
         select 1 from ops.storage_delete_queue q
          where q.bucket_id = u.bucket_id and q.queued_at < now() - interval '2 hours'
            and u.name in (q.name,
                           pg_catalog.regexp_replace(q.name, '\.[^./]*$', '-400.webp'),
                           pg_catalog.regexp_replace(q.name, '\.[^./]*$', '-800.webp'),
                           pg_catalog.regexp_replace(q.name, '\.[^./]*$', '-1600.webp')));
    return;
  end if;

  create temp table if not exists _sweep (bucket_id text, name text, bytes bigint) on commit drop;
  delete from pg_temp._sweep where true;
  insert into pg_temp._sweep
    select u.bucket_id, u.name, u.bytes from ops.unreferenced_objects() u
     where u.created_at < now() - interval '7 days';
  -- Brake: a sweep that wants a large part of a bucket means the reference
  -- check no longer understands the data. Delete nothing and say so.
  select pg_catalog.string_agg(s.bucket_id || ' ' || s.n || ' of ' || t.n, ', ') into v_bad
    from (select x.bucket_id, count(*) n from pg_temp._sweep x group by 1) s
    join (select o.bucket_id, count(*) n from storage.objects o group by 1) t using (bucket_id)
   where s.n > 50 and s.n > t.n * 0.25;
  if v_bad is not null then raise exception 'sweep refused, too many candidates: %', v_bad; end if;
  return query select x.bucket_id, x.name, x.bytes from pg_temp._sweep x;
end;
$$;

-- Close the run: log each deleted file, drop queue entries that are settled.
create or replace function public.storage_cleanup_finish(p_run_id bigint, p_candidates integer, p_deleted jsonb, p_error text default null)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  insert into ops.storage_deletions (run_id, bucket_id, name, bytes)
    select p_run_id, d->>'bucket_id', d->>'name', (d->>'bytes')::bigint
      from pg_catalog.jsonb_array_elements(p_deleted) d;
  update ops.storage_cleanup_runs r
     set finished_at = now(), candidates = p_candidates, error = p_error,
         deleted = pg_catalog.jsonb_array_length(p_deleted),
         bytes = (select coalesce(sum((d->>'bytes')::bigint), 0) from pg_catalog.jsonb_array_elements(p_deleted) d)
   where r.id = p_run_id;
  delete from ops.storage_delete_queue q
   using ops.storage_cleanup_runs r
   where r.id = p_run_id and r.mode = 'queue' and not r.dry_run and p_error is null
     and q.queued_at < r.requested_at - interval '2 hours';
end;
$$;

-- Queue whatever the old row used and the new one does not. Never blocks the write.
create or replace function ops.queue_removed_photos()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare v_old text := pg_catalog.to_jsonb(old)::text; v_new text := '';
begin
  if tg_op = 'UPDATE' then v_new := pg_catalog.to_jsonb(new)::text; end if;
  insert into ops.storage_delete_queue as q (bucket_id, name, source)
    select distinct m[1], m[2], tg_table_name || ' ' || pg_catalog.lower(tg_op)
      from pg_catalog.regexp_matches(v_old, '/object/public/(property-photos|experience-photos|avatars)/([A-Za-z0-9._/-]+)', 'g') m
     where pg_catalog.strpos(v_new, m[1] || '/' || m[2]) = 0
  on conflict (bucket_id, name) do update set queued_at = now(), source = excluded.source;
  return null;
exception when others then
  raise warning 'queue_removed_photos on %: %', tg_table_name, sqlerrm;
  return null;
end;
$$;

drop trigger if exists queue_removed_photos on public.property_applications;
create trigger queue_removed_photos after delete or update of photo_urls, cover_photo_url
  on public.property_applications for each row execute function ops.queue_removed_photos();
drop trigger if exists queue_removed_photos on public.property_activities;
create trigger queue_removed_photos after delete or update of image_url
  on public.property_activities for each row execute function ops.queue_removed_photos();
drop trigger if exists queue_removed_photos on public.experiences;
create trigger queue_removed_photos after delete or update of image_url, gallery_urls
  on public.experiences for each row execute function ops.queue_removed_photos();
drop trigger if exists queue_removed_photos on public.profiles;
create trigger queue_removed_photos after delete or update of avatar_url
  on public.profiles for each row execute function ops.queue_removed_photos();

revoke all on function ops.file_keys(text), ops.referenced_file_keys(), ops.unreferenced_objects(), ops.queue_removed_photos() from public, anon, authenticated;
revoke all on function public.storage_cleanup_candidates(bigint), public.storage_cleanup_finish(bigint, integer, jsonb, text) from public, anon, authenticated;
grant execute on function public.storage_cleanup_candidates(bigint), public.storage_cleanup_finish(bigint, integer, jsonb, text) to service_role;
