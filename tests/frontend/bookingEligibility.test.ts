// The booking widget decides up front whether the visitor can book, with the
// same rule bog-payment applies at the end (phone_verified, nothing else).
//
// Run: node --test tests/frontend/bookingEligibility.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eligibilityFor, needsAction } from '../../src/lib/bookingEligibility.ts';

// Same rule as src/lib/otp.ts normalizeGeoPhone (that module imports the
// Supabase client, so it is not imported here).
function normalizeGeoPhone(input: string): string | null {
  let d = (input ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('995')) {
    // already country-coded
  } else if (d.length === 10 && d.startsWith('0')) {
    d = '995' + d.slice(1);
  } else if (d.length === 9) {
    d = '995' + d;
  }
  return /^995\d{9}$/.test(d) ? d : null;
}

const ROOT = join(import.meta.dirname, '..', '..');

test('signed out', () => {
  assert.deepEqual(eligibilityFor(false, null, normalizeGeoPhone), { status: 'signed_out' });
  assert.deepEqual(eligibilityFor(false, { phone_verified: true }, normalizeGeoPhone), { status: 'signed_out' });
});

test('verified is the only thing that makes a signed-in user eligible (the server rule)', () => {
  assert.equal(eligibilityFor(true, { phone: '995555123456', phone_verified: true }, normalizeGeoPhone).status, 'eligible');
  // bog-payment reads phone_verified only, so the widget must not demand more.
  assert.equal(eligibilityFor(true, { phone: '', phone_verified: true }, normalizeGeoPhone).status, 'eligible');
});

test('no profile row or no number → phone_missing', () => {
  assert.deepEqual(eligibilityFor(true, null, normalizeGeoPhone), { status: 'phone_missing' });
  assert.deepEqual(eligibilityFor(true, { phone: '  ', phone_verified: false }, normalizeGeoPhone), { status: 'phone_missing' });
  assert.deepEqual(eligibilityFor(true, { phone: null, phone_verified: null }, normalizeGeoPhone), { status: 'phone_missing' });
});

test('a saved but unverified number → phone_unverified, Georgian or not', () => {
  assert.deepEqual(eligibilityFor(true, { phone: '995555123456', phone_verified: false }, normalizeGeoPhone),
    { status: 'phone_unverified', phone: '995555123456', georgian: true });
  assert.deepEqual(eligibilityFor(true, { phone: '+995 555 12 34 56' }, normalizeGeoPhone),
    { status: 'phone_unverified', phone: '+995 555 12 34 56', georgian: true });
  assert.deepEqual(eligibilityFor(true, { phone: '+44 7911 123456', phone_verified: false }, normalizeGeoPhone),
    { status: 'phone_unverified', phone: '+44 7911 123456', georgian: false });
});

test('the widget shows a fix-it notice exactly when the visitor cannot book yet', () => {
  assert.equal(needsAction({ status: 'checking' }), false);
  assert.equal(needsAction({ status: 'eligible' }), false);
  assert.equal(needsAction({ status: 'signed_out' }), true);
  assert.equal(needsAction({ status: 'phone_missing' }), true);
  assert.equal(needsAction({ status: 'phone_unverified', phone: 'x', georgian: true }), true);
});

test('this copy of normalizeGeoPhone is identical to src/lib/geoPhone.ts (re-exported by otp.ts)', () => {
  // From the declaration's opening brace to the first line that is just "}".
  const body = (s: string, decl: string) => {
    const fn = s.slice(s.indexOf(decl));
    return fn.slice(fn.indexOf('{'), fn.indexOf('\n}\n') + 2).replace(/\s+/g, ' ');
  };
  const src = readFileSync(join(ROOT, 'src', 'lib', 'geoPhone.ts'), 'utf8');
  const here = readFileSync(join(ROOT, 'tests', 'frontend', 'bookingEligibility.test.ts'), 'utf8');
  const copy = body(here, 'function normalizeGeoPhone(input');
  assert.ok(copy.includes('return /^995'), copy);
  assert.equal(copy, body(src, 'export function normalizeGeoPhone(input'));
});

test('the server code the widget translates is still the one bog-payment returns', () => {
  const handler = readFileSync(join(ROOT, 'supabase', 'functions', 'bog-payment', 'handler.ts'), 'utf8');
  assert.match(handler, /jsonErr\('PHONE_NOT_VERIFIED', 403\)/);
  const page = readFileSync(join(ROOT, 'src', 'pages', 'property', 'page.tsx'), 'utf8');
  assert.match(page, /'PHONE_NOT_VERIFIED'/);
});

test('phase 3: an email-method account with an international number is eligible, card only', () => {
  assert.deepEqual(eligibilityFor(true, { phone: '+447911123456', phone_verified: false, verification_method: 'email' }, normalizeGeoPhone),
    { status: 'eligible', identity: 'email' });
  assert.deepEqual(eligibilityFor(true, { phone: '995555123456', phone_verified: true, verification_method: 'sms' }, normalizeGeoPhone),
    { status: 'eligible', identity: 'sms' });
  // the email method never makes a Georgian or a bare number eligible
  for (const phone of ['+995555123456', '447911123456']) {
    assert.equal(eligibilityFor(true, { phone, phone_verified: false, verification_method: 'email' }, normalizeGeoPhone).status, 'phone_unverified', phone);
  }
});
