#!/usr/bin/env python3
"""Tests for supabase/migrations/20261204120000_booking_abuse_limits.sql.

Runs against a LOCAL, disposable PostgreSQL 17 (never production):

  PSQL=/opt/homebrew/opt/postgresql@17/bin/psql PGHOST=/tmp/rcpg PGPORT=55432 \\
    python3 supabase/tests/db/booking_limits_test.py

Builds the database the same way as concurrency_test.py (bootstrap,
prod_structure, the no-overlap migration, then this one) and checks every
limit, its boundary, its retry time, the agency exemption, the privileges,
two parallel races, and that the migration can be applied twice.
Exit code 0 = all pass.
"""
import json
import os
import re
import sys
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
os.environ.setdefault('RC_TEST_DB', 'rc_booking_limits_test')
import concurrency_test as ct  # noqa: E402  (shared psql + barrier helpers)

LIMITS = os.environ.get('RC_LIMITS_MIGRATION') or os.path.join(ct.ROOT, 'supabase', 'migrations', '20261204120000_booking_abuse_limits.sql')
CLEANUP = os.environ.get('RC_CLEANUP_MIGRATION') or os.path.join(ct.ROOT, 'supabase', 'migrations', '20261204130000_blocked_emails_cleanup_kind.sql')
ct.MIGRATIONS = [
    os.path.join(ct.ROOT, 'supabase', 'migrations', '20260917160000_booking_no_overlap.sql'),
    LIMITS,
]
q, run, parallel = ct.q, ct.run, ct.parallel

FAILED = []


def check(cond, label):
    print(('  ok   ' if cond else '  FAIL ') + label, flush=True)
    if not cond:
        FAILED.append(label)


def acct(verified=None, email=None):
    """A new account. verified=None → no profiles row at all."""
    cid = str(uuid.uuid4())
    if verified is not None:
        q(f"insert into public.profiles (id, email, phone_verified) values ('{cid}', '{email or cid + '@example.test'}', {str(verified).lower()})")
    return cid


def iphash():
    return uuid.uuid4().hex + uuid.uuid4().hex  # 64 hex chars, like an HMAC-SHA256


_day = [0]


def dates():
    """A fresh future stay per call, so overlap never interferes with a limit."""
    _day[0] += 3
    return f"current_date + {_day[0]}", f"current_date + {_day[0] + 2}"


def booking(cid, status='pending_host_approval', email=None, corporate=None, payment_status=None, method=None, prop=None):
    ci, co = dates()
    obj = {
        'property_id': prop or str(uuid.uuid4()), 'status': status,
        'user_email': email or f'{cid}@example.test', 'property_title': 'T',
        'guests': 1, 'total_price': 100, 'customer_id': cid,
    }
    if corporate:
        obj['corporate_id'] = corporate
    if payment_status:
        obj['payment_status'] = payment_status
    if method:
        obj['payment_method'] = method
    body = json.dumps(obj)[:-1] + f', "check_in": "\' || ({ci})::text || \'", "check_out": "\' || ({co})::text || \'"}}'
    return f"('{body}')::jsonb"


def create(cid, ip=None, hatch=False, **kw):
    ip_sql = f"'{ip}'" if ip else 'null'
    return run(f"select public.create_booking_checked({booking(cid, **kw)}, {ip_sql}, {str(hatch).lower()}) ->> 'id';", check=False)


def ok(p):
    return p.returncode == 0


def refused(p, code):
    return p.returncode != 0 and f'ERROR:  {code}' in p.stderr


def detail(p):
    m = re.search(r'DETAIL:\s+(\{.*\})', p.stderr)
    return json.loads(m.group(1)) if m else {}


def past(cid, status, created_ago, method='pay_now', payment_status=None, stay_offset=30, nights=2):
    """Insert a historic booking directly (bypassing the limits) for an account."""
    ps = f"'{payment_status}'" if payment_status else 'null'
    q(f"insert into public.bookings (property_id, check_in, check_out, status, payment_status, payment_method, user_email, property_title, total_price, customer_id, created_at) "
      f"values ('{uuid.uuid4()}', current_date + {stay_offset}, current_date + {stay_offset + nights}, '{status}', {ps}, '{method}', 'x@example.test', 'T', 100, '{cid}', now() - interval '{created_ago}')")


