#!/usr/bin/env python3
"""Tests for supabase/migrations/20261224180000_storage_cleanup.sql (what counts
as a reference, what the triggers queue, the 7-day rule and the sweep's brake)
and 20261224190000_rejected_listing_photo_retention.sql (rejected_at, 90 days).

LOCAL, disposable PostgreSQL 17 only (never production):
  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=<socket dir> PGPORT=55432 \\
    python3 supabase/tests/db/storage_cleanup_test.py
Exit 0 = all pass.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
MIG = os.path.join(HERE, '..', '..', 'migrations', '20261224180000_storage_cleanup.sql')
RETENTION = os.path.join(os.path.dirname(MIG), '20261224190000_rejected_listing_photo_retention.sql')
PSQL = os.environ.get('PSQL', 'psql')
DB = 'rc_storage_cleanup_test'
BASE = [PSQL, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d']
URL = 'https://x.supabase.co/storage/v1/object/public/'
FAILED = []


def run(sql, db=DB):
    return subprocess.run(BASE + [db], input=sql, capture_output=True, text=True)


def q(sql):
    p = run(sql)
    if p.returncode:
        raise RuntimeError(p.stderr[:400])
    return p.stdout.strip()


def check(ok, label):
    print(('ok   ' if ok else 'FAIL ') + label)
    if not ok:
        FAILED.append(label)


def obj(name, bucket='property-photos', days=30):
    q(f"insert into storage.objects (bucket_id,name,created_at,metadata) values ('{bucket}','{name}',now()-interval '{days} days','{{\"size\":10}}')")


def unref():
    return set(q('select name from ops.unreferenced_objects()').split())


def new_run(mode):
    return q(f"insert into ops.storage_cleanup_runs (mode) values ('{mode}') returning id")


def candidates(mode):
    rid = new_run(mode)
    return rid, set(q(f'select name from public.storage_cleanup_candidates({rid})').split())


run(f'drop database if exists {DB}', 'postgres')
run(f'create database {DB}', 'postgres')
for f in ('bootstrap.sql', 'prod_structure.sql'):
    p = subprocess.run(BASE + [DB, '-f', os.path.join(HERE, f)], capture_output=True, text=True)
    if p.returncode:
        sys.exit(p.stderr[:400])
q('''alter table storage.objects add column if not exists metadata jsonb;
     alter table public.profiles add column if not exists avatar_url text;
     create table if not exists public.experiences (id serial primary key, image_url text, gallery_urls text[]);
     create schema if not exists ops; create table ops.social_photo_sizes (url text);
     create table public.anything_new (j jsonb);
     create table t_rows (id uuid);''')
for i in (1, 2):
    p = subprocess.run(BASE + [DB, '-f', MIG], capture_output=True, text=True)
    check(p.returncode == 0, f'migration applies (run {i}) {p.stderr[-300:]}')

cols = q("select string_agg(column_name||':'||data_type, ',') from information_schema.columns where table_schema='public' and table_name='property_applications' and is_nullable='NO' and column_default is null")
names = [c.split(':') for c in cols.split(',') if c]
fill = {'text': "'x'", 'integer': '1', 'numeric': '1', 'uuid': 'gen_random_uuid()'}


def listing(photos, cover=None):
    d = {n: fill.get(t, "'{}'") for n, t in names}
    d['photo_urls'] = 'array[' + ','.join(f"'{URL}property-photos/{p}'" for p in photos) + ']::text[]'
    if cover:
        d['cover_photo_url'] = f"'{URL}property-photos/{cover}'"
    return q(f"insert into public.property_applications ({','.join(d)}) values ({','.join(d.values())}) returning id")


# References
fam = lambda s: [f'{s}.jpg', f'{s}-400.webp', f'{s}-800.webp', f'{s}-1600.webp']
for s in ('1-a_b', '2-b', '3-c', '4-json', '5-cached', '6-enc', 'dir/activities/7'):
    for n in fam(s):
        obj(n)
obj('1-a_b.webp')          # replaced original: its copies belong to 1-a_b.jpg now
obj('8 odd (1).jpg')       # unusual name: never offered
a = listing(['1-a_b.jpg', '2-b.jpg'], '2-b.jpg')
listing(['dir/activities/7.jpg'])
q(f"insert into public.anything_new values ('{{\"deep\":[{{\"u\":\"{URL}property-photos/4-json.jpg?v=2\"}}]}}'), ('{{\"u\":\"https://img.test/?src=property-photos%2F6-enc.jpg\"}}')")
q(f"insert into ops.social_photo_sizes values ('{URL}property-photos/5-cached.jpg')")
check(unref() == {'1-a_b.webp', *fam('3-c'), *fam('5-cached')}, f'only unused files are offered; new tables, JSON and encoded URLs count, the size cache does not: {sorted(unref())}')

# Avatars match on the full path, not on the shared file name
u1, u2 = 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'
obj(f'{u1}/avatar.jpg', 'avatars'); obj(f'{u2}/avatar.jpg', 'avatars')
q(f"insert into public.anything_new values ('{{\"a\":\"{URL}avatars/{u1}/avatar.jpg?t=1\"}}')")
check(f'{u2}/avatar.jpg' in unref() and f'{u1}/avatar.jpg' not in unref(), "one user's avatar does not protect another's")

# Queue
q(f"update public.property_applications set title='y' where id='{a}'")
q(f"update public.property_applications set photo_urls=array_append(photo_urls,'{URL}property-photos/9-new.jpg') where id='{a}'")
check(q('select count(*) from ops.storage_delete_queue') == '0', 'editing text or adding a photo queues nothing')
q(f"update public.property_applications set photo_urls=array_remove(photo_urls,'{URL}property-photos/2-b.jpg') where id='{a}'")
check(q('select count(*) from ops.storage_delete_queue') == '0', 'a removed photo that is still the cover is not queued')
q(f"update public.property_applications set cover_photo_url=null where id='{a}'")
check(q('select name from ops.storage_delete_queue') == '2-b.jpg', 'dropping the last use queues it')
check(candidates('queue')[1] == set(), 'nothing is deleted in the first 2 hours')
q("update ops.storage_delete_queue set queued_at=now()-interval '3 hours'")
rid, c = candidates('queue')
check(c == set(fam('2-b')), f'the photo and all three copies are deleted, no other orphan: {sorted(c)}')
other = listing(['2-b.jpg'])
check(candidates('queue')[1] == set(), 'a queued photo that is used again is kept')
q(f"delete from public.property_applications where id='{other}'")
q(f"delete from public.property_applications where id='{a}'")
check(set(q('select name from ops.storage_delete_queue').split()) >= {'1-a_b.jpg', '2-b.jpg'}, 'deleting a listing queues its photos')
q("update ops.storage_delete_queue set queued_at=now()-interval '3 hours'")
q(f"select public.storage_cleanup_finish({rid},1,'[{{\"bucket_id\":\"property-photos\",\"name\":\"2-b.jpg\",\"bytes\":10}}]')")
check(q('select name||bytes from ops.storage_deletions') == '2-b.jpg10' and q(f'select deleted||\'/\'||bytes from ops.storage_cleanup_runs where id={rid}') == '1/10', 'each deleted file and the run totals are logged')
check(q('select count(*) from ops.storage_delete_queue') == '0', 'settled queue entries are cleared')
check(run(f'select * from public.storage_cleanup_candidates({rid})').returncode != 0, 'a finished run cannot be replayed')

# Sweep
obj('10-fresh.jpg', days=6); obj('11-old.jpg', days=8)
_, c = candidates('sweep')
check('11-old.jpg' in c and '10-fresh.jpg' not in c, 'the sweep leaves anything under 7 days old')
q("insert into storage.objects (bucket_id,name,created_at,metadata) select 'property-photos','99-'||g||'.jpg',now()-interval '30 days','{\"size\":1}' from generate_series(1,80) g")
p = run(f"select * from public.storage_cleanup_candidates({new_run('sweep')})")
check(p.returncode != 0 and 'sweep refused' in p.stderr, 'the sweep refuses when most of a bucket looks unused')

# Rejected listings
old = listing(['12-prerule.jpg'])
q(f"update public.property_applications set status='rejected' where id='{old}'")
for i in (1, 2):
    p = subprocess.run(BASE + [DB, '-f', RETENTION], capture_output=True, text=True)
    check(p.returncode == 0, f'retention migration applies (run {i})')
at = lambda i: q(f"select rejected_at is not null from public.property_applications where id='{i}'")
r1, r2, ok = listing(['13-r.jpg'], '13-r.jpg'), listing(['14-r.jpg']), listing(['15-live.jpg'])
q(f"update public.property_applications set status='approved' where id='{ok}'")
q(f"update public.property_applications set status='rejected' where id in ('{r1}','{r2}')")
check(at(r1) == 't' and at(ok) == 'f' and at(old) == 'f', 'rejecting records the date; approved and earlier rejections have none')
q(f"update public.property_applications set rejected_at=now()-interval '91 days' where id='{r1}'")
q(f"update public.property_applications set rejected_at=now()-interval '89 days' where id='{r2}'")
q(f"update public.property_applications set title='z', status='rejected' where id='{r1}'")
q('delete from ops.storage_delete_queue')
check(q('select ops.clear_old_rejected_photos()') == '1', 'only the listing past 90 days is cleared; saving a rejected row again does not restart the clock')
check(q('select name from ops.storage_delete_queue') == '13-r.jpg', 'its files are queued')
check(q('select ops.clear_old_rejected_photos()') == '0', 'a second run has nothing to do')
q(f"update public.property_applications set status='approved' where id='{r2}'")
check(at(r2) == 'f', 'approving after a rejection clears the date')

for role in ('anon', 'authenticated'):
    for sql in ('select * from ops.storage_deletions', 'select * from public.storage_cleanup_candidates(1)', "select public.storage_cleanup_finish(1,0,'[]')"):
        check(run(f'set role {role}; {sql}').returncode != 0, f'{role} cannot run: {sql[:50]}')

run(f'drop database if exists {DB}', 'postgres')
print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
sys.exit(1 if FAILED else 0)
