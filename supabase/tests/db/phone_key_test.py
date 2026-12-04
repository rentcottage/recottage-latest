#!/usr/bin/env python3
"""Tests for supabase/migrations/20261204140000_phone_key_international.sql
and its rollback (supabase/rollbacks/…rollback.sql).

LOCAL, disposable PostgreSQL 17 only:

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/phone_key_test.py

Each scenario rebuilds a fresh database from bootstrap.sql, prod_structure.sql
and phone_key_prod_before.sql (production's functions, triggers and index,
verbatim), seeds profiles, then checks:

  · production's four stored Georgian shapes (and the other Georgian ones)
    keep exactly the same partition into lines; the migration commits;
  · the new key: every Georgian shape → +995 + 9 digits, '+'/00 numbers kept
    whole, anything else not guessed;
  · foreign numbers sharing their last 9 digits no longer collide;
  · uniqueness still holds THROUGH THE INDEX (seqscan off), and phone_in_use
    and the phone_verified guard agree with the new key;
  · the pre-flight aborts — and changes nothing — when the stored data would
    re-partition (two foreign numbers that collide on their last 9 digits);
  · the migration is safe to re-run; the rollback restores the old key, and
    refuses when going back would merge different lines.
Exit 0 = all pass.
"""
import os
import subprocess
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
PSQL = os.environ.get('PSQL', 'psql')
DB = os.environ.get('RC_PHONE_KEY_DB', 'rc_phone_key_test')
MIGRATION = os.environ.get('RC_PHONE_KEY_MIGRATION') or os.path.join(ROOT, 'supabase', 'migrations', '20261204140000_phone_key_international.sql')
ROLLBACK = os.path.join(ROOT, 'supabase', 'rollbacks', '20261204140000_phone_key_international.rollback.sql')
SETUP = [os.path.join(HERE, f) for f in ('bootstrap.sql', 'prod_structure.sql', 'phone_key_prod_before.sql')]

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


def add(phone):
    pid = str(uuid.uuid4())
    ph = 'null' if phone is None else "'" + phone.replace("'", "''") + "'"
    q(f"insert into public.profiles (id, email, phone) values ('{pid}', '{pid}@example.test', {ph})")
    return pid


# Production's shapes (995…, 5…, +995…, '+995 ddd ddd ddd') plus the other
# Georgian spellings the old key accepted. Each inner list is ONE line, written
# differently; they cannot all be stored (one account per line), so each line
# is stored once in one shape and the others are probed.
LINES = [
    ['995555111001', '555111001', '+995555111001', '+995 555 111 001', '0555111001', '00995555111001', '+995-555-11-10-01', '(+995) 555 111 001'],
    ['995322000002', '322000002', '+995 32 2 00 00 02', '0322000002'],
    ['995599123456', '599 12 34 56', '+995599123456'],
]
EXPECT = {
    '995555111001': '+995555111001', '555111001': '+995555111001', '+995555111001': '+995555111001',
    '+995 555 111 001': '+995555111001', '0555111001': '+995555111001', '00995555111001': '+995555111001',
    '+995-555-11-10-01': '+995555111001', '(+995) 555 111 001': '+995555111001',
    '+44 7911 123456': '+447911123456', '0044 7911 123456': '+447911123456',
    '447911123456': '447911123456',        # no + : not guessed, not turned into +995
    '+1 (202) 555-0143': '+12025550143',
    '': None, '   ': None, 'n/a': None, None: None,
}


def keymap(fn='public.phone_key'):
    return q(f"select string_agg(id::text || '=' || coalesce({fn}(phone), '∅'), ',' order by id) from public.profiles")


def partition():
    """Sets of account ids that share a key — the thing that must not change."""
    rows = q("select string_agg(id::text, ',' order by id) from public.profiles where public.phone_key(phone) is not null group by public.phone_key(phone) order by 1")
    return sorted(rows.splitlines())


def t_keys():
    print('the new key')
    fresh()
    if run_file(MIGRATION).returncode != 0:
        check(False, 'migration applies on an empty table')
        return
    for raw, want in EXPECT.items():
        lit = 'null' if raw is None else "'" + raw.replace("'", "''") + "'"
        got = q(f"select coalesce(public.phone_key({lit}), '∅')")
        check(got == (want or '∅'), f'phone_key({raw!r}) = {want!r} (got {got!r})')
    for line in LINES:
        keys = {q(f"select public.phone_key('{v}')") for v in line}
        check(len(keys) == 1, f'every Georgian spelling of {line[0]} → one key {keys}')
    check(q("select public.phone_key('+447911123456') <> public.phone_key('+995911123456')") == 't',
          'a UK and a Georgian number sharing their last 9 digits are different lines')
    check(q("select provolatile from pg_proc where oid = 'public.phone_key(text)'::regprocedure") == 'i', 'still IMMUTABLE')


