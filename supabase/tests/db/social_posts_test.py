#!/usr/bin/env python3
"""Tests for supabase/migrations/20261204170000_social_posts_log.sql and
20261204190000_social_photo_sizes.sql.

LOCAL, disposable PostgreSQL 17 only:

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/social_posts_test.py

The dispatch migration needs pg_cron, pg_net and Vault, so this builds only
what the posts-log migration reads: bootstrap.sql's roles and
ops.social_dispatch_log as production has it. Exit 0 = all pass.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
PSQL = os.environ.get('PSQL', 'psql')
DB = 'rc_social_posts_test'
MIGRATION = os.environ.get('RC_SOCIAL_POSTS_MIGRATION') or os.path.join(ROOT, 'supabase', 'migrations', '20261204170000_social_posts_log.sql')
PHOTO_MIGRATION = os.path.join(ROOT, 'supabase', 'migrations', '20261204190000_social_photo_sizes.sql')
FAILED = []
PM = '9654b65a-36c1-48f0-9327-0ef68fcf9735'
OTHER = '3db00862-b343-4e5b-90b5-9fb12bdd6de9'

DISPATCH_LOG = """
create schema if not exists ops;
revoke all on schema ops from public, anon, authenticated;
create table ops.social_dispatch_log (
  id bigint generated always as identity primary key, job text not null, workflow text not null,
  inputs jsonb not null, requested_at timestamptz not null default now(), request_id bigint,
  status_code integer, ok boolean, error text, response_body text, checked_at timestamptz);