def secs_between(iso, interval_sql):
    return float(q(f"select abs(extract(epoch from ('{iso}'::timestamptz - ({interval_sql}))))"))


# ── Scenarios ─────────────────────────────────────────────────────────────────

SEED = {  # blocked_emails rows that exist BEFORE the migration, like production's 7
    'ban1@example.test': ('Deleted by admin', 'deleted_from_supabase'),
    'ban2@example.test': ('Blocked by admin', 'manual_block'),
    'cleanup@example.test': ('unconfirmed', 'deleted_from_supabase'),
    'cleanup.old@example.test': ('unconfirmed', 'deleted_from_supabase'),
    'bounce@example.test': ('Permanent bounce: {"statusCode":422}', 'application_submitted_host/abc'),
}


def seed_blocklist():
    for e, (r, src) in SEED.items():
        q(f"insert into public.blocked_emails (email, blocked_reason, source) values ('{e}', $${r}$$, '{src}')")


def t_backfill():
    print('blocked_emails kind backfill + trigger')
    kinds = dict(l.split('|') for l in q("select email || '|' || kind from public.blocked_emails where email like '%@example.test' order by 1").splitlines())
    check(kinds == {'ban1@example.test': 'admin_ban', 'ban2@example.test': 'admin_ban', 'cleanup@example.test': 'admin_cleanup', 'cleanup.old@example.test': 'admin_cleanup', 'bounce@example.test': 'bounce'},
          f'backfill: 2 admin bans, 1 cleanup, 1 bounce ({kinds})')
    for e, want in (('ban1@example.test', 'ACCOUNT_BLOCKED'), ('ban2@example.test', 'ACCOUNT_BLOCKED')):
        check(refused(create(acct(True), email=e), want), f'{e}: admin ban blocks booking')
    for e in ('cleanup@example.test', 'bounce@example.test'):
        check(ok(create(acct(True), email=e)), f'{e}: does NOT block booking')
    up = "insert into public.blocked_emails (email, blocked_reason, source, bounce_type) values ('{e}', '{r}', '{s}', 'permanent') on conflict (email) do update set blocked_reason = excluded.blocked_reason, source = excluded.source, bounce_type = excluded.bounce_type, blocked_at = now()"
    q(up.format(e='ban1@example.test', r='Permanent bounce (HTTP 422)', s='booking_confirmation/xyz'))
    row = q("select kind || '|' || source || '|' || blocked_reason from public.blocked_emails where email = 'ban1@example.test'")
    check(row == 'admin_ban|deleted_from_supabase|Deleted by admin', f'a bounce upsert never demotes an admin ban, nor rewrites its source/reason ({row})')
    q(up.format(e='bounce@example.test', r='Blocked by admin', s='manual_block'))
    check(q("select kind from public.blocked_emails where email = 'bounce@example.test'") == 'admin_ban', 'an admin block promotes a bounce row to admin_ban')
    q(up.format(e='cleanup@example.test', r='spam', s='deleted_from_supabase'))
    check(q("select kind from public.blocked_emails where email = 'cleanup@example.test'") == 'admin_ban', 'a new admin delete promotes a cleanup row to admin_ban')
    q(up.format(e='fresh.bounce@example.test', r='Permanent bounce', s='host_broadcast/1'))
    check(q("select kind from public.blocked_emails where email = 'fresh.bounce@example.test'") == 'bounce', 'a new bounce row is kind bounce')
    q("insert into public.blocked_emails (email, kind, source) values ('sent.kind@example.test', 'admin_cleanup', 'manual_block')")
    check(q("select kind from public.blocked_emails where email = 'sent.kind@example.test'") == 'admin_ban', 'kind is derived from source; a kind sent by the writer is ignored')


