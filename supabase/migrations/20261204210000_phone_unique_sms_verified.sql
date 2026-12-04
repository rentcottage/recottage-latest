-- Phase 3, owner decision 2026-12-04: one account per number applies to
-- SMS-VERIFIED numbers only. An unverified number, and an email-method
-- (international) number, reserves nothing.
--
-- Before: any number typed on a profile reserved it — so an unverified
-- account could squat a number its real holder later wanted to verify, and a
-- foreign guest could be refused because someone else had typed that number.
-- The SMS proof is what makes a number an identity, so it is the only thing
-- that now holds one.
--
--   · enforce_unique_contact(): the phone check runs only when the row ends up
--     phone_verified, and compares only against other phone_verified rows.
--     The email check is unchanged.
--   · its trigger now also fires on a change of phone_verified alone (before:
--     only `UPDATE OF phone, email`), so a row becoming verified is checked
--     even if the statement does not mention phone.
--     Trigger order is by name: profiles_protect_phone_verification runs
--     first, so the check sees the final phone_verified (a user-role number
--     change has already cleared it).
--   · phone_in_use(): true only for a number another account has SMS-verified.
--     Its callers: sign-up availability (admin-user-management), phone-otp
--     before stamping a verified number, and phone-otp set-international —
--     where it is now always false (a foreign number cannot be SMS-verified:
--     profiles_sms_only_georgian), i.e. email-method numbers reserve nothing.
--
-- Existing pairs: 3 numbers were already SMS-verified on two accounts each
-- (from before the unique-contact trigger; listed in docs/STATE.md). They are
-- grandfathered, not unverified: the trigger checks only a row that BECOMES
-- verified or changes its verified number, so it never touches them, and
-- which account keeps the number is the owner's call. A NOTICE counts them.
--
-- Safe to re-run. One transaction.

begin;

do $$
declare
  v_dups integer;
begin
  select count(*) into v_dups from (
    select public.phone_key(phone) from public.profiles
     where phone_verified and public.phone_key(phone) is not null
     group by 1 having count(*) > 1) d;
  if v_dups > 0 then
    raise notice 'PHONE_UNIQUE_GRANDFATHERED: % number(s) are SMS-verified on more than one account; left as they are', v_dups;
  end if;
end;
$$;

create or replace function public.enforce_unique_contact()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  new_phone text := public.phone_key(new.phone);
  old_phone text := case when tg_op = 'UPDATE' then public.phone_key(old.phone) else null end;
  was_verified boolean := case when tg_op = 'UPDATE' then coalesce(old.phone_verified, false) else false end;
  new_email text := nullif(lower(btrim(coalesce(new.email, ''))), '');
  old_email text := case when tg_op = 'UPDATE' then nullif(lower(btrim(coalesce(old.email, ''))), '') else null end;
begin
  -- Only an SMS-verified number is held, and only against other verified ones.
  if coalesce(new.phone_verified, false) and new_phone is not null
     and (new_phone is distinct from old_phone or not was_verified) then
    perform pg_advisory_xact_lock(hashtext('profiles_phone:' || new_phone));
    if exists (
      select 1 from public.profiles
      where id <> new.id and phone_verified and public.phone_key(phone) = new_phone
    ) then
      raise exception 'This phone number is already registered to another account.'
        using errcode = '23505';
    end if;
  end if;

  if new_email is not null and new_email is distinct from old_email then
    perform pg_advisory_xact_lock(hashtext('profiles_email:' || new_email));
    if exists (
      select 1 from public.profiles
      where id <> new.id and nullif(lower(btrim(coalesce(email, ''))), '') = new_email
    ) then
      raise exception 'This email address is already registered to another account.'
        using errcode = '23505';
    end if;
  end if;

  return new;
end;
$function$;

drop trigger if exists profiles_unique_contact on public.profiles;
create trigger profiles_unique_contact
  before insert or update of phone, email, phone_verified on public.profiles
  for each row execute function public.enforce_unique_contact();

create or replace function public.phone_in_use(p text, exclude_user uuid default null::uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1
    from public.profiles
    where phone_verified
      and public.phone_key(phone) is not null
      and public.phone_key(phone) = public.phone_key(p)
      and (exclude_user is null or id <> exclude_user)
  );
$function$;

comment on function public.phone_in_use(text, uuid) is
  'True only if another account has SMS-verified this number (migration 20261204210000). Unverified and email-method numbers reserve nothing.';

commit;
