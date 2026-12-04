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


def create(cid, ip=None, **kw):
    ip_sql = f"'{ip}'" if ip else 'null'
    return run(f"select public.create_booking_checked({booking(cid, **kw)}, {ip_sql}) ->> 'id';", check=False)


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
    check(ok(create(v)), 'SMS-verified: 1st unpaid request allowed')
    check(ok(create(v, status='pending_payment', method='pay_now')), 'SMS-verified: 2nd unpaid (a live card hold) allowed')
    p = create(v)
    check(refused(p, 'UNPAID_LIMIT') and detail(p).get('limit') == 2, 'SMS-verified: 3rd refused, limit 2')
    pd = acct(True)
    for _ in range(3):
        past(pd, 'confirmed', '1 day', payment_status='paid')  # paid future stays
    check(ok(create(pd)) and ok(create(pd)) and refused(create(pd), 'UNPAID_LIMIT'), 'paid future bookings do not count toward the limit')

    u = acct(False)
    check(ok(create(u)), 'not SMS-verified: 1st unpaid allowed')
    p = create(u)
    check(refused(p, 'UNPAID_LIMIT') and detail(p).get('limit') == 1, 'not SMS-verified: 2nd refused, limit 1')
    n = acct(None)
    check(ok(create(n)) and refused(create(n), 'UNPAID_LIMIT'), 'no profile row → treated as limit 1')

    w = acct(True)
    past(w, 'confirmed', '30 days', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=-5, nights=2)  # stay over
    past(w, 'pending_payment', '25 minutes', payment_status='pending_payment')  # expired hold
    past(w, 'rejected', '2 days', method='pay_at_property', payment_status='cancelled')
    check(ok(create(w)) and ok(create(w)), 'past stays, expired holds and rejected requests do not count')
    x = acct(True)
    past(x, 'confirmed', '3 days', method='pay_at_property', payment_status='pending_on_arrival', stay_offset=-1, nights=3)
    check(ok(create(x)) and refused(create(x), 'UNPAID_LIMIT'), 'a pay-at-property stay in progress counts until check-out')
    corp = str(uuid.uuid4())
    for i in range(4):
        check(ok(create(u, corporate=corp)), f'agency booking {i + 1} exempt from the unpaid limit')


def t_order():
    print('missing account and lock order')
    body = booking(str(uuid.uuid4())).replace('"customer_id": ', '"x_customer": ')
    p = run(f"select public.create_booking_checked({body});", check=False)
    check(refused(p, 'INVALID_BOOKING'), 'no customer_id → INVALID_BOOKING')
    a = acct(True)
    check(ok(run(f"select public.create_booking_checked({booking(a)}) ->> 'id';", check=False)), 'one-argument call (old bog-payment) still works')


def t_privileges():
    print('privileges')
    for role in ('anon', 'authenticated'):
        p = run(f"set role {role}; select count(*) from public.booking_client_meta;", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot read booking_client_meta')
        p = run(f"set role {role}; select public.assert_booking_allowed(gen_random_uuid(), 'a@b.c', null, false);", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot execute assert_booking_allowed')
        p = run(f"set role {role}; select public.create_booking_checked({booking(acct(True))}, null);", check=False)
        check(p.returncode != 0 and 'permission denied' in p.stderr, f'{role} cannot execute create_booking_checked')
    p = run(f"set role service_role; select public.create_booking_checked({booking(acct(True))}, '{iphash()}') ->> 'id';", check=False)
    check(ok(p), 'service_role can create a booking with an IP hash')


def t_races():
    print('parallel races (REPEAT times each)')
    bad = 0
    for _ in range(ct.REPEAT):
        a = acct(True)
        res = parallel([f"select public.create_booking_checked({booking(a)}) ->> 'id';" for _ in range(6)])
        if sum(1 for r in res if r[0] == 0) != 2:
            bad += 1
    check(bad == 0, f'6 parallel requests, SMS account → exactly 2 unpaid bookings, every run ({bad} bad)')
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
        check(True, 'migration applies a second time without error')
    except RuntimeError as e:
        check(False, f'migration re-run failed: {e}')
    check(q("select count(*) from pg_proc where proname = 'create_booking_checked'") == '1', 'exactly one create_booking_checked exists')


def main():
    ct.setup()
    for t in (t_blocklist, t_account_rate, t_ip_rate, t_abandoned, t_unpaid, t_order, t_privileges, t_races, t_rerun):
        try:
            t()
        except Exception as e:  # noqa: BLE001
            check(False, f'{t.__name__} crashed: {str(e)[:300]}')
    print('ALL PASS' if not FAILED else f'{len(FAILED)} FAILURE(S)')
    sys.exit(1 if FAILED else 0)


if __name__ == '__main__':
    main()