def t_cleanup_kind():
    print('ban vs cleanup deletions (20261204130000)')
    check(q("select source from public.blocked_emails where email = 'cleanup.old@example.test'") == 'deleted_cleanup',
          'the backfilled cleanup row gets source deleted_cleanup')
    up = "insert into public.blocked_emails (email, blocked_reason, source, blocked_at) values ('{e}', '{r}', '{s}', now()) on conflict (email) do update set blocked_reason = excluded.blocked_reason, source = excluded.source, blocked_at = excluded.blocked_at"
    q(up.format(e='tidy@example.test', r='duplicate account', s='deleted_cleanup'))
    check(q("select kind from public.blocked_emails where email = 'tidy@example.test'") == 'admin_cleanup', 'a cleanup deletion is recorded as admin_cleanup')
    check(ok(create(acct(True), email='tidy@example.test')), '…and does not block booking')
    q(up.format(e='tidy@example.test', r='fraud', s='deleted_from_supabase'))
    check(q("select kind from public.blocked_emails where email = 'tidy@example.test'") == 'admin_ban', 'a later ban deletion turns it into a ban')
    check(refused(create(acct(True), email='tidy@example.test'), 'ACCOUNT_BLOCKED'), '…which blocks booking')
    q(up.format(e='tidy@example.test', r='oops', s='deleted_cleanup'))
    row = q("select kind || '|' || source || '|' || blocked_reason from public.blocked_emails where email = 'tidy@example.test'")
    check(row == 'admin_ban|deleted_from_supabase|fraud', f'a cleanup never lifts or rewrites a ban ({row})')
    q(up.format(e='mailfail@example.test', r='Permanent bounce', s='booking_confirmation/1'))
    q(up.format(e='mailfail@example.test', r='test account', s='deleted_cleanup'))
    check(q("select kind from public.blocked_emails where email = 'mailfail@example.test'") == 'admin_cleanup', 'a cleanup over a bounce row records the cleanup')
    q(up.format(e='mailfail@example.test', r='Permanent bounce again', s='host_broadcast/2'))
    check(q("select kind || '|' || blocked_reason from public.blocked_emails where email = 'mailfail@example.test'") == 'admin_cleanup|test account', 'a bounce does not rewrite a cleanup row')


def t_blocklist():
    print('blocklist (control 4)')
    a = acct(True)
    q("insert into public.blocked_emails (email, blocked_reason) values ('  Blocked.Guest@Example.TEST ', 'Deleted by admin')")
    check(refused(create(a, email='blocked.guest@example.test'), 'ACCOUNT_BLOCKED'), 'blocked email refused (case and spaces ignored)')
    check(refused(create(a, email='blocked.guest@example.test', corporate=str(uuid.uuid4())), 'ACCOUNT_BLOCKED'), 'blocklist also applies to agency bookings')
    check(ok(create(a, email='other.guest@example.test')), 'a different email on the same account is not blocked')
    check(q("select count(*) from public.bookings where user_email = 'blocked.guest@example.test'") == '0', 'nothing was written for the blocked email')


def t_account_rate():
    print('per-account rate limit (control 3a)')
    a = acct(True)
    past(a, 'confirmed', '61 minutes', payment_status='paid')  # outside the hour: not counted
    for i in range(5):
        check(ok(create(a, status='confirmed', payment_status='paid')), f'booking {i + 1} of 5 in the hour allowed')
    p = create(a, status='confirmed', payment_status='paid')
    check(refused(p, 'BOOKING_RATE_LIMITED'), '6th booking in the hour refused')
    d = detail(p)
    check(d.get('scope') == 'account', 'detail names the account scope')
    oldest = q(f"select min(created_at) from public.bookings where customer_id = '{a}' and created_at > now() - interval '1 hour'")
    check('retry_at' in d and secs_between(d['retry_at'], f"'{oldest}'::timestamptz + interval '1 hour'") < 1, 'retry_at = oldest booking in the hour + 1 h')
    check(ok(create(acct(True), status='confirmed', payment_status='paid')), 'another account is unaffected')
    check(ok(create(a, status='confirmed', payment_status='paid', corporate=str(uuid.uuid4()))), 'an agency booking is exempt')


