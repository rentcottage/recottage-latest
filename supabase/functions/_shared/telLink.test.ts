// tel: links. Run: node --test supabase/functions/_shared/telLink.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { telE164, telHref } from './telLink.ts';

test('every stored Georgian shape → tel:+995 + 9 digits', () => {
  for (const raw of ['555123456', '555 12 34 56', '995555123456', '+995555123456', '+995 555 12 34 56', '0555123456', '00995555123456', '(+995) 555-12-34-56', ' 995 555 123 456 ']) {
    assert.equal(telHref(raw), 'tel:+995555123456', raw);
  }
  assert.equal(telHref('322 00 00 02'), 'tel:+995322000002');
});

test('international numbers keep their full number', () => {
  assert.equal(telHref('+44 7911 123456'), 'tel:+447911123456');
  assert.equal(telHref('0044 7911 123456'), 'tel:+447911123456');
  assert.equal(telHref('+1 (202) 555-0143'), 'tel:+12025550143');
});

test('anything that cannot be read as a full number gets no link (never a wrong one)', () => {
  for (const raw of ['', null, undefined, 'n/a', '12345', '447911123456', '9955551234', '+995 555 12 34', '+995 555 12 34 567', '+0123456789', '55512345678', '+1234567890123456']) {
    assert.equal(telHref(raw), null, String(raw));
  }
});

test('the href holds only "tel:+" and digits — safe in an attribute without escaping', () => {
  for (const raw of ['+995 555"><script>1</script>123456', "555'123456", '+44 7911 123456 &amp;']) {
    const h = telHref(raw);
    assert.ok(h === null || /^tel:\+\d+$/.test(h), `${raw} → ${h}`);
  }
});

test('agrees with the database phone_key() on everything it links', () => {
  // public.phone_key() (20261204140000), line for line.
  const phoneKey = (p: string) => {
    const t = p.trim(); const d = p.replace(/[^0-9]/g, '');
    if (d === '') return null;
    if (t.startsWith('+')) return '+' + d;
    if (d.startsWith('00') && d.length > 2) return '+' + d.slice(2);
    if (d.length === 12 && d.startsWith('995')) return '+' + d;
    if (d.length === 9) return '+995' + d;
    if (d.length === 10 && d.startsWith('0')) return '+995' + d.slice(1);
    return d;
  };
  for (const raw of ['555123456', '995555123456', '+995 555 12 34 56', '0555123456', '00995555123456', '+44 7911 123456', '0044 7911 123456', '+1 202 555 0143']) {
    assert.equal(telE164(raw), phoneKey(raw), raw);
  }
});
