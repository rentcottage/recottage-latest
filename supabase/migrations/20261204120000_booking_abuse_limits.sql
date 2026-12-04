-- Booking abuse limits (controls 2–5 of the 2026-12-04 fake-booking review,
-- docs/STATE.md). All enforced inside create_booking_checked(), the one
-- function every booking insert goes through, under per-account and per-IP
-- advisory locks, so two parallel requests cannot both slip under a limit.
--
--   ACCOUNT_BLOCKED          an admin banned the session's email
--                            (blocked_emails.kind = 'admin_ban'; bounce
--                            suppression and cleanup entries do not block)
--   BOOKING_RATE_LIMITED     ≥ 5 bookings created by this account in the last
--                            hour, or ≥ 10 from this client IP (hashed)
--   BOOKING_PAUSED           3 abandoned card orders within 24 h → no new
--                            booking for 24 h after the third one
--   UNPAID_LIMIT             the account already holds its maximum of live
--                            unpaid bookings: 3 for an SMS-verified account,
--                            1 otherwise (the phase-3 email-method guest).
--                            A confirmed pay-at-property stay counts only from
--                            30 days before check-in; an SMS account's own card
--                            holds never count (abandoned + rate limits cover them)
--
-- Every refusal is raised with errcode P0001; the message is the code above
-- and DETAIL is JSON ({"retry_at": iso} or {"limit": n}) for bog-payment to
-- pass on, so the guest is told when they can try again.
--
-- Bookings by an approved travel agency (corporate_id set, validated by
-- bog-payment against corporate_applications) are exempt from the rate,
-- abandoned and unpaid limits: one agency books for many clients. The
-- blocklist still applies to them.
--
-- The client IP is never stored. bog-payment sends an HMAC-SHA256 of it keyed
-- with the BOOKING_IP_PEPPER secret; it is kept in booking_client_meta, a
-- service-role-only table, NOT on bookings — hosts and guests can SELECT their
-- bookings rows, so a column there would be readable by them.
--
-- TEST HATCH: bog-payment passes p_test_hatch_skip_limits = true for account
-- ids listed in its BOOKING_LIMITS_TEST_HATCH_ACCOUNTS secret (never from a
-- user-writable column). It skips the rate, abandoned and unpaid limits — not
-- the blocklist — and every use is recorded in booking_limit_test_hatch_uses.
--
-- Safe to re-run. Service role only. One transaction: the old one-argument
-- create_booking_checked is dropped and its replacement created atomically.

begin;