def t_ip_rate():
    print('per-IP rate limit (control 3b)')
    ip = iphash()
    for i in range(10):
        check(ok(create(acct(True), ip=ip)), f'booking {i + 1} of 10 from one IP allowed (different accounts)')
    p = create(acct(True), ip=ip)
    check(refused(p, 'BOOKING_RATE_LIMITED') and detail(p).get('scope') == 'ip', '11th booking from that IP refused, scope ip')
    check(ok(create(acct(True), ip=iphash())), 'another IP is unaffected')
    check(ok(create(acct(True), ip=None)), 'no IP hash given → the IP limit is skipped')
    check(q(f"select count(*) from public.booking_client_meta where ip_hash = '{ip}'") == '10', 'exactly the 10 accepted bookings recorded their IP hash')
    check(refused(create(acct(True), ip='not-a-hash'), 'INVALID_BOOKING'), 'a malformed IP hash is refused')


def t_abandoned():
    print('abandoned card orders (control 3c)')
    a = acct(True)
    for ago in ('23 hours', '10 hours', '2 hours'):
        past(a, 'payment_failed', ago, payment_status='payment_failed')
    p = create(a, status='pending_payment', method='pay_now')
    check(refused(p, 'BOOKING_PAUSED'), '3 failed card orders within 24 h → paused')
    third = q(f"select max(created_at) from public.bookings where customer_id = '{a}'")
    check(secs_between(detail(p).get('retry_at', '1970-01-01'), f"'{third}'::timestamptz + interval '24 hours'") < 1, 'retry_at = third abandonment + 24 h')
    check(refused(create(a, status='pending_host_approval', method='pay_at_property'), 'BOOKING_PAUSED'), 'the pause covers pay-at-property too')

    g = acct(True)  # a 4th abandonment while paused extends the pause to 24 h after IT
    for ago in ('23 hours', '22 hours', '21 hours', '1 hour'):
        past(g, 'payment_failed', ago, payment_status='payment_failed')
    p = create(g)
    latest = q(f"select max(created_at) from public.bookings where customer_id = '{g}'")
    check(refused(p, 'BOOKING_PAUSED') and secs_between(detail(p).get('retry_at', '1970-01-01'), f"'{latest}'::timestamptz + interval '24 hours'") < 1,
          'retry_at follows the LATEST abandonment that completes a set of 3')

    b = acct(True)  # 3 abandonments, but never 3 inside one 24 h window
    for ago in ('47 hours', '30 hours', '2 hours'):
        past(b, 'payment_failed', ago, payment_status='payment_failed')
    check(ok(create(b)), 'three abandonments spread over 45 h → not paused')

    c = acct(True)  # 3 inside 24 h, but the third was 25 h ago → pause over
    for ago in ('40 hours', '30 hours', '25 hours'):
        past(c, 'payment_failed', ago, payment_status='payment_failed')
    check(ok(create(c)), 'pause ends 24 h after the third abandonment')

    d = acct(True)  # stale hold + cancelled-unpaid count; a live hold and a paid-then-cancelled one do not
    past(d, 'pending_payment', '25 minutes', payment_status='pending_payment')
    past(d, 'cancelled', '3 hours', payment_status='cancelled')
    past(d, 'cancelled', '4 hours', payment_status='refunded')
    check(ok(create(d)), '2 abandoned + 1 refunded cancellation → allowed')
    past(d, 'payment_failed', '1 hour', payment_status='payment_failed')
    check(refused(create(d), 'BOOKING_PAUSED'), 'third abandonment (stale hold counted) → paused')

    e = acct(True)
    for ago in ('3 hours', '2 hours'):
        past(e, 'payment_failed', ago, payment_status='payment_failed')
    past(e, 'pending_payment', '5 minutes', payment_status='pending_payment')  # live hold: not abandoned (yet)
    check(ok(create(e)), 'a hold still inside its 20 minutes is not counted as abandoned')

    f = acct(True)
    for ago in ('3 hours', '2 hours', '1 hour'):
        past(f, 'payment_failed', ago, method='pay_at_property', payment_status='payment_failed')
    check(ok(create(f)), 'only card (pay_now) orders count')


