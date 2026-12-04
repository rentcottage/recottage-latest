// Phone numbers from anywhere (phase 3): the picker's country table, how a
// typed number is resolved, and that the site's booking-identity rule is the
// server's. Run: node --test tests/frontend/intlPhone.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parsePhoneNumberFromString, getCountries, getCountryCallingCode } from 'libphonenumber-js/max';
import { PHONE_COUNTRIES, MAIN_COUNTRY_FOR_CODE } from '../../src/lib/phoneCountries.ts';
import {
  bookingIdentity, countryOptions, displayPhone, entryFromStored, flagOf, isInternationalStored, resolvePhone, type PhoneParse,
} from '../../src/lib/intlPhone.ts';
import { bookingIdentity as serverBookingIdentity } from '../../supabase/functions/bog-payment/handler.ts';

const parse = parsePhoneNumberFromString as unknown as PhoneParse;
const loader = async () => parse;
const require = createRequire(import.meta.url);

test('the country table is exactly libphonenumber-js 1.13.18 (same version as the Edge Function)', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies['libphonenumber-js'], '1.13.18');
  assert.equal(require('libphonenumber-js/package.json').version, '1.13.18');
  const lib = getCountries().map((c) => [c, getCountryCallingCode(c)]).sort();
  assert.deepEqual(PHONE_COUNTRIES.map(([a, b]) => [a, b]).sort(), lib);
  assert.equal(MAIN_COUNTRY_FOR_CODE['1'], 'US');
  assert.equal(MAIN_COUNTRY_FOR_CODE['7'], 'RU');
  assert.equal(MAIN_COUNTRY_FOR_CODE['44'], 'GB');
});

test('Georgian numbers keep the SMS path, in every spelling, whatever country is picked', async () => {
  for (const [country, typed] of [['GE', '555 12 34 56'], ['GE', '0555123456'], ['GE', '+995 555 12 34 56'], ['GB', '+995555123456'], ['US', '00995 555 123 456']]) {
    assert.deepEqual(await resolvePhone({ country, national: typed }, loader), { ok: true, kind: 'georgian', value: '995555123456' }, `${country} ${typed}`);
  }
  assert.deepEqual(await resolvePhone({ country: 'GE', national: '55512' }, loader), { ok: false, code: 'INVALID_GEORGIAN' });
  assert.deepEqual(await resolvePhone({ country: 'GE', national: '  ' }, loader), { ok: false, code: 'EMPTY' });
});

test('a +995 number can never come out as international', async () => {
  for (const typed of ['+995 32 2 00 00 02', '+995 1', '+995555123456789', '00995 1234']) {
    for (const country of ['GE', 'GB', 'DE']) {
      const r = await resolvePhone({ country, national: typed }, loader);
      assert.ok(!(r.ok && r.kind === 'international'), `${country} ${typed} → ${JSON.stringify(r)}`);
    }
  }
});

test('international numbers: national or full form → E.164, the server\'s rules', async () => {
  const cases: Array<[string, string, string]> = [
    ['GB', '07911 123456', '+447911123456'],
    ['GB', '7911 123456', '+447911123456'],
    ['GB', '+44 7911 123456', '+447911123456'],
    ['GE', '+44 7911 123456', '+447911123456'],      // Georgia left picked, full number typed
    ['US', '(202) 555-0143', '+12025550143'],
    ['DE', '030 123456', '+4930123456'],
    ['UA', '050 123 4567', '+380501234567'],
    ['RU', '8 (912) 345-67-89', '+79123456789'],
  ];
  for (const [country, national, e164] of cases) {
    const r = await resolvePhone({ country, national }, loader);
    assert.ok(r.ok && r.kind === 'international' && r.value === e164, `${country} ${national} → ${JSON.stringify(r)}`);
  }
  for (const [country, national] of [['GB', '1234'], ['US', '000'], ['DE', 'abc']]) {
    const r = await resolvePhone({ country, national }, loader);
    assert.equal(r.ok, false, `${country} ${national}`);
  }
});

