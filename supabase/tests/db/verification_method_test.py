#!/usr/bin/env python3
"""Tests for supabase/migrations/20261204150000_verification_method.sql (Migration B).

LOCAL, disposable PostgreSQL 17 only:

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/verification_method_test.py

Builds the database as production is before Migration B (bootstrap,
prod_structure, production's phone machinery, the phone_verified grants
migration, Migration A, the booking migrations, bookings with no user write
grant), seeds profiles, applies Migration B (twice) and checks:

  · backfill: every phone_verified profile → 'sms', nobody else gets a method;
  · users (authenticated/anon) cannot write either column, through grants or
    the trigger; changing to a different number clears flag AND method,
    re-spelling the same number keeps them;
  · the server (service_role) and postgres: 'sms' follows the flag only;
    'email' only on a full '+' non-Georgian number; an SMS-verified Georgian
    account cannot be switched to 'email'; +995 never takes 'email';
  · bookings copy the guest's method at insert (whatever the writer sends),
    never change it afterwards; an email-method guest cannot be inserted as
    pay_at_property (EMAIL_METHOD_CARD_ONLY), through create_booking_checked too.
Exit 0 = all pass.
"""
import os
import subprocess
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
MIG = os.path.join(ROOT, 'supabase', 'migrations')
PSQL = os.environ.get('PSQL', 'psql')
DB = os.environ.get('RC_VERIFICATION_METHOD_DB', 'rc_verification_method_test')
MIGRATION_B = os.environ.get('RC_VERIFICATION_METHOD_MIGRATION') or os.path.join(MIG, '20261204150000_verification_method.sql')
SETUP = [
    os.path.join(HERE, 'bootstrap.sql'),
    os.path.join(HERE, 'prod_structure.sql'),
    os.path.join(HERE, 'phone_key_prod_before.sql'),
    os.path.join(MIG, '20261203160000_profiles_phone_verified_server_only.sql'),
    os.path.join(MIG, '20261204140000_phone_key_international.sql'),
    os.path.join(MIG, '20260917160000_booking_no_overlap.sql'),
    os.path.join(MIG, '20261204120000_booking_abuse_limits.sql'),
    os.path.join(MIG, '20261204130000_blocked_emails_cleanup_kind.sql'),
]
# Production: bookings has no INSERT/UPDATE grant for anon/authenticated.
BOOKINGS_GRANTS_AS_PROD = 'revoke insert, update on table public.bookings from anon, authenticated;'

FAILED = []


def args(db):
    return [PSQL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', os.environ.get('PGUSER', 'postgres'), '-d', db]


def run(sql, db=DB):
    return subprocess.run(args(db), input=sql, capture_output=True, text=True)


def q(sql):
    p = run(sql)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip()[:400])
    return p.stdout.strip()


def run_file(path):
    return subprocess.run(args(DB) + ['-f', path], capture_output=True, text=True)


def check(cond, label):
    print(('  ok   ' if cond else '  FAIL ') + label, flush=True)
    if not cond:
        FAILED.append(label)


def fresh():
    run(f'drop database if exists {DB}', db='postgres')
    p = run(f'create database {DB}', db='postgres')
    assert p.returncode == 0, p.stderr
    for f in SETUP:
        p = run_file(f)
        assert p.returncode == 0, f'{os.path.basename(f)}: {p.stderr[:400]}'
    q(BOOKINGS_GRANTS_AS_PROD)


def add(phone, verified=False):
    pid = str(uuid.uuid4())
    ph = 'null' if phone is None else f"'{phone}'"
    q(f"insert into public.profiles (id, email, phone, phone_verified) values ('{pid}', '{pid}@example.test', {ph}, {str(verified).lower()})")
    return pid


def method(pid):
    return q(f"select coalesce(verification_method, '∅') || '|' || case when phone_verified then 't' else 'f' end from public.profiles where id = '{pid}'")


def as_role(role, sql):
    return run(f'set role {role};\n{sql}')


def failed_with(p, *needles):
    return p.returncode != 0 and any(n in p.stderr for n in needles)


def book(cid, pay='pay_now', sent_method=None, via_rpc=False):
    """Insert a booking for cid; returns (process, booking id or None)."""
    bid = str(uuid.uuid4())
    off = abs(hash(bid)) % 3000 + 10
    status, ps = ('pending_payment', 'pending_payment') if pay == 'pay_now' else ('pending_host_approval', 'pending_on_arrival')
    gm = 'null' if sent_method is None else f"'{sent_method}'"
    cust = 'null' if cid is None else f"'{cid}'"
    if via_rpc:
        obj = (f"jsonb_build_object('id', '{bid}', 'property_id', '{uuid.uuid4()}', 'status', '{status}', 'payment_status', '{ps}', "
               f"'payment_method', '{pay}', 'user_email', 'g@example.test', 'property_title', 'T', 'guests', 1, 'total_price', 100, "
               f"'customer_id', {cust}, 'guest_verification_method', {gm}, "
               f"'check_in', (current_date + {off})::text, 'check_out', (current_date + {off + 2})::text)")
        p = run(f"select public.create_booking_checked({obj}, null, true) ->> 'id';")
        return p, (p.stdout.strip() or None) if p.returncode == 0 else None
    p = run(f"insert into public.bookings (id, property_id, check_in, check_out, status, payment_status, payment_method, user_email, property_title, total_price, customer_id, guest_verification_method) "
            f"values ('{bid}', '{uuid.uuid4()}', current_date + {off}, current_date + {off + 2}, '{status}', '{ps}', '{pay}', 'g@example.test', 'T', 100, {cust}, {gm}) returning id")
    return p, (bid if p.returncode == 0 else None)


