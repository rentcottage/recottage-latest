-- ROLLBACK of 20261204140000_phone_key_international.sql: phone_key() back to
-- the last 9 digits (production's definition before 2026-12-04, verbatim).
--
-- NOT a migration — kept outside supabase/migrations/ so no tool applies it.
-- Apply by hand only if Migration A must be undone:
--   supabase db query --linked -f supabase/rollbacks/20261204140000_phone_key_international.rollback.sql
--
-- Same shape and same check as the forward migration: drop the index, put the
-- old body back, rebuild the index, and abort (nothing applied) if going back
-- would change which accounts share a number — which it WILL once two foreign
-- numbers that share their last 9 digits are stored. Then rolling back is no
-- longer safe and needs a decision per account, not this file.

begin;

-- Profiles writes wait for the length of this transaction (milliseconds on
-- ~100 rows); taking the lock up front keeps the snapshot exact.
lock table public.profiles in share row exclusive mode;

create temp table phone_key_before on commit drop as
  select id, public.phone_key(phone) as k from public.profiles;

drop index if exists public.profiles_phone_key_idx;

create or replace function public.phone_key(p text)
returns text
language sql
immutable
as $$
  select nullif(right(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), 9), '');
$$;

create index profiles_phone_key_idx
  on public.profiles (public.phone_key(phone))
  where public.phone_key(phone) is not null;

do $$
declare
  v_nullness integer;
  v_old integer;
  v_new integer;
  v_pairs integer;
begin
  select count(*) into v_nullness
    from phone_key_before b join public.profiles p on p.id = b.id
   where (b.k is null) <> (public.phone_key(p.phone) is null);
  select count(distinct b.k), count(distinct public.phone_key(p.phone)), count(distinct (b.k, public.phone_key(p.phone)))
    into v_old, v_new, v_pairs
    from phone_key_before b join public.profiles p on p.id = b.id
   where b.k is not null;
  if v_nullness <> 0 or v_old <> v_new or v_old <> v_pairs then
    raise exception 'PHONE_KEY_ROLLBACK_CHECK: going back would change which accounts share a number (null-ness changes %, distinct old %, distinct new %, distinct pairs %) — nothing applied',
      v_nullness, v_old, v_new, v_pairs;
  end if;
  raise notice 'PHONE_KEY_ROLLBACK_CHECK ok: % numbers, % distinct lines, partition unchanged', (select count(*) from phone_key_before where k is not null), v_new;
end $$;

commit;
