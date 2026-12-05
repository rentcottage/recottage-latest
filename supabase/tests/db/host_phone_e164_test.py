#!/usr/bin/env python3
"""Tests for supabase/migrations/20261205090000_host_phone_e164.sql.

LOCAL, disposable PostgreSQL 17 only:

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/host_phone_e164_test.py

Synthetic numbers only. The SQL conversion must agree with
_shared/contactPhone.ts (what the handlers now store) on every Georgian shape,
and must never guess: anything contactPhone would refuse, or any foreign
number, is left untouched and listed. Also: before-values recorded, undo
restores exactly, re-run changes nothing, guards abort. Exit 0 = all pass.
"""
import json
import os
import subprocess
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
MIG = os.environ.get('RC_HOST_PHONE_MIGRATION') or os.path.join(ROOT, 'supabase', 'migrations', '20261205090000_host_phone_e164.sql')
PSQL = os.environ.get('PSQL', 'psql')
DB = 'rc_host_phone_e164_test'
FAILED = []

VALUES = [
    '555123456', '555 12 34 56', '555-12-34-56', '(555) 12.34.56', '0555123456', '0 555 12 34 56',
    '995555123456', '995 555 12 34 56', '+995555123456 ', ' +995 555 12 34 56', '+995 (555) 12-34-56',
    '00995555123456', '00 995 555 12 34 56', '322000002', '+995322000002',
    # refused — never guessed
    '55512345', '5551234567', '+99555512345', '+995 5551234567', '+955555123456', '99555512345',
    '555123456 ან 555123457', '555123456 / 599123456x', 'call me', '+44 7911 123456', '0044 7911 123456',
    '+1 202 555 0143', '12', '555123456 ext 2', 'tel: 555 12 34 56', '555123456 (mob)',
]
UNDO = """update public.property_applications pa set host_phone = b.before
  from ops.host_phone_backfill b
 where b.application_id = pa.id and b.outcome = 'converted' and pa.host_phone = b.after;"""


def args(db):
    return [PSQL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', os.environ.get('PGUSER', 'postgres'), '-d', db]


def run(sql, db=DB):
    return subprocess.run(args(db), input=sql, capture_output=True, text=True)


def q(sql):
    p = run(sql)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip()[:400])
    return p.stdout.strip()


def check(cond, label):
    print(('  ok   ' if cond else '  FAIL ') + label, flush=True)
    if not cond:
        FAILED.append(label)


def lit(s):
    return "'" + s.replace("'", "''") + "'"


def expected():
    """What contactPhone() (the handlers) makes of each value."""
    js = f"""
      const {{ parsePhoneNumberFromString }} = await import('{ROOT}/node_modules/libphonenumber-js/max/index.js');
      const {{ contactPhone }} = await import('{ROOT}/supabase/functions/_shared/contactPhone.ts');
      const vals = {json.dumps(VALUES)};
      console.log(JSON.stringify(vals.map((v) => contactPhone(v, parsePhoneNumberFromString))));
    """
    p = subprocess.run(['node', '--input-type=module', '-e', js], capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    return json.loads(p.stdout)


def fresh(rows):
    run(f'drop database if exists {DB}', db='postgres')
    assert run(f'create database {DB}', db='postgres').returncode == 0
    q('create schema ops; create table public.property_applications (id uuid primary key, host_phone text, status text);')
    for pid, v in rows:
        q(f"insert into public.property_applications values ('{pid}', {'null' if v is None else lit(v)}, 'approved')")


def apply(path=MIG):
    return subprocess.run(args(DB) + ['-f', path], capture_output=True, text=True)


def main():
    exp = expected()
    ids = [str(uuid.uuid4()) for _ in VALUES]
    extra = [(str(uuid.uuid4()), '+995599000001'), (str(uuid.uuid4()), None), (str(uuid.uuid4()), '  ')]
    fresh(list(zip(ids, VALUES)) + extra)
    before = q('select md5(string_agg(id::text || coalesce(host_phone, \'∅\'), \',\' order by id)) from public.property_applications')

    p = apply()
    check(p.returncode == 0 and 'HOST_PHONE_BACKFILL:' in p.stderr, f'applies {p.stderr.strip()[-160:]}')

    print('agrees with contactPhone(), never guesses')
    for pid, v, e in zip(ids, VALUES, exp):
        now = q(f"select host_phone from public.property_applications where id = '{pid}'")
        led = q(f"select coalesce(outcome, '') || '|' || coalesce(before, '') || '|' || coalesce(after, '') from ops.host_phone_backfill where application_id = '{pid}'")
        if e['ok'] and e['e164'] == v:
            check(now == v and led == '', f'{v!r} already E.164: untouched, not listed')
        elif e['ok'] and e['e164'].startswith('+995'):
            check(now == e['e164'] and led == f"converted|{v}|{e['e164']}", f'{v!r} → {e["e164"]} (before recorded)')
        else:
            check(now == v and led.split('|')[0] in ('unparseable', 'foreign_not_checked') and led.split('|')[1] == v,
                  f'{v!r} left untouched and listed ({led.split("|")[0]})')
    check(q("select outcome from ops.host_phone_backfill b join public.property_applications p on p.id = b.application_id where p.host_phone like '+44%' limit 1") == 'foreign_not_checked',
          'a foreign number is listed as not checked, not refused')
    check(q(f"select count(*) from ops.host_phone_backfill where application_id in ('{extra[0][0]}', '{extra[1][0]}', '{extra[2][0]}')") == '0',
          'already-E.164, null and blank rows: not touched, not listed')

    print('re-run and undo')
    after1 = q('select md5(string_agg(id::text || coalesce(host_phone, \'∅\'), \',\' order by id)) from public.property_applications')
    p = apply()
    after2 = q('select md5(string_agg(id::text || coalesce(host_phone, \'∅\'), \',\' order by id)) from public.property_applications')
    check(p.returncode == 0 and after1 == after2, 're-run changes nothing')
    q(UNDO)
    check(q('select md5(string_agg(id::text || coalesce(host_phone, \'∅\'), \',\' order by id)) from public.property_applications') == before,
          'the documented undo restores every row exactly')

    print('guards')
    fresh([(str(uuid.uuid4()), '555123456') for _ in range(101)])
    p = apply()
    check(p.returncode != 0 and 'HOST_PHONE_GUARD' in p.stderr, 'more than 100 changes → abort')
    check(q("select count(*) from public.property_applications where host_phone = '555123456'") == '101', '…and nothing changed')

    run(f'drop database if exists {DB}', db='postgres')
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


if __name__ == '__main__':
    main()