def booking_method(bid):
    return q(f"select coalesce(guest_verification_method, '∅') from public.bookings where id = '{bid}'")


def main():
    fresh()
    # Production-like profiles before Migration B: verified Georgian numbers in
    # the stored shapes, unverified ones, no number.
    v1 = add('995555100001', True)
    v2 = add('+995 555 100 002', True)
    v3 = add('555100003', True)
    u1 = add('995555100004')
    u2 = add(None)

    print('apply (twice) and backfill')
    p = run_file(MIGRATION_B)
    check(p.returncode == 0, f'Migration B applies ({p.stderr.strip()[-200:]})')
    p = run_file(MIGRATION_B)
    check(p.returncode == 0, f'Migration B re-runs cleanly ({p.stderr.strip()[-200:]})')
    check([method(x) for x in (v1, v2, v3)] == ['sms|t'] * 3, 'every phone_verified profile → sms')
    check([method(x) for x in (u1, u2)] == ['∅|f'] * 2, 'unverified profiles → no method')

    print('users cannot write the columns')
    for role in ('anon', 'authenticated'):
        for priv in ('INSERT', 'UPDATE'):
            check(q(f"select has_column_privilege('{role}', 'public.profiles', 'verification_method', '{priv}')") == 'f', f'{role} has no {priv} on profiles.verification_method')
            check(q(f"select has_column_privilege('{role}', 'public.bookings', 'guest_verification_method', '{priv}')") == 'f', f'{role} has no {priv} on bookings.guest_verification_method')
    p = as_role('authenticated', f"update public.profiles set verification_method = 'email' where id = '{u1}'")
    check(failed_with(p, 'permission denied', 'server only'), 'authenticated: UPDATE verification_method refused')
    p = as_role('authenticated', f"insert into public.profiles (id, email, phone, verification_method) values ('{uuid.uuid4()}', 'n@x.test', '+44 7911 000001', 'email')")
    check(failed_with(p, 'permission denied', 'server only'), 'authenticated: INSERT with verification_method refused')
    # Even with the grant back (the trigger is the second wall):
    q('grant update (verification_method) on public.profiles to authenticated')
    p = as_role('authenticated', f"update public.profiles set verification_method = 'email' where id = '{u1}'")
    check(failed_with(p, 'server only') and method(u1) == '∅|f', 'with the grant restored, the trigger still refuses it (42501)')
    q('revoke update (verification_method) on public.profiles from authenticated')

    print('changing the number clears the proof; re-spelling keeps it')
    q(f"set role authenticated; update public.profiles set phone = '+995 555 100 001' where id = '{v1}'")
    check(method(v1) == 'sms|t', 're-spelling the same Georgian number keeps sms')
    q(f"set role authenticated; update public.profiles set phone = '+44 7911 100001' where id = '{v1}'")
    check(method(v1) == '∅|f', 'an SMS account changing to a foreign number loses flag AND method (it starts from nothing)')
    e1 = add('+44 7911 200001')
    q(f"set role service_role; update public.profiles set verification_method = 'email' where id = '{e1}'")
    check(method(e1) == 'email|f', 'service role sets email on a full + foreign number')
    q(f"set role authenticated; update public.profiles set phone = '+44 7911 200001 ' where id = '{e1}'")
    check(method(e1) == 'email|f', 'email method kept when the user re-spells the same number')
    q(f"set role authenticated; update public.profiles set phone = '+33 6 12 34 56 78' where id = '{e1}'")
    check(method(e1) == '∅|f', 'email method cleared when the user changes the number')

    print('server rules: sms is the flag; email never on +995')
    for i, role in enumerate(('service_role', 'postgres')):
        p = run(f"set role {role}; update public.profiles set verification_method = 'email' where id = '{v2}'")
        check(method(v2) == 'sms|t', f'{role}: an SMS-verified Georgian account stays sms when told email (no switch)')
        p = run(f"set role {role}; update public.profiles set verification_method = 'email', phone_verified = false where id = '{v2}'")
        check(failed_with(p, 'profiles_email_method_not_georgian') and method(v2) == 'sms|t', f'{role}: dropping the flag to take email on a +995 number is refused')
        g = add(f'59910000{i}')
        p = run(f"set role {role}; update public.profiles set verification_method = 'email' where id = '{g}'")
        check(failed_with(p, 'profiles_email_method_not_georgian') and method(g) == '∅|f', f'{role}: an unverified +995 number cannot take email')
        p = run(f"set role {role}; insert into public.profiles (id, email, phone, verification_method) values ('{uuid.uuid4()}', '{uuid.uuid4()}@x.test', '+995 599 100 01{i}', 'email')")
        check(failed_with(p, 'profiles_email_method_not_georgian'), f'{role}: INSERT of a +995 email-method profile refused')
        bare = add(f'44791130000{i}')
        p = run(f"set role {role}; update public.profiles set verification_method = 'email' where id = '{bare}'")
        check(failed_with(p, 'profiles_email_method_not_georgian'), f'{role}: email refused for a number not written in full + form')
        f = add(f'+44 7911 40000{i}')
        p = run(f"set role {role}; update public.profiles set phone_verified = true where id = '{f}'")
        check(failed_with(p, 'profiles_sms_only_georgian') and method(f) == '∅|f', f'{role}: phone_verified on a foreign number refused')
        p = run(f"set role {role}; update public.profiles set verification_method = 'sms' where id = '{u1}'")
        check(method(u1) == '∅|f', f'{role}: sms cannot be set without the flag (derived away)')
    q(f"update public.profiles set phone_verified = false where id = '{v3}'")
    check(method(v3) == '∅|f', 'clearing the flag clears sms')
    q(f"update public.profiles set phone_verified = true where id = '{v3}'")
    check(method(v3) == 'sms|t', 'the trigger sets sms whenever phone_verified becomes true (phone-otp needs no change)')
    e2 = add('+1 202 555 0143')
    q(f"set role service_role; update public.profiles set verification_method = 'email' where id = '{e2}'")
    q(f"set role service_role; update public.profiles set phone = '+995 555 100 020', phone_verified = true where id = '{e2}'")
    check(method(e2) == 'sms|t', 'an email account that passes SMS on a Georgian number becomes sms')
    n = q(f"set role service_role; insert into public.profiles (id, email, phone, phone_verified) values ('{uuid.uuid4()}', 'ins@x.test', '+995 555 100 030', true) returning verification_method")
    check(n == 'sms', 'INSERT with phone_verified true (server) → sms')

    print('bookings copy the method at insert, never change')
    e3 = add('+44 7911 500001')
    q(f"update public.profiles set verification_method = 'email' where id = '{e3}'")
    p, b = book(v2, sent_method='email')
    check(b and booking_method(b) == 'sms', 'sms guest → sms, even when the writer sends email')
    p, b = book(e3, sent_method='sms')
    check(b and booking_method(b) == 'email', 'email guest, card → email, even when the writer sends sms')
    eb = b
    p, b = book(u1)
    check(b and booking_method(b) == '∅', 'guest with no method → null')
    p, b = book(None, sent_method='sms')
    check(b and booking_method(b) == '∅', 'no customer → null')
    p, b = book(e3, pay='pay_at_property')
    check(failed_with(p, 'EMAIL_METHOD_CARD_ONLY') and b is None, 'email guest, pay_at_property → EMAIL_METHOD_CARD_ONLY, nothing inserted')
    p, b = book(v2, pay='pay_at_property')
    check(b and booking_method(b) == 'sms', 'sms guest, pay_at_property → allowed')
    q(f"update public.bookings set guest_verification_method = 'sms' where id = '{eb}'")
    check(booking_method(eb) == 'email', 'UPDATE cannot rewrite the copy')
    q(f"update public.profiles set phone = '+995 555 100 040', phone_verified = true where id = '{e3}'")
    check(booking_method(eb) == 'email', 'the guest verifying later does not rewrite past bookings')

    print('through create_booking_checked')
    e4 = add('+49 151 23456789')
    q(f"update public.profiles set verification_method = 'email' where id = '{e4}'")
    p, b = book(e4, via_rpc=True, sent_method='sms')
    check(p.returncode == 0 and b and booking_method(b) == 'email', f'create_booking_checked: email guest card booking → email ({p.stderr.strip()[:160]})')
    p, b = book(e4, pay='pay_at_property', via_rpc=True)
    check(failed_with(p, 'EMAIL_METHOD_CARD_ONLY'), 'create_booking_checked: email guest pay_at_property → EMAIL_METHOD_CARD_ONLY')
    p, b = book(v2, pay='pay_at_property', via_rpc=True)
    check(p.returncode == 0 and b and booking_method(b) == 'sms', f'create_booking_checked: sms guest pay_at_property → sms ({p.stderr.strip()[:160]})')

    run(f'drop database if exists {DB}', db='postgres')
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


if __name__ == '__main__':
    main()
