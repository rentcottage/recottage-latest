-- Migration A (phase 3, foreign guests): phone_key() keys the FULL
-- international number instead of the last 9 digits — and behaves exactly as
-- today for every number already stored.
--
-- phone_key() decides "is this the same phone line?" for:
--   · trigger profiles_unique_contact (enforce_unique_contact): one account per number
--   · phone_in_use(): the sign-up and phone-otp "already registered" check
--   · trigger profiles_protect_phone_verification: changing the number clears
--     phone_verified
--   · index profiles_phone_key_idx — an expression index built on it
--
-- Old key: the last 9 digits. Every Georgian number collapses correctly, but
-- two different foreign numbers sharing their last 9 digits (or a foreign
-- number and a Georgian one) would count as the same line.
--
-- New key, '+' and the full number with the country code:
--   +<digits>                    written with + (or 00): kept as written   +447911123456
--   995 + 9 digits (12 digits)   Georgian, stored without +                 +995555123456
--   9 digits                     Georgian national number                   +995555123456
--   0 + 9 digits (10 digits)     Georgian with the old trunk 0              +995555123456
--   anything else                NOT guessed: bare digits, still compared   447911123456
--   no digits                    null (no number)
-- So every Georgian shape stored today maps to one key per line, as before;
-- foreign numbers stop colliding on their last 9 digits.
--
-- Why one transaction, drop → replace → recreate: replacing an IMMUTABLE
-- function does NOT rebuild an index built on it. A stale profiles_phone_key_idx
-- would hold old-format keys, and the uniqueness check, using the index, would
-- silently miss duplicates. So the index is dropped first and rebuilt from the
-- new function before commit; nobody ever sees the new function with the old
-- index.
--
-- The check that aborts: before anything changes, today's key for every
-- profile is snapshotted. After the replace (still inside the transaction),
-- the new keys must give exactly the same partition of accounts:
--   · no profile gains or loses a key (null-ness unchanged), and
--   · old key → new key is one-to-one over the stored numbers
--     (count distinct old = count distinct new = count distinct pairs).
-- That is precisely "no pair of accounts changes between same-number and
-- different-number". Otherwise it raises PHONE_KEY_PREFLIGHT and the whole
-- transaction — function, index and all — rolls back. Nothing is changed.
--
-- The advisory-lock key in enforce_unique_contact ('profiles_phone:' || key)
-- changes format with the key. Same transaction, so no two writers can ever
-- disagree about it.
--
-- Rollback: supabase/rollbacks/20261204140000_phone_key_international.rollback.sql (same shape,
-- same check, old body).
--
-- Safe to re-run (the second run maps every key to itself).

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
  select case
    when d = '' then null
    when t like '+%' then '+' || d                                          -- written international
    when d like '00%' and pg_catalog.length(d) > 2 then '+' || pg_catalog.substr(d, 3)  -- 00 = international prefix
    when pg_catalog.length(d) = 12 and d like '995%' then '+' || d          -- Georgian, no +
    when pg_catalog.length(d) = 9 then '+995' || d                          -- Georgian national
    when pg_catalog.length(d) = 10 and d like '0%' then '+995' || pg_catalog.substr(d, 2)  -- Georgian, trunk 0
    else d                                                                   -- not guessed
  end
  from (select pg_catalog.btrim(coalesce(p, '')) as t,
               pg_catalog.regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') as d) x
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
    raise exception 'PHONE_KEY_PREFLIGHT: the new key would change which accounts share a number (null-ness changes %, distinct old %, distinct new %, distinct pairs %) — nothing applied',
      v_nullness, v_old, v_new, v_pairs;
  end if;
  raise notice 'PHONE_KEY_PREFLIGHT ok: % numbers, % distinct lines, partition unchanged', (select count(*) from phone_key_before where k is not null), v_new;
end $$;

commit;
