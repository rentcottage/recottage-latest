// Google sign-in from a listing's booking widget returns to that listing with
// its dates and guests — and never to anywhere else.
//
// Run: node --test tests/frontend/authReturn.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUTH_RETURN_TTL_MS, forgetAuthReturn, listingReturnPath, rememberAuthReturn, safeListingPath, takeAuthReturn,
} from '../../src/lib/authReturn.ts';

const ID = '05c37c83-0f43-4f11-8155-95813a348c7e';
const ROOT = join(import.meta.dirname, '..', '..');

function memory() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

test('round trip: the listing comes back with dates and guests, once', () => {
  const s = memory();
  rememberAuthReturn({ propertyId: ID, checkIn: '2026-12-20', checkOut: '2026-12-22', guests: '2' }, s, 1000);
  assert.equal(takeAuthReturn(s, 2000), `/property/${ID}?checkIn=2026-12-20&checkOut=2026-12-22&guests=2`);
  assert.equal(takeAuthReturn(s, 2000), null, 'consumed');
});

test('no dates chosen yet → just the listing', () => {
  assert.equal(listingReturnPath({ propertyId: ID, checkIn: '', checkOut: '', guests: '' }), `/property/${ID}`);
});

test('expired, from the future, or forgotten → nothing', () => {
  const s = memory();
  rememberAuthReturn({ propertyId: ID }, s, 0);
  assert.equal(takeAuthReturn(s, AUTH_RETURN_TTL_MS + 1), null);
  rememberAuthReturn({ propertyId: ID }, s, 5000);
  assert.equal(takeAuthReturn(s, 1000), null);
  rememberAuthReturn({ propertyId: ID }, s, 0);
  forgetAuthReturn(s);
  assert.equal(takeAuthReturn(s, 1), null);
});

test('never an open redirect: only a rebuilt /property/<uuid> path', () => {
  for (const bad of [
    'https://evil.example/', '//evil.example/property/' + ID, '/profile', '/property/../admin',
    `/property/${ID}/x`, '/property/not-a-uuid', 'javascript:alert(1)', 42, null,
  ]) assert.equal(safeListingPath(bad), null, String(bad));
  // unknown or malformed params are dropped, not passed through
  assert.equal(
    safeListingPath(`/property/${ID}?checkIn=2026-12-20&next=https://evil.example&guests=999&checkOut=<x>`),
    `/property/${ID}?checkIn=2026-12-20`,
  );
  const s = memory();
  s.setItem('rc_auth_return', JSON.stringify({ path: 'https://evil.example/', at: 1 }));
  assert.equal(takeAuthReturn(s, 2), null);
  s.setItem('rc_auth_return', 'not json');
  assert.equal(takeAuthReturn(s, 2), null);
});

test('/auth/callback sends the visitor back through takeAuthReturn on both sign-in paths', () => {
  const src = readFileSync(join(ROOT, 'src', 'pages', 'auth-callback', 'page.tsx'), 'utf8');
  assert.equal((src.match(/takeAuthReturn\(\)/g) ?? []).length, 2, 'session-present and SIGNED_IN paths');
});
