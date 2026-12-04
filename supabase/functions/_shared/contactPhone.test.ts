// Run: node --test supabase/functions/_shared/contactPhone.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { contactPhone } from './contactPhone.ts';
import { telE164 } from './telLink.ts';

const parse = parsePhoneNumberFromString as never;

test('every Georgian shape → +995 and 9 digits', () => {
  for (const raw of ['555 12 34 56', '555123456', '0555123456', '995555123456', '+995 555 12 34 56', '00995 555-12-34-56', '(+995) 555.12.34.56']) {
    assert.deepEqual(contactPhone(raw, parse), { ok: true, e164: '+995555123456' }, raw);
  }
  assert.deepEqual(contactPhone('032 2 00 00 02', parse), { ok: true, e164: '+995322000002' });
});

test('foreign numbers are accepted as E.164 (a foreign owner is a good host)', () => {
  assert.deepEqual(contactPhone('+44 7911 123456', parse), { ok: true, e164: '+447911123456' });
  assert.deepEqual(contactPhone('0049 30 123456', parse), { ok: true, e164: '+4930123456' });
  assert.deepEqual(contactPhone('+380 50 123 4567', parse), { ok: true, e164: '+380501234567' });
});

test('refused, never guessed', () => {
  for (const raw of ['', '   ', null, 42]) assert.deepEqual(contactPhone(raw, parse), { ok: false, code: 'MISSING_PHONE' }, String(raw));
  for (const raw of ['5551234', '+995 555 12 34', '+995 555 12 34 567', '+44 1234', 'call me', '<b>555123456</b>', '555123456 ext 2', '+1 000 000 0000', 'x'.repeat(50)]) {
    assert.equal(contactPhone(raw, parse).ok, false, raw);
  }
});

test('what is stored always makes a working tel: link', () => {
  for (const raw of ['555 12 34 56', '+44 7911 123456', '00995555123456', '+1 202 555 0143']) {
    const r = contactPhone(raw, parse);
    assert.ok(r.ok && telE164(r.e164) === r.e164, raw);
  }
});