def t_unpaid():
    print('live unpaid bookings (control 2)')
    v = acct(True)
    for i in range(3):
        check(ok(create(v)), f'SMS-verified: unpaid request {i + 1} of 3 allowed')
    p = create(v)
    check(refused(p, 'UNPAID_LIMIT') and detail(p).get('limit') == 3, 'SMS-verified: 4th refused, limit 3')
    check(ok(create(v, status='pending_payment', method='pay_now')), 'SMS-verified at the limit can still start a card payment')
    check(ok(create(v, status='pending_payment', method='pay_now')), "…and its own live card holds never count")

    pd = acct(True)
    for _ in range(3):
        past(pd, 'confirmed', '1 day', payment_status='paid', stay_offset=5)  # paid stays soon
    check(ok(create(pd)) and ok(create(pd)) and ok(create(pd)) and refused(create(pd), 'UNPAID_LIMIT'), 'paid future bookings do not count toward the limit')

    far = acct(True)  # confirmed pay-at-property: counts only from 30 days before check-in
    past(far, 'confirmed', '1 day', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=31)
    past(far, 'confirmed', '1 day', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=90)
    past(far, 'confirmed', '1 day', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=200)
    check(ok(create(far)) and ok(create(far)) and ok(create(far)), 'confirmed stays more than 30 days out do not count')
    near = acct(True)
    for off in (30, 10):
        past(near, 'confirmed', '1 day', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=off)
    check(ok(create(near)) and refused(create(near), 'UNPAID_LIMIT'), 'confirmed stays within 30 days of check-in count (day 30 included)')
    req = acct(True)  # a request awaiting the host counts however far out it is
    for off in (100, 200, 300):
        past(req, 'pending_host_approval', '1 hour', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=off)
    check(refused(create(req), 'UNPAID_LIMIT'), 'requests awaiting the host count whatever their dates')

    u = acct(False)
    check(ok(create(u)), 'not SMS-verified: 1st unpaid allowed')
    p = create(u)
    check(refused(p, 'UNPAID_LIMIT') and detail(p).get('limit') == 1, 'not SMS-verified: 2nd refused, limit 1')
    uc = acct(False)
    check(ok(create(uc, status='pending_payment', method='pay_now')), 'not SMS-verified: a card hold is allowed')
    check(refused(create(uc, status='pending_payment', method='pay_now'), 'UNPAID_LIMIT'), "not SMS-verified: its live card hold counts → a 2nd hold is refused")
    n = acct(None)
    check(ok(create(n)) and refused(create(n), 'UNPAID_LIMIT'), 'no profile row → treated as limit 1')

    w = acct(True)
    past(w, 'confirmed', '30 days', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=-5, nights=2)  # stay over
    past(w, 'rejected', '2 days', method='pay_at_property', payment_status='cancelled')
    past(w, 'cancelled', '2 days', method='pay_at_property', payment_status='cancelled', stay_offset=5)
    check(ok(create(w)) and ok(create(w)) and ok(create(w)), 'past stays, rejected and cancelled requests do not count')
    x = acct(True)
    past(x, 'confirmed', '3 days', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=-1, nights=3)
    check(ok(create(x)) and ok(create(x)) and refused(create(x), 'UNPAID_LIMIT'), 'a pay-at-property stay in progress counts until check-out')
    corp = str(uuid.uuid4())
    for i in range(4):
        check(ok(create(u, corporate=corp)), f'agency booking {i + 1} exempt from the unpaid limit')


def t_hatch():
    print('TEST HATCH')
    h = acct(True)
    ip = iphash()
    for _ in range(3):
        past(h, 'payment_failed', '1 hour', payment_status='payment_failed')
    check(refused(create(h), 'BOOKING_PAUSED'), 'without the hatch the account is paused')
    ids = [create(h, ip=ip, hatch=True) for _ in range(12)]
    check(all(ok(p) for p in ids), 'with the hatch: 12 unpaid bookings in a row, paused, one IP → all allowed')
    check(q(f"select count(*) from public.booking_limit_test_hatch_uses where customer_id = '{h}'") == '12', 'every hatch booking is recorded in booking_limit_test_hatch_uses')
    check(q(f"select count(*) from public.booking_client_meta where ip_hash = '{ip}'") == '12', 'hatch bookings still record their IP hash')
    check(refused(create(h, hatch=True, email='ban2@example.test'), 'ACCOUNT_BLOCKED'), 'the hatch does not bypass an admin ban')
    check(q("select count(*) from public.booking_limit_test_hatch_uses b join public.bookings k on k.id = b.booking_id where k.customer_id <> b.customer_id") == '0', 'audit rows match the booking account')
    check(refused(create(acct(True), ip=ip), 'BOOKING_RATE_LIMITED'), 'a normal account on that IP is still IP-limited by the hatch bookings')


