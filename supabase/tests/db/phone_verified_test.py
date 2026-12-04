#!/usr/bin/env python3
"""profiles.phone_verified can only be written by the server.
Tests supabase/migrations/20261203160000_profiles_phone_verified_server_only.sql

Local (a disposable PostgreSQL 17, never production):

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/phone_verified_test.py

  Rebuilds `rc_phone_verified_test` from bootstrap.sql and a copy of
  production's profiles table as it was before the migration (RLS policies,
  phone_key, and the table-wide grants Supabase gives anon/authenticated),
  shows the hole is real there, applies the migration and proves it is closed.

Production, read-only (run from a checkout linked with `supabase link`):

  python3 supabase/tests/db/phone_verified_test.py --linked

  Fails if anon or authenticated can INSERT or UPDATE phone_verified, or if the
  protecting trigger is missing or disabled — and, since Migration B
  (20261204150000), the same for profiles.verification_method and
  bookings.guest_verification_method plus their constraints and trigger.
  Run it after any change to
  profiles' grants — this is the check that notices the permission coming back.

Exit 0 = all pass.
"""
import json
import os
import subprocess
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
MIGRATION = os.path.join(ROOT, 'supabase', 'migrations', '20261203160000_profiles_phone_verified_server_only.sql')
PSQL = os.environ.get('PSQL', 'psql')
DB = os.environ.get('RC_PHONE_VERIFIED_DB', 'rc_phone_verified_test')

# The single source of truth for "can a user write the flag", used both
# locally and against production. Every row must come back false / present.
PRIVILEGE_CHECK = """
select r.role || ':' || p.priv as what,
       has_column_privilege(r.role, 'public.profiles', 'phone_verified', p.priv) as allowed
  from (values ('anon'), ('authenticated')) r(role),
       (values ('INSERT'), ('UPDATE')) p(priv)
union all
select 'trigger profiles_protect_phone_verification missing or disabled',
       not exists (select 1 from pg_trigger
                    where tgrelid = 'public.profiles'::regclass
                      and tgname = 'profiles_protect_phone_verification'
                      and tgenabled <> 'D')
order by 1;
"""

# Production only (--linked), after 20261204150000_verification_method.sql:
# the same walls around profiles.verification_method and
# bookings.guest_verification_method, and the rules that keep the email path
# off Georgian numbers. Every row must come back false.
LINKED_METHOD_CHECK = """
select r.role || ':' || p.priv || ' ' || c.col as what,
       has_column_privilege(r.role, c.tbl, c.col, p.priv) as allowed
  from (values ('anon'), ('authenticated')) r(role),
       (values ('INSERT'), ('UPDATE')) p(priv),
       (values ('public.profiles', 'verification_method'), ('public.bookings', 'guest_verification_method')) c(tbl, col)
union all
select 'constraint ' || n || ' missing or not validated',
       not exists (select 1 from pg_constraint where conname = n and convalidated)
  from unnest(array['profiles_verification_method_values', 'profiles_sms_method_is_the_flag',
                    'profiles_sms_only_georgian', 'profiles_email_method_not_georgian']) n
union all
select 'trigger bookings_guest_verification_method missing or disabled',
       not exists (select 1 from pg_trigger
                    where tgrelid = 'public.bookings'::regclass
                      and tgname = 'bookings_guest_verification_method'
                      and tgenabled <> 'D')
order by 1;
"""

# profiles as it is in production before the migration (columns, RLS and the
# three policies, phone_key). Grants come from bootstrap.sql's default
# privileges, which mirror production: ALL to anon, authenticated, service_role.
PROFILES_BEFORE = """
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  email text,
  role text not null default 'customer',
  created_at timestamptz not null default now(),
  first_name text,
  last_name text,
  avatar_url text,
  phone text,
  phone_verified boolean not null default false
);
alter table public.profiles enable row level security;
create policy "Users can insert own profile" on public.profiles for insert with check (auth.uid() = id);
create policy "Users can update own profile" on public.profiles for update using (auth.uid() = id);
create policy "Users can view own profile" on public.profiles for select using (auth.uid() = id);
create or replace function public.phone_key(p text) returns text language sql immutable as $$
  select nullif(right(regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g'), 9), '');
$$;
"""


