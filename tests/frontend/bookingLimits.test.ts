// The booking abuse limits reach the guest as sentences, never as codes, in
// every language, and the codes stay in step across the three places that
// name them: the migration (raises), bog-payment (maps to HTTP) and the page.
//
// Run: node --test tests/frontend/bookingLimits.test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bookingLimitMessage, formatRetryTime } from '../../src/lib/bookingLimits.ts';
import { propertyEn, propertyKa, propertyRu } from '../../src/i18n/messages/property.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const CODES = ['ACCOUNT_BLOCKED', 'BOOKING_RATE_LIMITED', 'BOOKING_PAUSED', 'UNPAID_LIMIT'];
const NS = { en: propertyEn, ka: propertyKa, ru: propertyRu } as const;
// "Nothing was charged", as each language says it.
const NOT_CHARGED = { en: 'Nothing was charged', ka: 'თანხა არ ჩამოგეჭრათ', ru: 'Деньги не списаны' } as const;

function translator(lang: keyof typeof NS) {
  return (key: string, vars: Record<string, string | number> = {}) => {
    const leaf = key.split('.').slice(1).reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], NS[lang]);
    assert.equal(typeof leaf, 'string', `${lang}: missing ${key}`);
    return (leaf as string).replace(/\{(\w+)\}/g, (_, v) => String(vars[v] ?? `{${v}}`));
  };
}

const RETRY = '2026-12-05T09:30:00.000Z';

test('every limit code has a full sentence in en, ka and ru — no code, no placeholder, says nothing was charged', () => {
  for (const lang of ['en', 'ka', 'ru'] as const) {
    const t = translator(lang);
    for (const code of CODES) {
      for (const data of [{ retry_at: RETRY, limit: 1 }, { retry_at: RETRY, limit: 3 }, { retry_at: RETRY }]) {
        const m = bookingLimitMessage(code, data, t, lang);
        assert.ok(m && m.length > 60, `${lang} ${code}`);
        assert.ok(!/[A-Z]{4,}_[A-Z_]+/.test(m!), `${lang} ${code}: shows a code`);
        assert.ok(!/\{\w+\}/.test(m!), `${lang} ${code}: unfilled placeholder`);
        assert.ok(m!.includes(NOT_CHARGED[lang]), `${lang} ${code}: must say nothing was charged`);
      }
    }
  }
});

test('the rate limit and the pause name the time to come back, in the guest\'s language', () => {
  for (const lang of ['en', 'ka', 'ru'] as const) {
    const when = formatRetryTime(RETRY, lang)!;
    assert.ok(when && /\d/.test(when));
    for (const code of ['BOOKING_RATE_LIMITED', 'BOOKING_PAUSED']) {
      assert.ok(bookingLimitMessage(code, { retry_at: RETRY }, translator(lang), lang)!.includes(when), `${lang} ${code}`);
    }
  }
});

test('a missing or broken retry_at still gives a sentence with a time in it', () => {
  for (const data of [{}, { retry_at: 'not a date' }]) {
    const m = bookingLimitMessage('BOOKING_RATE_LIMITED', data, translator('en'), 'en')!;
    assert.ok(/\d/.test(m) && !m.includes('{time}'));
  }
});

test('the unpaid limit message matches the limit: one booking vs several', () => {
  const t = translator('en');
  assert.match(bookingLimitMessage('UNPAID_LIMIT', { limit: 1 }, t, 'en')!, /an upcoming booking that isn't paid/);
  const many = bookingLimitMessage('UNPAID_LIMIT', { limit: 3 }, t, 'en')!;
  assert.match(many, /3 upcoming bookings/);
  assert.match(many, /paying online by card/, 'an SMS account is told card payment still works');
  assert.doesNotMatch(bookingLimitMessage('UNPAID_LIMIT', { limit: 1 }, t, 'en')!, /paying online by card/, 'the limit-1 account is not');
});

test('other errors are not limits', () => {
  for (const code of ['DATES_UNAVAILABLE', 'PHONE_NOT_VERIFIED', 'HTTP 500', '']) {
    assert.equal(bookingLimitMessage(code, {}, translator('en'), 'en'), null);
  }
});

test('the codes are the same in the migration, in bog-payment and here', () => {
  const migration = readdirSync(join(ROOT, 'supabase', 'migrations')).find((f) => f.endsWith('_booking_abuse_limits.sql'))!;
  const sql = readFileSync(join(ROOT, 'supabase', 'migrations', migration), 'utf8');
  const raised = new Set([...sql.matchAll(/raise exception '([A-Z_]+)'/g)].map((m) => m[1]).filter((c) => c !== 'INVALID_BOOKING' && c !== 'DATES_UNAVAILABLE'));
  assert.deepEqual([...raised].sort(), [...CODES].sort(), 'migration');
  const handler = readFileSync(join(ROOT, 'supabase', 'functions', 'bog-payment', 'handler.ts'), 'utf8');
  const mapped = /const LIMIT_RESPONSES[^{]*\{([^}]*)\}/.exec(handler)![1];
  assert.deepEqual([...mapped.matchAll(/([A-Z_]+):/g)].map((m) => m[1]).sort(), [...CODES].sort(), 'bog-payment');
  const page = readFileSync(join(ROOT, 'src', 'pages', 'property', 'page.tsx'), 'utf8');
  assert.ok(page.includes('bookingLimitMessage('), 'the property page uses the helper');
});
