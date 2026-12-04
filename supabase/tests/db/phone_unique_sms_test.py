#!/usr/bin/env python3
"""Tests for supabase/migrations/20261204210000_phone_unique_sms_verified.sql.

LOCAL, disposable PostgreSQL 17 only:

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/phone_unique_sms_test.py

Builds the database as production is now (verification_method_test's chain
plus Migration B), applies the migration twice, and checks the owner's rule:
only SMS-verified numbers are unique; unverified and email-method numbers
reserve nothing. Exit 0 = all pass.
"""
import os
import sys
import uuid

os.environ['RC_VERIFICATION_METHOD_DB'] = 'rc_phone_unique_sms_test'   # read by the module at import
import verification_method_test as V  # noqa: E402
MIGRATION = os.environ.get('RC_PHONE_UNIQUE_MIGRATION') or os.path.join(V.MIG, '20261204210000_phone_unique_sms_verified.sql')
check, q, run, add = V.check, V.q, V.run, V.add


def taken(p):
    return p.returncode != 0 and 'already registered' in p.stderr


def main():
    V.fresh()
    assert V.run_file(V.MIGRATION_B).returncode == 0
    # A production-like leftover: two UNVERIFIED accounts on one number (4 such groups exist).
    q('alter table public.profiles disable trigger profiles_unique_contact')
    d1, d2 = add('555 300 001'), add('+995555300001')
    q('alter table public.profiles enable trigger profiles_unique_contact')

    for i in (1, 2):
        p = V.run_file(MIGRATION)
        check(p.returncode == 0, f'migration applies (run {i}) {p.stderr.strip()[-200:]}')

    print('unverified numbers reserve nothing')
    a = add('+995 555 300 002')
    b = add('555300002')
    check(bool(b), 'a second account may hold the same unverified Georgian number')
    f1 = add('+44 7911 300003')
    f2 = add('0044 7911 300003')
    q(f"set role service_role; update public.profiles set verification_method = 'email' where id in ('{f1}', '{f2}')")
    check(V.method(f1) == 'email|f' and V.method(f2) == 'email|f', 'two email-method accounts may share an international number')
    check(q("select public.phone_in_use('+995555300002')") == 'f', 'phone_in_use: an unverified number is free')
    check(q("select public.phone_in_use('+447911300003')") == 'f', 'phone_in_use: an email-method number is free')

    print('SMS-verified numbers are unique')
    q(f"set role service_role; update public.profiles set phone_verified = true where id = '{a}'")
    check(V.method(a) == 'sms|t', 'the first account verifies the shared number')
    check(q("select public.phone_in_use('555 300 002')") == 't', 'phone_in_use: now taken (any spelling)')
    check(q(f"select public.phone_in_use('555 300 002', '{a}')") == 'f', 'phone_in_use: not taken from its own holder')
    p = run(f"set role service_role; update public.profiles set phone_verified = true where id = '{b}'")
    check(taken(p), 'the second account cannot verify it too (flag-only update is checked)')
    p = run(f"set role service_role; update public.profiles set phone = '+995 555 300 002', phone_verified = true where id = '{b}'")
    check(taken(p), '…nor by writing the number and the flag together (phone-otp stamp)')
    check(V.method(b) == '∅|f', 'b is unchanged, still unverified')
    c = add('+995 555 300 009')
    q(f"set role service_role; update public.profiles set phone_verified = true where id = '{c}'")
    p = run(f"set role service_role; update public.profiles set phone = '555300002' where id = '{c}'")
    check(taken(p), 'a verified account cannot move onto a number another account verified')
    p = run(f"insert into public.profiles (id, email, phone, phone_verified) values ('{uuid.uuid4()}', 'n@x.test', '0555300002', true)")
    check(taken(p), 'nor can a new verified row')
    check(bool(add('+995555300002')), 'an unverified account may still hold it (it reserves nothing, and cannot book)')

    print('the leftover duplicate group')
    q(f"set role service_role; update public.profiles set phone_verified = true where id = '{d1}'")
    p = run(f"set role service_role; update public.profiles set phone_verified = true where id = '{d2}'")
    check(V.method(d1) == 'sms|t' and taken(p), 'the first of a pre-existing pair can verify; then the second cannot')

    print('a verified holder giving the number up frees it')
    q(f"set role authenticated; update public.profiles set phone = '+995 555 300 010' where id = '{a}'")
    check(V.method(a) == '∅|f', 'user changes number → unverified (Migration B)')
    q(f"set role service_role; update public.profiles set phone_verified = true where id = '{b}'")
    check(V.method(b) == 'sms|t', 'now b can verify the number a gave up')

    print('email uniqueness is unchanged')
    p = run(f"insert into public.profiles (id, email) values ('{uuid.uuid4()}', '{a}@example.test')")
    check(p.returncode != 0 and 'email address is already registered' in p.stderr, 'a duplicate email is still refused')

    print('existing verified pairs are grandfathered')
    V.fresh()
    assert V.run_file(V.MIGRATION_B).returncode == 0
    q('alter table public.profiles disable trigger profiles_unique_contact')
    g1 = add('555 300 100', verified=True)
    g2 = add('+995 555 300 100', verified=True)
    q('alter table public.profiles enable trigger profiles_unique_contact')
    p = V.run_file(MIGRATION)
    check(p.returncode == 0 and 'PHONE_UNIQUE_GRANDFATHERED: 1' in p.stderr, 'applies, with a notice counting the pair')
    check(V.method(g1) == 'sms|t' and V.method(g2) == 'sms|t', 'both accounts keep their verification')
    q(f"set role service_role; update public.profiles set email = 'moved-{g1}@example.test', phone = '+995 555 300 100' where id = '{g1}'")
    check(V.method(g1) == 'sms|t', 'a grandfathered account can still edit its profile (same number respelled)')
    p = run(f"set role service_role; update public.profiles set phone_verified = true where id = '{add('555300100')}'")
    check(taken(p), 'a third account cannot verify that number')

    run(f'drop database if exists {V.DB}', db='postgres')
    print('ALL PASS' if not V.FAILED else f'{len(V.FAILED)} FAILURE(S)')
    sys.exit(1 if V.FAILED else 0)


if __name__ == '__main__':
    main()