def t_order():
    print('missing account and lock order')
    body = booking(str(uuid.uuid4())).replace('"customer_id": ', '"x_customer": ')
    p = run(f"select public.create_booking_checked({body});", check=False)
    check(refused(p, 'INVALID_BOOKING'), 'no customer_id → INVALID_BOOKING')
    a = acct(True)
    check(ok(run(f"select public.create_booking_checked({booking(a)}) ->> 'id';", check=False)), 'one-argument call still works')
    check(ok(run(f"select public.create_booking_checked(p_booking => {booking(a)}) ->> 'id';", check=False)), 'named one-argument call (what PostgREST sends for the deployed bog-payment) still works')
    check(ok(run(f"select public.create_booking_checked(p_booking => {booking(a)}, p_client_ip_hash => null) ->> 'id';", check=False)), 'named two-argument call works')


def t_privileges():
    print('privileges')
    for role in ('anon', 'authenticated'):
        p = run(f"set role {role}; select count(*) from public.booking_client_meta;", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot read booking_client_meta')
        p = run(f"set role {role}; select count(*) from public.booking_limit_test_hatch_uses;", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot read booking_limit_test_hatch_uses')
        p = run(f"set role {role}; select public.assert_booking_allowed(gen_random_uuid(), 'a@b.c', null, false, true, 'pending');", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot execute assert_booking_allowed')
        p = run(f"set role {role}; select public.create_booking_checked({booking(acct(True))}, null, true);", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot execute create_booking_checked')
    p = run(f"set role service_role; select public.create_booking_checked({booking(acct(True))}, '{iphash()}') ->> 'id';", check=False)
    check(ok(p), 'service_role can create a booking with an IP hash')


def t_races():
    print('parallel races (REPEAT times each)')
    bad = 0
    for _ in range(ct.REPEAT):
        a = acct(True)
        res = parallel([f"select public.create_booking_checked({booking(a)}) ->> 'id';" for _ in range(6)])
        if sum(1 for r in res if r[0] == 0) != 3:
            bad += 1
    check(bad == 0, f'6 parallel requests, SMS account → exactly 3 unpaid bookings, every run ({bad} bad)')
    bad = 0
    for _ in range(ct.REPEAT):
        ip = iphash()
        res = parallel([f"select public.create_booking_checked({booking(acct(True))}, '{ip}') ->> 'id';" for _ in range(13)])
        if sum(1 for r in res if r[0] == 0) != 10:
            bad += 1
    check(bad == 0, f'13 parallel requests from one IP → exactly 10 bookings, every run ({bad} bad)')


def t_rerun():
    print('re-run')
    try:
        ct.run_file(LIMITS)
        ct.run_file(CLEANUP)
        check(True, 'both migrations apply a second time without error')
    except RuntimeError as e:
        check(False, f'migration re-run failed: {e}')
    check(q("select count(*) from pg_proc where proname = 'create_booking_checked'") == '1', 'exactly one create_booking_checked exists')
    check(q("select count(*) from pg_proc where proname = 'assert_booking_allowed'") == '1', 'exactly one assert_booking_allowed exists')
    check(q("select count(*) from pg_trigger where tgname = 'blocked_emails_kind'") == '1', 'exactly one blocked_emails_kind trigger')


def main():
    ct.MIGRATIONS = ct.MIGRATIONS[:1]  # build without the limits migration…
    ct.setup()
    seed_blocklist()                    # …seed blocklist rows like production's…
    ct.run_file(LIMITS)                 # …then apply it, so the backfill is tested
    ct.run_file(CLEANUP)
    for t in (t_backfill, t_cleanup_kind, t_blocklist, t_account_rate, t_ip_rate, t_abandoned, t_unpaid, t_hatch, t_order, t_privileges, t_races, t_rerun):
        try:
            t()
        except Exception as e:  # noqa: BLE001
            check(False, f'{t.__name__} crashed: {str(e)[:300]}')
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


if __name__ == '__main__':
    main()