create view ops.social_dispatch_status as select id, job, inputs from ops.social_dispatch_log;
"""


def run(sql, role=None):
    pre = f'set role {role};\n' if role else ''
    return subprocess.run([PSQL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DB], input=pre + sql, capture_output=True, text=True)


def q(sql, role=None):
    p = run(sql, role)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.strip()[:300])
    return p.stdout.strip()


def check(cond, label):
    print(('  ok   ' if cond else '  FAIL ') + label, flush=True)
    if not cond:
        FAILED.append(label)


def main():
    base = [PSQL, '-X', '-q', '-U', 'postgres', '-d', 'postgres', '-c']
    subprocess.run(base + [f'drop database if exists {DB}'], capture_output=True)
    subprocess.run(base + [f'create database {DB}'], check=True, capture_output=True)
    subprocess.run([PSQL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DB, '-f', os.path.join(HERE, 'bootstrap.sql')], check=True, capture_output=True)
    q(DISPATCH_LOG)
    for i in (1, 2):
        p = subprocess.run([PSQL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DB, '-f', MIGRATION], capture_output=True, text=True)
        check(p.returncode == 0, f'migration applies (run {i}) {p.stderr.strip()[-200:]}')

    rec = "select public.social_record_post('{s}', '{l}', '{p}', '{m}', {t}, {u})"
    a = q(rec.format(s='reel', l=PM, p='instagram', m='18107741456031747', t="now() - interval '1 hour'", u="'https://github.com/rentcottage/rentcottage-reels/actions/runs/47351051138'"), 'service_role')
    b = q(rec.format(s='reel', l=PM, p='instagram', m='18107741456031747', t='now()', u='null'), 'service_role')
    check(a == b and q('select count(*) from ops.social_posts') == '1', 'record is idempotent per platform + media id (same id back, one row)')
    q(rec.format(s='reel', l=PM, p='facebook', m='29319200204403094', t="now() - interval '1 hour'", u='null'), 'service_role')
    q(rec.format(s='morning', l=OTHER, p='facebook', m='122148106329102804', t="now() - interval '2 days'", u='null'), 'service_role')
    for bad, label in [
        (rec.format(s='brunch', l=PM, p='facebook', m='1', t='now()', u='null'), 'unknown slot'),
        (rec.format(s='reel', l=PM, p='tiktok', m='1', t='now()', u='null'), 'unknown platform'),
        (rec.format(s='reel', l=PM, p='facebook', m='abc', t='now()', u='null'), 'non-numeric media id'),
        (rec.format(s='reel', l=PM, p='facebook', m='2', t="now() + interval '1 hour'", u='null'), 'a post in the future'),
        (rec.format(s='reel', l=PM, p='facebook', m='3', t="now() - interval '8 days'", u='null'), 'a post older than 7 days'),
        (rec.format(s='reel', l=PM, p='facebook', m='4', t='now()', u="'https://evil.test/x'"), 'a foreign run url'),
    ]:
        check(run(bad, 'service_role').returncode != 0, f'refused: {label}')

    lp = "select string_agg(listing_id || '@' || posts, ',' order by listing_id) from public.social_last_posted({s}, {b})"
    check(q(lp.format(s="array['reel']", b='now()'), 'service_role') == f'{PM}@1', 'last posted: one reel listing, one posting day (two platforms count once)')
    check(q(lp.format(s="array['morning','evening']", b='now()'), 'service_role') == f'{OTHER}@1', 'photo history is separate from reels')
    check(q(lp.format(s="array['reel']", b="now() - interval '90 minutes'"), 'service_role') == '', 'posts at/after p_before are not counted')

    for role in ('anon', 'authenticated'):
        check(run(lp.format(s="array['reel']", b='now()'), role).returncode != 0, f'{role} cannot read the log')
        check(run(rec.format(s='reel', l=PM, p='facebook', m='9', t='now()', u='null'), role).returncode != 0, f'{role} cannot write the log')
        check(run('select 1 from ops.social_posts', role).returncode != 0, f'{role} cannot select the table')

    q("""insert into ops.social_dispatch_log (job, workflow, inputs, requested_at, ok) values
      ('reel', 'social.yml', '{"slot":"reel","mode":"dry-run","trigger":"scheduled"}', now() - interval '70 minutes', true),
      ('reel', 'social.yml', '{"slot":"reel","trigger":"scheduled"}', now() - interval '3 days', true),
      ('evening', 'social.yml', '{"slot":"evening","mode":"dry-run","trigger":"manual"}', now() - interval '2 hours', true),
      ('morning', 'social.yml', '{"slot":"morning","trigger":"scheduled"}', now() - interval '5 minutes', null),
      ('rebuild', 'nightly-rebuild.yml', '{"mode":"live"}', now() - interval '4 hours', true)""")
    rows = q("select job || '|' || asked_for || '|' || coalesce(posted, '∅') from ops.social_dispatch_status order by requested_at desc").splitlines()
    check(rows == [
        'morning|as scheduled (SOCIAL_LIVE decides live or dry-run)|not yet',
        'reel|as scheduled (SOCIAL_LIVE decides live or dry-run)|facebook + instagram',
        'evening|dry-run (manual)|nothing logged',
        'rebuild|rebuild|∅',
        'reel|as scheduled (SOCIAL_LIVE decides live or dry-run)|nothing logged',
    ], 'dispatch status says what was asked in words and what was posted:\n      ' + '\n      '.join(rows))
    check('inputs' not in q("select string_agg(column_name, ',') from information_schema.columns where table_schema = 'ops' and table_name = 'social_dispatch_status'"), 'the raw "mode": "dry-run" inputs are no longer shown')

    photo_checks()
    subprocess.run(base + [f'drop database if exists {DB}'], capture_output=True)
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


def photo_checks():
    for i in (1, 2):
        p = subprocess.run([PSQL, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DB, '-f', PHOTO_MIGRATION], capture_output=True, text=True)
        check(p.returncode == 0, f'photo sizes migration applies (run {i}) {p.stderr.strip()[-200:]}')
    U = 'https://fkjkyzpunatzkovqxyzp.supabase.co/storage/v1/object/public/property-photos/a/'
    put = "select public.social_photo_sizes_put('{j}'::jsonb)"
    rows = f'[{{"url":"{U}1.jpeg","width":1600,"height":1200,"format":"jpeg"}},{{"url":"{U}2.jpeg","unreadable":"empty file"}}]'
    check(q(put.format(j=rows), 'service_role') == '2', 'two sizes stored')
    check(q(put.format(j=f'[{{"url":"{U}1.jpeg","width":9,"height":9,"format":"png"}}]'), 'service_role') == '0', 'first measurement wins')
    got = q(f"select string_agg(url || '=' || coalesce(width || 'x' || height, unreadable), ',' order by url) from public.social_photo_sizes_get(array['{U}1.jpeg','{U}2.jpeg','{U}3.jpeg'])", 'service_role')
    check(got == f'{U}1.jpeg=1600x1200,{U}2.jpeg=empty file', f'read back: {got}')
    for bad, label in [
        (f'[{{"url":"https://evil.test/1.jpeg","width":1,"height":1,"format":"jpeg"}}]', 'a foreign URL'),
        (f'[{{"url":"{U}5.jpeg","unreadable":"HTTP 503"}}]', 'a transient failure'),
        (f'[{{"url":"{U}6.jpeg","width":0,"height":1,"format":"jpeg"}}]', 'a zero size'),
        (f'[{{"url":"{U}7.jpeg","width":5,"height":5,"format":"jpeg","unreadable":"empty file"}}]', 'size and unreadable together'),
        ('{"url":"x"}', 'not an array'),
    ]:
        check(run(put.format(j=bad), 'service_role').returncode != 0, f'refused: {label}')
    for role in ('anon', 'authenticated'):
        check(run(put.format(j=rows), role).returncode != 0, f'{role} cannot write sizes')
        check(run(f"select * from public.social_photo_sizes_get(array['{U}1.jpeg'])", role).returncode != 0, f'{role} cannot read sizes')


if __name__ == '__main__':
    main()
