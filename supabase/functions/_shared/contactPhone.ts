// Contact numbers typed on the become-host and corporate forms — validated
// and stored in ONE shape: E.164 ('+' and digits). Before 2026-12-04 these
// were stored exactly as typed, which is why host_phone exists in seven
// formats and tel: links were unreliable.
//
// Georgian shapes ('555 12 34 56', '0555…', '995…', '+995 …', '00995…') →
// '+995' + 9 digits. Any other country: the email path's own rules
// (classifyInternational, libphonenumber-js 1.13.18 /max) — a foreign owner is
// a welcome host. Anything else is refused, never guessed.
//
// Pure: the parser is passed in (npm: under Deno, the package under Node).

import { classifyInternational, type ParsePhone } from '../phone-otp/international.ts';

export type ContactPhoneResult =
  | { ok: true; e164: string }
  | { ok: false; code: 'MISSING_PHONE' | 'INVALID_PHONE' };

export const CONTACT_PHONE_ERRORS = {
  MISSING_PHONE: 'Please enter a phone number.',
  INVALID_PHONE: 'Please enter a valid phone number, with the country code if it is not Georgian.',
} as const;

export function contactPhone(raw: unknown, parse: ParsePhone): ContactPhoneResult {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (!t) return { ok: false, code: 'MISSING_PHONE' };
  if (t.length > 40 || /[^\d\s+()./-]/.test(t)) return { ok: false, code: 'INVALID_PHONE' };
  const d = t.replace(/\D/g, '');
  const explicit = t.startsWith('+') || t.startsWith('00');
  const full = t.startsWith('+') ? d : t.startsWith('00') ? d.slice(2) : '';
  if (explicit && !full.startsWith('995')) {
    const r = classifyInternational('+' + full, parse);
    return r.ok ? { ok: true, e164: r.e164 } : { ok: false, code: 'INVALID_PHONE' };
  }
  // Georgian: with the country code, or written nationally.
  let n = explicit ? full : d;
  if (!explicit) {
    if (n.length === 10 && n.startsWith('0')) n = '995' + n.slice(1);
    else if (n.length === 9) n = '995' + n;
  }
  return /^995\d{9}$/.test(n) ? { ok: true, e164: '+' + n } : { ok: false, code: 'INVALID_PHONE' };
}