test('the stored number comes back into the picker', () => {
  assert.deepEqual(entryFromStored('995555123456'), { country: 'GE', national: '555 12 34 56' });
  assert.deepEqual(entryFromStored('+995 555 12 34 56'), { country: 'GE', national: '555 12 34 56' });
  assert.deepEqual(entryFromStored('555123456'), { country: 'GE', national: '555 12 34 56' });
  assert.deepEqual(entryFromStored('+447911123456'), { country: 'GB', national: '7911123456' });
  assert.deepEqual(entryFromStored('+12025550143'), { country: 'US', national: '2025550143' });
  assert.deepEqual(entryFromStored('+380501234567'), { country: 'UA', national: '501234567' });
  assert.deepEqual(entryFromStored(''), { country: 'GE', national: '' });
  assert.deepEqual(entryFromStored('12-34'), { country: 'GE', national: '12-34' });
});

test('round trip: stored E.164 → picker → resolved gives the same number', async () => {
  for (const e164 of ['+447911123456', '+12025550143', '+380501234567', '+4930123456', '+97455123456']) {
    const r = await resolvePhone(entryFromStored(e164), loader);
    assert.ok(r.ok && r.kind === 'international' && r.value === e164, `${e164} → ${JSON.stringify(r)}`);
  }
});

test('the booking identity rule is bog-payment\'s, case for case', () => {
  const cases = [
    null, {}, { phone_verified: true }, { phone_verified: true, verification_method: 'email', phone: '+447911123456' },
    { verification_method: 'email', phone: '+447911123456' }, { verification_method: 'email', phone: '+995555123456' },
    { verification_method: 'email', phone: '447911123456' }, { verification_method: 'email', phone: '+44 7911 123456' },
    { verification_method: 'email', phone: '+1234567' }, { verification_method: 'email', phone: '+123456' },
    { verification_method: 'email', phone: '+1234567890123456' }, { verification_method: 'sms', phone: '+447911123456' },
    { verification_method: null, phone: '+447911123456' }, { phone_verified: false, verification_method: 'email', phone: '+380501234567' },
  ];
  for (const c of cases) {
    assert.equal(bookingIdentity(c as never), serverBookingIdentity(c as never), JSON.stringify(c));
  }
  assert.equal(isInternationalStored('+447911123456'), true);
  assert.equal(isInternationalStored('+995555123456'), false);
});

test('display, flags, options', () => {
  assert.equal(displayPhone('995555123456'), '+995 555 12 34 56');
  assert.equal(displayPhone('+447911123456'), '+44 7911123456');
  assert.equal(flagOf('GE'), '🇬🇪');
  const opts = countryOptions('en');
  assert.equal(opts[0].iso, 'GE');
  assert.equal(opts.length, PHONE_COUNTRIES.length);
  assert.match(opts.find((o) => o.iso === 'DE')!.label, /^🇩🇪 Germany \(\+49\)$/);
  const names = opts.slice(1).map((o) => o.label.replace(/^\S+ /, ''));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
});

test('booking card: tel link from the shared formatter, readable text, no link when unreadable', async () => {
  const { telHref } = await import('../../supabase/functions/_shared/telLink.ts');
  const shown = (raw: string) => { const h = telHref(raw); return h ? [h, displayPhone(h.slice(4))] : [null, raw]; };
  assert.deepEqual(shown('555 12 34 56'), ['tel:+995555123456', '+995 555 12 34 56']);
  assert.deepEqual(shown('995555123456'), ['tel:+995555123456', '+995 555 12 34 56']);
  assert.deepEqual(shown('+447911123456'), ['tel:+447911123456', '+44 7911123456']);
  assert.deepEqual(shown('ask at reception'), [null, 'ask at reception']);
  assert.deepEqual(shown('5551234'), [null, '5551234']);
});
