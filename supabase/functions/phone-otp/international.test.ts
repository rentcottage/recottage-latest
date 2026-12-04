// The email path's number rules. Run: node --test supabase/functions/phone-otp/international.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { classifyInternational, emailPathRefusal, type ParsePhone } from './international.ts';

const parse = parsePhoneNumberFromString as unknown as ParsePhone;
const HERE = new URL('.', import.meta.url).pathname;
const ROOT = join(HERE, '..', '..', '..');

// public.phone_key() from 20261204140000_phone_key_international.sql, line for line.
function phoneKeySql(p: string | null): string | null {
  const t = (p ?? '').trim();
  const d = (p ?? '').replace(/[^0-9]/g, '');
  if (d === '') return null;
  if (t.startsWith('+')) return '+' + d;
  if (d.startsWith('00') && d.length > 2) return '+' + d.slice(2);
  if (d.length === 12 && d.startsWith('995')) return '+' + d;
  if (d.length === 9) return '+995' + d;
  if (d.length === 10 && d.startsWith('0')) return '+995' + d.slice(1);
  return d;
}

test('accepted: full international non-Georgian numbers → E.164', () => {
  const cases: Array<[string, string, string]> = [
    ['+447911123456', '+447911123456', 'GG'],
    ['+44 7911 123456', '+447911123456', 'GG'],
    ['0044 7911 123456', '+447911123456', 'GG'],
    ['+1 (202) 555-0143', '+12025550143', 'US'],
    ['+49 30 123456', '+4930123456', 'DE'],
    ['+380 50 123 4567', '+380501234567', 'UA'],
    ['+974 5512 3456', '+97455123456', 'QA'],
    ['  +7 840 123 4567 ', '+78401234567', 'RU'],
  ];
  for (const [input, e164, country] of cases) {
    const r = classifyInternational(input, parse);
    assert.deepEqual(r, { ok: true, e164, country }, input);
  }
});

test('a +995 number NEVER takes the email path — valid, invalid, any spelling', () => {
  for (const input of ['+995555123456', '+995 555 12 34 56', '00995555123456', '+995 32 2 00 00 02', '+995 1', '+(995) 555-123-456', '+995555123456789']) {
    const r = classifyInternational(input, parse);
    assert.equal(r.ok, false, input);
    assert.equal(!r.ok && r.code, 'GEORGIAN_NUMBER', input);
  }
});

test('nothing without + / 00 is guessed (a bare Georgian or foreign number is refused)', () => {
  for (const input of ['555123456', '995555123456', '0555123456', '447911123456', '7911 123456']) {
    const r = classifyInternational(input, parse);
    assert.equal(!r.ok && r.code, 'NOT_INTERNATIONAL', input);
  }
});

test('invalid numbers are refused', () => {
  for (const input of ['+44 1234', '+5 55 123 456', '+1 000', '+44 7911 12345a', '+', '+0123456789', 'x'.repeat(41)]) {
    const r = classifyInternational(input, parse);
    assert.equal(r.ok, false, input);
    assert.ok(!r.ok && (r.code === 'INVALID_NUMBER' || r.code === 'NOT_INTERNATIONAL'), input);
  }
  for (const input of [undefined, null, 42, '']) {
    assert.equal(classifyInternational(input, parse).ok, false);
  }
});

test('the stored E.164 is exactly the key the database computes, and never a +995 key', () => {
  for (const input of ['+447911123456', '0044 7911 123456', '+1 202 555 0143', '+380501234567', '+4930123456']) {
    const r = classifyInternational(input, parse);
    assert.ok(r.ok);
    if (!r.ok) continue;
    assert.equal(phoneKeySql(r.e164), r.e164);
    assert.equal(phoneKeySql(input), r.e164, `the raw input ${input} keys the same as the stored number`);
    assert.ok(!r.e164.startsWith('+995'));
  }
});

test('who may take the email path', () => {
  const user = { id: 'u', email: 'g@example.test', email_confirmed_at: '2026-12-04T10:00:00Z' };
  assert.equal(emailPathRefusal(null, { phone_verified: false }), 'NOT_SIGNED_IN');
  assert.equal(emailPathRefusal({ ...user, email_confirmed_at: null }, { phone_verified: false }), 'EMAIL_NOT_CONFIRMED');
  assert.equal(emailPathRefusal({ ...user, email: null }, { phone_verified: false }), 'EMAIL_NOT_CONFIRMED');
  assert.equal(emailPathRefusal(user, null), 'NO_PROFILE');
  assert.equal(emailPathRefusal(user, { phone_verified: true }), 'SMS_VERIFIED_ACCOUNT');
  assert.equal(emailPathRefusal(user, { phone_verified: false }), null);
  assert.equal(emailPathRefusal(user, { phone_verified: null }), null);
});

test('index.ts: refusals before any write; the write never touches an SMS-verified row; same libphonenumber as the site', () => {
  const src = readFileSync(join(HERE, 'index.ts'), 'utf8');
  const start = src.indexOf("body.action === 'set-international'");
  const end = src.indexOf('const phone = normalizePhone(', start);
  assert.ok(start > 0 && end > start);
  const block = src.slice(start, end);
  const update = block.indexOf(".from('profiles')\n      .update(");
  assert.ok(update > 0, 'the profile update is in the action');
  for (const before of ['emailPathRefusal(', 'classifyInternational(', "rpc('phone_in_use'"]) {
    const at = block.indexOf(before);
    assert.ok(at > 0 && at < update, `${before} runs before the write`);
  }
  assert.match(block.slice(update), /\.eq\('phone_verified', false\)/);
  assert.match(block.slice(update), /verification_method: 'email'/);
  assert.doesNotMatch(block, /phone_verified: true/);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const v = pkg.dependencies['libphonenumber-js'];
  assert.match(src, new RegExp(`npm:libphonenumber-js@${v.replace(/\./g, '\\.')}/max`), 'Deno and the site pin the same version');
});
