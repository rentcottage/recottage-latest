-- profiles.phone_verified is written by the server only.
--
-- Until now any signed-in user could set it on their own row: `authenticated`
-- held the table-wide INSERT and UPDATE privileges (Supabase's default for
-- tables in public), and the only update policy, "Users can update own
-- profile", limits rows, not columns. One PATCH to /rest/v1/profiles with the
-- user's own session made phone_verified true without an SMS, and bog-payment
-- trusts that flag to allow a booking.
--
-- The only legitimate writer is the phone-otp Edge Function (service role),
-- after a correct SMS code: stampProfilePhone() on a profile-editor
-- verification, and the `claim` action that redeems a signup verification once
-- the account has a session. The browser no longer writes the flag anywhere.
--
-- Two layers:
--   1. Privileges. anon and authenticated lose the table-wide INSERT/UPDATE;
--      authenticated gets them back column by column, every column except
--      phone_verified. anon gets none: with no auth.uid(), RLS has never let
--      it write a profile row. A column added to profiles later is NOT
--      writable by users until it is granted here explicitly — that is the
--      point.
--   2. A trigger, in case the privilege ever comes back (a dashboard click, a
--      later `grant all`): a statement run as anon or authenticated cannot set
--      phone_verified, and a user changing their own number to a different
--      one loses the verified status, which belonged to the old number. The
--      same number in another format (phone_key, the last nine digits) keeps
--      it. service_role and postgres are not affected.
--
-- supabase/tests/db/phone_verified_test.py proves both layers locally and,
-- with --linked, checks production read-only.
--
-- Idempotent: safe to re-run.

begin;

revoke insert, update on table public.profiles from anon, authenticated;

grant insert (id, full_name, email, role, created_at, first_name, last_name, avatar_url, phone)
  on table public.profiles to authenticated;
grant update (id, full_name, email, role, created_at, first_name, last_name, avatar_url, phone)
  on table public.profiles to authenticated;

create or replace function public.protect_phone_verification()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Security invoker on purpose: current_user is the role running the
  -- statement — anon/authenticated through the Data API, service_role from
  -- the Edge Functions, postgres from migrations and the SQL editor.
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.phone_verified then
      raise exception 'phone_verified is set by the server only'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.phone_verified is distinct from old.phone_verified then
    raise exception 'phone_verified is set by the server only'
      using errcode = '42501';
  end if;

  if new.phone_verified
     and public.phone_key(new.phone) is distinct from public.phone_key(old.phone) then
    new.phone_verified := false;
  end if;

  return new;
end;
$$;

revoke all on function public.protect_phone_verification() from public, anon, authenticated;

drop trigger if exists profiles_protect_phone_verification on public.profiles;
create trigger profiles_protect_phone_verification
  before insert or update on public.profiles
  for each row execute function public.protect_phone_verification();

commit;