-- ── Hashed client IP per booking (control 5) ──────────────────────────────────
create table if not exists public.booking_client_meta (
  booking_id uuid primary key references public.bookings(id) on delete cascade,
  ip_hash    text not null check (ip_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
create index if not exists booking_client_meta_ip_time
  on public.booking_client_meta (ip_hash, created_at desc);
alter table public.booking_client_meta enable row level security;  -- no policies
revoke all on table public.booking_client_meta from public, anon, authenticated;
grant select, insert, delete on table public.booking_client_meta to service_role;
comment on table public.booking_client_meta is
  'Peppered HMAC of the client IP that created each booking (raw IPs are never stored). Service role only; feeds the per-IP booking rate limit and later abuse investigation.';

-- Counting an account''s recent bookings.
create index if not exists bookings_customer_created
  on public.bookings (customer_id, created_at desc) where customer_id is not null;

-- ── blocked_emails: why each entry exists ──────────────────────────────────────
-- The table is two things: admin bans, and email-bounce suppression written by
-- four mailer functions. All writers upsert on email, so a later bounce used
-- to overwrite an admin ban's source. kind records the why; only admin_ban
-- blocks bookings; every entry still suppresses email, as before.
alter table public.blocked_emails add column if not exists kind text;
update public.blocked_emails
   set kind = case
                when source in ('deleted_from_supabase', 'manual_block')
                     and pg_catalog.btrim(coalesce(blocked_reason, '')) = 'unconfirmed' then 'admin_cleanup'
                when source in ('deleted_from_supabase', 'manual_block') then 'admin_ban'
                else 'bounce'
              end
 where kind is null;
alter table public.blocked_emails alter column kind set not null;
alter table public.blocked_emails drop constraint if exists blocked_emails_kind_check;
alter table public.blocked_emails add constraint blocked_emails_kind_check
  check (kind in ('admin_ban', 'admin_cleanup', 'bounce'));
comment on column public.blocked_emails.kind is
  'admin_ban (blocks bookings) | admin_cleanup (housekeeping delete; does not block) | bounce (mail suppression only). Set by trigger blocked_emails_kind from source; a bounce never downgrades an admin entry.';

create or replace function public.blocked_emails_set_kind()
returns trigger language plpgsql set search_path = ''
as $$
declare
  v_admin boolean := new.source in ('deleted_from_supabase', 'manual_block');
begin
  if tg_op = 'INSERT' then
    new.kind := coalesce(new.kind, case when v_admin then 'admin_ban' else 'bounce' end);
    return new;
  end if;
  if v_admin then
    -- An admin delete/block (re)bans, whatever the row was before.
    new.kind := 'admin_ban';
  elsif old.kind <> 'bounce' then
    -- A bounce landing on an admin entry keeps the admin's kind, source,
    -- reason and date; only the bounce type is updated.
    new.kind := old.kind;
    new.source := old.source;
    new.blocked_reason := old.blocked_reason;
    new.blocked_at := old.blocked_at;
  else
    new.kind := coalesce(new.kind, old.kind);
  end if;
  return new;
end $$;
drop trigger if exists blocked_emails_kind on public.blocked_emails;
create trigger blocked_emails_kind before insert or update on public.blocked_emails
  for each row execute function public.blocked_emails_set_kind();
revoke all on function public.blocked_emails_set_kind() from public, anon, authenticated;

-- ── TEST HATCH audit: every booking that skipped the limits ───────────────────
create table if not exists public.booking_limit_test_hatch_uses (
  booking_id  uuid primary key references public.bookings(id) on delete cascade,
  customer_id uuid not null,
  used_at     timestamptz not null default now()
);
alter table public.booking_limit_test_hatch_uses enable row level security;  -- no policies
revoke all on table public.booking_limit_test_hatch_uses from public, anon, authenticated;
grant select, insert on table public.booking_limit_test_hatch_uses to service_role;
comment on table public.booking_limit_test_hatch_uses is
  'TEST HATCH audit: bookings created with the abuse limits skipped because the account is in the BOOKING_LIMITS_TEST_HATCH_ACCOUNTS bog-payment secret. Should only ever contain the owner''s test accounts.';

-- ── Lock keys ─────────────────────────────────────────────────────────────────
create or replace function public.booking_account_lock_key(p_customer uuid)
returns bigint language sql immutable set search_path = ''
as $$ select pg_catalog.hashtextextended('rentcottage:booking-account:' || p_customer::text, 0) $$;

create or replace function public.booking_ip_lock_key(p_ip_hash text)
returns bigint language sql immutable set search_path = ''
as $$ select pg_catalog.hashtextextended('rentcottage:booking-ip:' || p_ip_hash, 0) $$;

-- ── The limits, as one function (caller holds the account and IP locks) ───────
-- Raises on the first limit hit; returns nothing otherwise.
drop function if exists public.assert_booking_allowed(uuid, text, text, boolean);
drop function if exists public.assert_booking_allowed(uuid, text, text, boolean, boolean);
create or replace function public.assert_booking_allowed(p_customer uuid, p_email text, p_ip_hash text, p_corporate boolean, p_test_hatch_skip_limits boolean, p_new_status text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_now      timestamptz := pg_catalog.now();
  v_today    date := (pg_catalog.timezone('Asia/Tbilisi', pg_catalog.now()))::date;
  v_count    integer;
  v_oldest   timestamptz;
  v_until    timestamptz;
  v_limit    integer;
  v_sms      boolean;
begin
  -- Control 4: admin bans only (unblock-email lifts it). Bounce suppression
  -- and cleanup entries do not stop anyone booking.
  if p_email is not null and exists (
       select 1 from public.blocked_emails be
        where be.kind = 'admin_ban'
          and pg_catalog.lower(pg_catalog.btrim(be.email)) = pg_catalog.lower(pg_catalog.btrim(p_email))) then
    raise exception 'ACCOUNT_BLOCKED' using errcode = 'P0001';
  end if;

  -- Agencies book for many clients; the TEST HATCH is the owner's test accounts.
  if p_corporate or p_test_hatch_skip_limits then
    return;
  end if;

  -- Control 3a: per account, 5 bookings per rolling hour.
  select count(*), min(b.created_at) into v_count, v_oldest
    from (select created_at from public.bookings
           where customer_id = p_customer and created_at > v_now - interval '1 hour'
           order by created_at desc limit 5) b;
  if v_count >= 5 then
    raise exception 'BOOKING_RATE_LIMITED' using errcode = 'P0001',
      detail = pg_catalog.jsonb_build_object('scope', 'account', 'retry_at', v_oldest + interval '1 hour')::text;
  end if;

  -- Control 3b: per hashed client IP, 10 bookings per rolling hour.
  if p_ip_hash is not null then
    select count(*), min(m.created_at) into v_count, v_oldest
      from (select created_at from public.booking_client_meta
             where ip_hash = p_ip_hash and created_at > v_now - interval '1 hour'
             order by created_at desc limit 10) m;
    if v_count >= 10 then
      raise exception 'BOOKING_RATE_LIMITED' using errcode = 'P0001',
        detail = pg_catalog.jsonb_build_object('scope', 'ip', 'retry_at', v_oldest + interval '1 hour')::text;
    end if;
  end if;

  -- Control 3c: 3 abandoned card orders within any 24 h → refused for 24 h
  -- after the third. "Abandoned" = a pay_now order that never got paid:
  -- payment_failed (BOG declined/expired, or our 20-minute hold released),
  -- a pending_payment hold already past its 20 minutes, or cancelled unpaid.
  with abandoned as (
    select b.created_at
      from public.bookings b
     where b.customer_id = p_customer
       and b.payment_method = 'pay_now'
       and b.created_at > v_now - interval '48 hours'
       and (   b.status = 'payment_failed'
            or (b.status = 'pending_payment' and b.created_at < v_now - interval '20 minutes')
            or (b.status = 'cancelled' and coalesce(b.payment_status, '') not in ('paid', 'refund_pending', 'refunded')))
  )
  select max(a.created_at) + interval '24 hours' into v_until
    from abandoned a
   where (select count(*) from abandoned x
           where x.created_at <= a.created_at and x.created_at > a.created_at - interval '24 hours') >= 3;
  if v_until is not null and v_until > v_now then
    raise exception 'BOOKING_PAUSED' using errcode = 'P0001',
      detail = pg_catalog.jsonb_build_object('retry_at', v_until)::text;
  end if;

  -- Control 2: live unpaid bookings. Unpaid = still occupying dates, stay not
  -- over, and not paid. Counted:
  --   · requests awaiting the host (pending, pending_host_approval);
  --   · confirmed unpaid stays, but only from 30 days before check-in — a
  --     guest with two summer stays booked can still book this weekend;
  --   · card holds inside their 20 minutes — for email-method accounts only.
  --     An SMS account's card holds are covered by the rate and abandoned
  --     limits instead: they are not counted, and a NEW card booking by an
  --     SMS account is not checked here, so unpaid stays never block paying
  --     by card.
  select coalesce(p.phone_verified, false) into v_sms
    from public.profiles p where p.id = p_customer;
  v_sms := coalesce(v_sms, false);
  if v_sms and p_new_status = 'pending_payment' then
    return;
  end if;
  v_limit := case when v_sms then 3 else 1 end;
  select count(*) into v_count
    from public.bookings b
   where b.customer_id = p_customer
     and b.check_out > v_today
     and coalesce(b.payment_status, '') <> 'paid'
     and (   b.status in ('pending', 'pending_host_approval')
          or (b.status = 'confirmed' and b.check_in <= v_today + 30)
          or (not v_sms and b.status = 'pending_payment' and b.created_at >= v_now - interval '20 minutes'));
  if v_count >= v_limit then
    raise exception 'UNPAID_LIMIT' using errcode = 'P0001',
      detail = pg_catalog.jsonb_build_object('limit', v_limit)::text;
  end if;
end $$;

-- ── create_booking_checked, now with the limits ───────────────────────────────
-- The one-argument version is replaced by a two-argument one whose second
-- argument defaults to null, so an rpc call that sends only p_booking (the
-- bog-payment already deployed) resolves to it unchanged — minus the IP limit.
drop function if exists public.create_booking_checked(jsonb);
drop function if exists public.create_booking_checked(jsonb, text);

create or replace function public.create_booking_checked(
  p_booking jsonb,
  p_client_ip_hash text default null,
  p_test_hatch_skip_limits boolean default false  -- TEST HATCH, see header
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_property text;
  v_check_in date := (p_booking ->> 'check_in')::date;
  v_check_out date := (p_booking ->> 'check_out')::date;
  v_status text := p_booking ->> 'status';
  v_customer uuid;
  v_ip_hash text := nullif(p_client_ip_hash, '');
  v_cols text;
  v_row jsonb;
begin
  -- Normalize any uuid spelling (case, braces, no hyphens) to canonical text;
  -- anything that is not a uuid is rejected.
  begin
    v_property := (nullif(pg_catalog.btrim(p_booking ->> 'property_id'), ''))::uuid::text;
    v_customer := (nullif(pg_catalog.btrim(p_booking ->> 'customer_id'), ''))::uuid;
  exception when invalid_text_representation then
    raise exception 'INVALID_BOOKING' using errcode = 'P0001';
  end;
  p_booking := pg_catalog.jsonb_set(p_booking, '{property_id}', pg_catalog.to_jsonb(v_property));

  if v_property is null or v_check_in is null or v_check_out is null or v_check_out <= v_check_in then
    raise exception 'INVALID_BOOKING' using errcode = 'P0001';
  end if;
  if v_status is null or v_status not in ('confirmed', 'pending', 'pending_host_approval', 'pending_payment') then
    raise exception 'INVALID_BOOKING' using errcode = 'P0001';
  end if;
  -- Every booking belongs to a signed-in account (bog-payment takes it from
  -- the verified session); the limits are per account, so none means refuse.
  if v_customer is null then
    raise exception 'INVALID_BOOKING' using errcode = 'P0001';
  end if;
  if v_ip_hash is not null and v_ip_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_BOOKING' using errcode = 'P0001';
  end if;

  -- Lock order everywhere: account → IP → property. Nothing else takes the
  -- account or IP lock, and the property lock is always last, so no cycle.
  perform pg_catalog.pg_advisory_xact_lock(public.booking_account_lock_key(v_customer));
  if v_ip_hash is not null then
    perform pg_catalog.pg_advisory_xact_lock(public.booking_ip_lock_key(v_ip_hash));
  end if;

  perform public.assert_booking_allowed(
    v_customer, p_booking ->> 'user_email', v_ip_hash,
    nullif(pg_catalog.btrim(p_booking ->> 'corporate_id'), '') is not null,
    coalesce(p_test_hatch_skip_limits, false),
    v_status);

  perform pg_catalog.pg_advisory_xact_lock(public.booking_dates_lock_key(v_property));
  perform public.release_expired_holds(v_property);

  if not public.booking_dates_free(v_property, v_check_in, v_check_out) then
    raise exception 'DATES_UNAVAILABLE' using errcode = 'P0001';
  end if;

  select string_agg(pg_catalog.quote_ident(a.attname), ', ' order by a.attnum)
    into v_cols
    from pg_catalog.pg_attribute a
   where a.attrelid = 'public.bookings'::regclass
     and a.attnum > 0 and not a.attisdropped
     and p_booking ? a.attname
     and a.attname not in ('id', 'created_at');

  begin
    execute pg_catalog.format(
      'insert into public.bookings (%1$s) select %1$s from pg_catalog.jsonb_populate_record(null::public.bookings, $1) returning pg_catalog.to_jsonb(bookings.*)',
      v_cols)
      into v_row
      using p_booking;
  exception when exclusion_violation then
    raise exception 'DATES_UNAVAILABLE' using errcode = 'P0001';
  end;

  if v_ip_hash is not null then
    insert into public.booking_client_meta (booking_id, ip_hash)
    values ((v_row ->> 'id')::uuid, v_ip_hash);
  end if;
  if coalesce(p_test_hatch_skip_limits, false) then
    insert into public.booking_limit_test_hatch_uses (booking_id, customer_id)
    values ((v_row ->> 'id')::uuid, v_customer);
  end if;
  return v_row;
end $$;

-- ── Privileges: service role only ─────────────────────────────────────────────
revoke all on function public.booking_account_lock_key(uuid) from public, anon, authenticated;
revoke all on function public.booking_ip_lock_key(text) from public, anon, authenticated;
revoke all on function public.assert_booking_allowed(uuid, text, text, boolean, boolean, text) from public, anon, authenticated;
revoke all on function public.create_booking_checked(jsonb, text, boolean) from public, anon, authenticated;
grant execute on function public.create_booking_checked(jsonb, text, boolean) to service_role;

commit;

notify pgrst, 'reload schema';
