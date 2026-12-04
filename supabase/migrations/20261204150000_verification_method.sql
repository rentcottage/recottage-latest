-- Migration B (phase 3, foreign guests): how an account proved who it is.
--
--   profiles.verification_method
--     'sms'    passed SMS to a Georgian (+995) number — exactly when
--              phone_verified is true; DERIVED from the flag, never set alone
--     'email'  confirmed account email + a full international number that is
--              not Georgian; set only by the server (phone-otp, service role)
--     null     neither (cannot book)
--
--   bookings.guest_verification_method
--     A copy of the guest's method taken when the booking row is inserted
--     (for the host's badge and the night-before email). Never changes after.
--
-- Not user-writable, same discipline as phone_verified (20261203160000):
--   · no column grant to anon/authenticated (profiles' grants are per column,
--     so a new column is not writable until granted — and it is not);
--     bookings has no user INSERT/UPDATE grant at all;
--   · trigger profiles_protect_phone_verification refuses a user statement
--     that changes either column, and a user changing to a different number
--     (by phone_key) loses BOTH the flag and the method;
--   · for every role: phone_verified true ⇒ method 'sms'; flag false ⇒ an
--     'sms' method is cleared.
--
-- Hard rules, as CHECK constraints (hold for every role, postgres included):
--   profiles_verification_method_values   sms | email | null
--   profiles_sms_method_is_the_flag       method = 'sms' exactly when phone_verified
--   profiles_sms_only_georgian            phone_verified ⇒ the number is +995…
--   profiles_email_method_not_georgian    method = 'email' ⇒ the number is a
--                                         full '+' international number and NOT +995
-- So an account with an SMS-verified Georgian number holds 'sms' and cannot
-- hold 'email' while it keeps that number, and a +995 number can never be on
-- the email path — whatever the writer.
--
-- Control 1 backstop (bog-payment refuses first): inserting a pay_at_property
-- booking for an email-method guest raises EMAIL_METHOD_CARD_ONLY.
--
-- Backfill: 'sms' for every phone_verified profile (43 on 2026-12-04, all
-- +995). Existing bookings keep guest_verification_method null (unknown —
-- made before this existed).
--
-- Safe to re-run. One transaction.

begin;

-- ── profiles ─────────────────────────────────────────────────────────────────

alter table public.profiles add column if not exists verification_method text;

create or replace function public.protect_phone_verification()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  -- Security invoker on purpose: current_user is the role running the
  -- statement — anon/authenticated through the Data API, service_role from
  -- the Edge Functions, postgres from migrations and the SQL editor.
  if current_user in ('anon', 'authenticated') then
    if tg_op = 'INSERT' then
      if new.phone_verified or new.verification_method is not null then
        raise exception 'phone_verified and verification_method are set by the server only'
          using errcode = '42501';
      end if;
    else
      if new.phone_verified is distinct from old.phone_verified
         or new.verification_method is distinct from old.verification_method then
        raise exception 'phone_verified and verification_method are set by the server only'
          using errcode = '42501';
      end if;
      -- A different number is a different person's proof: both go.
      if public.phone_key(new.phone) is distinct from public.phone_key(old.phone) then
        new.phone_verified := false;
        new.verification_method := null;
      end if;
    end if;
  end if;

  -- Every role: the 'sms' method is the SMS flag, nothing else.
  if new.phone_verified then
    new.verification_method := 'sms';
  elsif new.verification_method = 'sms' then
    new.verification_method := null;
  end if;

  return new;
end;
$$;

revoke all on function public.protect_phone_verification() from public, anon, authenticated;

-- (The trigger itself, BEFORE INSERT OR UPDATE FOR EACH ROW, already exists;
-- recreated so a re-run on a database without it ends in the same state.)
drop trigger if exists profiles_protect_phone_verification on public.profiles;
create trigger profiles_protect_phone_verification
  before insert or update on public.profiles
  for each row execute function public.protect_phone_verification();

-- Backfill: the trigger derives 'sms' from the flag on this update.
update public.profiles
   set verification_method = 'sms'
 where phone_verified and verification_method is distinct from 'sms';

alter table public.profiles drop constraint if exists profiles_verification_method_values;
alter table public.profiles add constraint profiles_verification_method_values
  check (verification_method in ('sms', 'email'));

alter table public.profiles drop constraint if exists profiles_sms_method_is_the_flag;
alter table public.profiles add constraint profiles_sms_method_is_the_flag
  check ((verification_method is not distinct from 'sms') = phone_verified);

alter table public.profiles drop constraint if exists profiles_sms_only_georgian;
alter table public.profiles add constraint profiles_sms_only_georgian
  check (not phone_verified or coalesce(public.phone_key(phone) like '+995%', false));

alter table public.profiles drop constraint if exists profiles_email_method_not_georgian;
alter table public.profiles add constraint profiles_email_method_not_georgian
  check (verification_method is distinct from 'email'
         or coalesce(public.phone_key(phone) like '+%' and public.phone_key(phone) not like '+995%', false));

comment on column public.profiles.verification_method is
  'How this account proved itself: sms (= phone_verified, Georgian number) | email (confirmed account email + non-Georgian international number, set by phone-otp) | null. Not user-writable (no grant; trigger profiles_protect_phone_verification); see migration 20261204150000.';

-- ── bookings ─────────────────────────────────────────────────────────────────

alter table public.bookings add column if not exists guest_verification_method text;

alter table public.bookings drop constraint if exists bookings_guest_verification_method_values;
alter table public.bookings add constraint bookings_guest_verification_method_values
  check (guest_verification_method in ('sms', 'email'));

create or replace function public.bookings_set_guest_verification_method()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    -- A record of how the guest was verified when they booked: never rewritten.
    new.guest_verification_method := old.guest_verification_method;
    return new;
  end if;

  -- Taken from the guest's profile, whatever the writer sent.
  new.guest_verification_method := (
    select p.verification_method from public.profiles p where p.id = new.customer_id
  );

  -- Control 1 (bog-payment refuses earlier; this is the backstop).
  if new.guest_verification_method = 'email' and new.payment_method = 'pay_at_property' then
    raise exception 'EMAIL_METHOD_CARD_ONLY' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function public.bookings_set_guest_verification_method() from public, anon, authenticated;

drop trigger if exists bookings_guest_verification_method on public.bookings;
create trigger bookings_guest_verification_method
  before insert or update of guest_verification_method on public.bookings
  for each row execute function public.bookings_set_guest_verification_method();

comment on column public.bookings.guest_verification_method is
  'The guest''s profiles.verification_method when the booking was made (sms | email; null = before 2026-12-04 or no account). Set by trigger bookings_guest_verification_method; never changes.';

commit;