def t_production_shapes():
    print('production-like data: partition unchanged, migration commits')
    fresh()
    ids = {}
    for line in LINES:
        ids[line[0]] = add(line[0])
    shapes = ['995555200%03d', '555300%03d', '+995555400%03d', '+995 555 500 %03d']
    for i in range(20):  # 80 more numbers in production's four stored shapes
        for s in shapes:
            add(s % i)
    add(None); add(''); add('   ')
    # A duplicate group as in production (4 exist, from before the uniqueness
    # trigger), so it is created with the trigger off.
    q("alter table public.profiles disable trigger profiles_unique_contact")
    dupes = [add('+995 777 000 111'), add('777000111')]
    q("alter table public.profiles enable trigger profiles_unique_contact")
    before_part = partition()
    p = run_file(MIGRATION)
    check(p.returncode == 0 and 'PHONE_KEY_PREFLIGHT ok' in p.stderr, f'migration commits; pre-flight passes ({p.stderr.strip()[-160:]})')
    check(partition() == before_part, 'exactly the same accounts share a number as before')
    check(q(f"select count(distinct public.phone_key(phone)) from public.profiles where id in ('{dupes[0]}', '{dupes[1]}')") == '1', 'the existing duplicate pair is still one line')
    check(q("select indisvalid and indisready from pg_index where indexrelid = 'public.profiles_phone_key_idx'::regclass") == 't', 'index rebuilt and valid')
    check(q("select count(*) from public.profiles where public.phone_key(phone) like '+995%'") == q("select count(*) from public.profiles where public.phone_key(phone) is not null"),
          'every stored key is now +995…')

    print('uniqueness through the index, phone_in_use, verification guard')
    for line in LINES:
        for other in line[1:]:
            p = run(f"set enable_seqscan = off; insert into public.profiles (id, email, phone) values ('{uuid.uuid4()}', '{uuid.uuid4()}@x.test', '{other}')")
            check(p.returncode != 0 and 'already registered' in p.stderr, f'{other!r} refused as a duplicate of {line[0]!r} (index scan)')
    plan = q("set enable_seqscan = off; explain select 1 from public.profiles where public.phone_key(phone) = '+995555111001'")
    check('profiles_phone_key_idx' in plan, 'the lookup really uses profiles_phone_key_idx')
    check(q("select public.phone_in_use('+995 555 111 001')") == 't', "phone_in_use('+995 555 111 001') → true")
    check(q("select public.phone_in_use('+44 7911 555001')") == 'f', 'phone_in_use of a foreign number sharing the last digits pattern → false')
    a = add('+44 7911 123456')
    b = add('+995 911 123 456')  # same last 9 digits as a: accepted now (was a false duplicate)
    check(bool(a and b), 'a UK number and a Georgian number sharing their last 9 digits can both register')
    p = run("insert into public.profiles (id, email, phone) values (gen_random_uuid(), 'dup@x.test', '0044 7911 123456')")
    check(p.returncode != 0 and 'already registered' in p.stderr, 'the same UK number written with 00 is a duplicate')
    v = ids['995555111001']
    q(f"update public.profiles set phone_verified = true where id = '{v}'")
    q(f"set role authenticated; update public.profiles set phone = '+995 555 111 001' where id = '{v}'")
    check(q(f"select phone_verified from public.profiles where id = '{v}'") == 't', 're-spelling the same number keeps phone_verified')
    q(f"set role authenticated; update public.profiles set phone = '+995 555 999 999' where id = '{v}'")
    check(q(f"select phone_verified from public.profiles where id = '{v}'") == 'f', 'changing to another number clears phone_verified')

    print('re-run and rollback')
    p = run_file(MIGRATION)
    check(p.returncode == 0, 'migration re-runs cleanly')
    p = run_file(ROLLBACK)
    check(p.returncode != 0 and 'PHONE_KEY_ROLLBACK_CHECK' in p.stderr, 'rollback refuses once two foreign/Georgian lines share their last 9 digits')
    check(q("select public.phone_key('555111001')") == '+995555111001', '…and changed nothing (new key still live)')
    q(f"delete from public.profiles where id = '{a}'")
    part = partition()
    p = run_file(ROLLBACK)
    check(p.returncode == 0, f'rollback applies when it is safe ({p.stderr.strip()[-160:]})')
    check(q("select public.phone_key('+995 555 111 001')") == '555111001', 'old key is back')
    check(partition() == part, 'rollback keeps the partition')
    check(q("select indisvalid from pg_index where indexrelid = 'public.profiles_phone_key_idx'::regclass") == 't', 'index valid after rollback')


def t_preflight_aborts():
    print('pre-flight aborts and changes nothing')
    fresh()
    add('+995555111001')
    # Two different foreign lines that the OLD key merges: stored today as
    # one "line" (the trigger lets the second in only because it is a
    # different account inserted before the uniqueness trigger existed).
    q("alter table public.profiles disable trigger profiles_unique_contact")
    add('+44 7911 123456')
    add('+995 911 123 456')
    q("alter table public.profiles enable trigger profiles_unique_contact")
    before_def = q("select md5(pg_get_functiondef('public.phone_key(text)'::regprocedure))")
    p = run_file(MIGRATION)
    check(p.returncode != 0 and 'PHONE_KEY_PREFLIGHT' in p.stderr and 'nothing applied' in p.stderr, 'the migration raises PHONE_KEY_PREFLIGHT')
    check(q("select md5(pg_get_functiondef('public.phone_key(text)'::regprocedure))") == before_def, 'phone_key is unchanged')
    check(q("select count(*) from pg_index where indexrelid = 'public.profiles_phone_key_idx'::regclass") == '1', 'the index is still there')
    check(q("select public.phone_key('+995 555 111 001')") == '555111001', 'old behaviour still live')


def main():
    for t in (t_keys, t_production_shapes, t_preflight_aborts):
        try:
            t()
        except Exception as e:  # noqa: BLE001
            check(False, f'{t.__name__} crashed: {str(e)[:300]}')
    run(f'drop database if exists {DB}', db='postgres')
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


if __name__ == '__main__':
    main()
