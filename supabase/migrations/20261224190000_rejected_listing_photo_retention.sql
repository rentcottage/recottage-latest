-- Rejected listings: record when, and drop their photos 90 days later.
--
-- rejected_at is set by a trigger, so every path that rejects (admin panel,
-- e-mail link, SQL) records it. Leaving 'rejected' clears it. Listings rejected
-- before this migration have no date and are never touched by the rule: their
-- photos were cleared by hand on 2026-12-24.
--
-- Clearing photo_urls / cover_photo_url is enough: queue_removed_photos
-- (20261224180000) queues the files and storage-cleanup deletes them, after
-- re-checking that nothing else uses them. The listing row itself stays.
-- Safe to re-run.

alter table public.property_applications add column if not exists rejected_at timestamptz;
comment on column public.property_applications.rejected_at is
  'When status last became rejected (trigger). Photos are dropped 90 days later. Null = not rejected, or rejected before 2026-12-24.';

create or replace function ops.set_rejected_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status is distinct from 'rejected' then
    new.rejected_at := null;
  elsif tg_op = 'INSERT' or old.status is distinct from 'rejected' then
    new.rejected_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists set_rejected_at on public.property_applications;
create trigger set_rejected_at before insert or update of status
  on public.property_applications for each row execute function ops.set_rejected_at();

create or replace function ops.clear_old_rejected_photos()
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare v_n integer;
begin
  update public.property_applications
     set photo_urls = '{}', cover_photo_url = null
   where status = 'rejected'
     and rejected_at < now() - interval '90 days'
     and (coalesce(pg_catalog.cardinality(photo_urls), 0) > 0 or cover_photo_url is not null);
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;
revoke all on function ops.set_rejected_at(), ops.clear_old_rejected_photos() from public, anon, authenticated;