def args(db):
    return [PSQL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', os.environ.get('PGUSER', 'postgres'), '-d', db]


def run(sql, db=DB):
    p = subprocess.run(args(db), input=sql, capture_output=True, text=True)
    return p.returncode, p.stdout.strip(), p.stderr.strip()


def q(sql):
    rc, out, err = run(sql)
    if rc != 0:
        raise RuntimeError(f'psql failed: {err[:400]}')
    return out


def run_file(path):
    p = subprocess.run(args(DB) + ['-f', path], capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(f'{os.path.basename(path)} failed: {p.stderr.strip()[:500]}')


def as_role(role, sql, user=None):
    claims = {'role': role}
    if user:
        claims['sub'] = user
    prefix = f"do $cfg$ begin perform set_config('request.jwt.claims', '{json.dumps(claims)}', false); end $cfg$;\nset role {role};\n"
    return run(prefix + sql)


RESULTS = []


def test(name):
    def deco(fn):
        try:
            fn()
            RESULTS.append((name, True, ''))
        except AssertionError as e:
            RESULTS.append((name, False, str(e)))
        except Exception as e:  # noqa: BLE001
            RESULTS.append((name, False, f'{type(e).__name__}: {e}'))
        return fn
    return deco


def privilege_rows(out):
    rows = {}
    for line in out.splitlines():
        what, allowed = line.rsplit('|', 1)
        rows[what] = allowed == 't'
    return rows


def assert_locked(rows):
    leaks = [w for w, allowed in rows.items() if allowed]
    assert len(rows) == 5, f'expected 5 checks, got {rows}'
    assert not leaks, 'users can write phone_verified again: ' + ', '.join(leaks)


# ── Production, read-only ─────────────────────────────────────────────────────

def linked():
    import tempfile
    with tempfile.NamedTemporaryFile('w', suffix='.sql', delete=False) as f:
        f.write(PRIVILEGE_CHECK.strip().rstrip(';').replace('order by 1', '')
                + '\nunion all\n' + LINKED_METHOD_CHECK.strip().rstrip(';').replace('order by 1', '') + '\norder by 1;')
    try:
        p = subprocess.run(['supabase', 'db', 'query', '--linked', '-f', f.name], capture_output=True, text=True, cwd=ROOT)
    finally:
        os.unlink(f.name)
    if p.returncode != 0:
        print(p.stderr.strip()[:500])
        return 1
    data = json.loads(p.stdout)
    rows = {r['what']: r['allowed'] for r in data['rows']}
    base = {w: a for w, a in rows.items() if w.startswith(('anon:', 'authenticated:', 'trigger profiles_')) and ' ' not in w.split(':', 1)[1]}
    base.update({w: a for w, a in rows.items() if w.startswith('trigger profiles_')})
    try:
        assert_locked(base)
        leaks = [w for w, a in rows.items() if a]
        assert len(rows) == 5 + 8 + 4 + 1, f'expected 18 checks, got {len(rows)}'
        assert not leaks, 'not locked: ' + ', '.join(leaks)
    except AssertionError as e:
        print(f'FAIL  production: {e}')
        return 1
    for what in sorted(rows):
        print(f'ok    production  {what}: false')
    return 0


# ── Local ─────────────────────────────────────────────────────────────────────

ME, OTHER, NEW = str(uuid.uuid4()), str(uuid.uuid4()), str(uuid.uuid4())


def setup():
    run('drop database if exists ' + DB, db='postgres')
    run('create database ' + DB, db='postgres')
    run_file(os.path.join(HERE, 'bootstrap.sql'))
    q(PROFILES_BEFORE)
    for u in (ME, OTHER, NEW):
        q(f"insert into auth.users (id, email, email_confirmed_at) values ('{u}', '{u[:8]}@example.test', now());")
    q(f"insert into public.profiles (id, first_name, phone, phone_verified) values ('{ME}', 'Me', '995555111222', false), ('{OTHER}', 'Other', '995555333444', true);")


def verified(uid):
    return q(f"select phone_verified from public.profiles where id = '{uid}'") == 't'


def reset(uid, phone, flag):
    q(f"update public.profiles set phone = '{phone}', phone_verified = {flag} where id = '{uid}'")


def main_local():
    setup()

    @test('before: the hole is real (a user can verify themselves)')
    def _():
        rows = privilege_rows(q(PRIVILEGE_CHECK))
        assert rows['authenticated:UPDATE'] and rows['authenticated:INSERT'], rows
        rc, _, err = as_role('authenticated', f"update public.profiles set phone_verified = true where id = '{ME}';", ME)
        assert rc == 0, err
        assert verified(ME)
        reset(ME, '995555111222', 'false')

    run_file(MIGRATION)
    run_file(MIGRATION)  # idempotent

    @test('after: has_column_privilege is false for anon and authenticated, trigger present')
    def _():
        assert_locked(privilege_rows(q(PRIVILEGE_CHECK)))

    @test('a user cannot set their own phone_verified (permission denied)')
    def _():
        rc, _, err = as_role('authenticated', f"update public.profiles set phone_verified = true where id = '{ME}';", ME)
        assert rc != 0 and 'permission denied' in err, (rc, err)
        assert not verified(ME)

    @test('a user cannot create their profile already verified')
    def _():
        rc, _, err = as_role('authenticated', f"insert into public.profiles (id, phone, phone_verified) values ('{NEW}', '995555777888', true);", NEW)
        assert rc != 0 and 'permission denied' in err, (rc, err)

    @test('the client writes that remain still work (insert, upsert, names, phone)')
    def _():
        rc, _, err = as_role('authenticated', f"insert into public.profiles (id, first_name, last_name, full_name, email, role) values ('{NEW}', 'N', 'U', 'N U', 'n@example.test', 'customer') on conflict (id) do nothing;", NEW)
        assert rc == 0, err
        rc, _, err = as_role('authenticated', f"insert into public.profiles (id, first_name, phone, created_at) values ('{NEW}', 'N2', '995555777888', now()) on conflict (id) do update set first_name = excluded.first_name, phone = excluded.phone, created_at = excluded.created_at;", NEW)
        assert rc == 0, err
        rc, _, err = as_role('authenticated', f"update public.profiles set first_name = 'Renamed', avatar_url = 'x' where id = '{ME}';", ME)
        assert rc == 0, err
        assert q(f"select first_name || '|' || phone_verified from public.profiles where id = '{NEW}'") == 'N2|false'

    @test("RLS still confines a user to their own row")
    def _():
        rc, _, err = as_role('authenticated', f"update public.profiles set first_name = 'Hijack' where id = '{OTHER}';", ME)
        assert rc == 0, err
        assert q(f"select first_name from public.profiles where id = '{OTHER}'") == 'Other'

    @test('anon can no longer insert or update profiles at all')
    def _():
        rc, _, err = as_role('anon', f"update public.profiles set first_name = 'x' where id = '{ME}';")
        assert rc != 0 and 'permission denied' in err, (rc, err)

    @test('service_role (phone-otp) still verifies and changes numbers')
    def _():
        rc, _, err = as_role('service_role', f"update public.profiles set phone = '995555999000', phone_verified = true where id = '{ME}';")
        assert rc == 0, err
        assert verified(ME)

    @test('a user changing to a different number loses verified status')
    def _():
        reset(ME, '995555111222', 'true')
        rc, _, err = as_role('authenticated', f"update public.profiles set phone = '995555000111' where id = '{ME}';", ME)
        assert rc == 0, err
        assert not verified(ME)

    @test('the same number in another format keeps verified status')
    def _():
        reset(ME, '995555111222', 'true')
        for same in ('+995 555 11 12 22', '555111222', '0555111222'):
            rc, _, err = as_role('authenticated', f"update public.profiles set phone = '{same}' where id = '{ME}';", ME)
            assert rc == 0, err
            assert verified(ME), same
        rc, _, err = as_role('authenticated', f"update public.profiles set phone = '' where id = '{ME}';", ME)
        assert rc == 0, err
        assert not verified(ME), 'clearing the number must clear verified'

    @test('if the column grant comes back, the trigger still refuses')
    def _():
        reset(ME, '995555111222', 'false')
        q('grant insert, update on table public.profiles to anon, authenticated;')
        try:
            assert privilege_rows(q(PRIVILEGE_CHECK))['authenticated:UPDATE'], 'regrant did not take'
            rc, _, err = as_role('authenticated', f"update public.profiles set phone_verified = true where id = '{ME}';", ME)
            assert rc != 0 and 'set by the server only' in err, (rc, err)
            q(f"delete from public.profiles where id = '{NEW}'")
            rc, _, err = as_role('authenticated', f"insert into public.profiles (id, phone_verified) values ('{NEW}', true);", NEW)
            assert rc != 0 and 'set by the server only' in err, (rc, err)
            assert not verified(ME)
            # …and the privilege check is what reports it.
            try:
                assert_locked(privilege_rows(q(PRIVILEGE_CHECK)))
                raise RuntimeError('assert_locked did not notice the permission coming back')
            except AssertionError:
                pass
        finally:
            run_file(MIGRATION)
        assert_locked(privilege_rows(q(PRIVILEGE_CHECK)))

    width = max(len(n) for n, _, _ in RESULTS)
    for name, ok, msg in RESULTS:
        print(f"{'ok  ' if ok else 'FAIL'}  {name.ljust(width)}  {msg}")
    failed = sum(1 for _, ok, _ in RESULTS if not ok)
    print(f'\n{len(RESULTS) - failed}/{len(RESULTS)} passed')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(linked() if '--linked' in sys.argv[1:] else main_local())
